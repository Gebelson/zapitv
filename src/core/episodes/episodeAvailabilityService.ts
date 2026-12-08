import { ContentItem, ContentType } from '../../../types';
import { providerRegistry } from '../providers/providerRegistry';
import { streamValidator } from '../providers/streamValidator';
import { tmdbService } from '../tmdb/tmdbClient';
import { VERIFIED_OPEN_ITEMS } from '../catalog/verifiedCatalog';
import { isGenericEpisodeTitle, resolveCanonicalEpisodeCoordinates } from '../anime/animeSeasonNormalizer';

export type SeasonLifecycleStatus =
  | 'nonexistent'
  | 'announced'
  | 'airing'
  | 'published'
  | 'incomplete_metadata'
  | 'provider_error'
  | 'published_no_sources';

export interface SeasonStatusAssessment {
  status: SeasonLifecycleStatus;
  shouldHideSeason: boolean;
  airedEpisodesCount: number;
  upcomingEpisodesCount: number;
  reason: string;
}

export interface EpisodeItem {
  id: string;
  number: number;
  season?: number;
  absoluteNumber?: number;
  title: string;
  description: string;
  image: string;
  airDate?: string;
  releaseDate?: string;
  stillPath?: string;
  videoUrl?: string;
  availabilityStatus?: 'aired' | 'upcoming' | 'unavailable';
}

export interface EpisodeSourceCacheEntry {
  hasValidSource: boolean;
  isConfirmedUnavailable: boolean;
  isTemporaryError: boolean;
  sourceCount: number;
  lastChecked: number;
  expiresAt: number;
}

const STORAGE_CACHE_KEY = 'zapitv_episode_availability_v2';
const TTL_AVAILABLE_MS = 24 * 60 * 60 * 1000;    // 24 horas para episódios confirmados com fonte
const TTL_UNAVAILABLE_MS = 6 * 60 * 60 * 1000;   // 6 horas para episódios confirmados sem fonte
const TTL_RECENT_UNAVAILABLE_MS = 60 * 60 * 1000;// 1 hora para episódios recentes (estrearam nos últimos 7 dias)
const TTL_ERROR_MS = 15 * 60 * 1000;             // 15 minutos para erros temporários de conexão/timeout

export class EpisodeAvailabilityService {
  private static instance: EpisodeAvailabilityService;
  private cache = new Map<string, EpisodeSourceCacheEntry>();
  private inFlightVerifications = new Map<string, Promise<boolean>>();

  private constructor() {
    this.loadFromStorage();
  }

  public static getInstance(): EpisodeAvailabilityService {
    if (!EpisodeAvailabilityService.instance) {
      EpisodeAvailabilityService.instance = new EpisodeAvailabilityService();
    }
    return EpisodeAvailabilityService.instance;
  }

  /**
   * Valida rigorosamente se o episódio já estreou oficialmente na data/horário oficial.
   * Distingue entre:
   * 1. Estreia confirmada no passado -> true
   * 2. Estreia futura confirmada -> false
   * 3. Data ausente/desconhecida com evidência confiável de existência em temporada lançada -> true
   * 4. Placeholder ou episódio fictício sem evidência -> false
   */
  public isEpisodeOfficiallyAired(
    airDate?: string | null,
    releaseDateOrContext?: string | null | {
      hasOfficialEvidence?: boolean;
      seriesYear?: number;
      isAfterFutureEpisode?: boolean;
      episodeTitle?: string;
      referenceDate?: Date;
    },
    context?: {
      hasOfficialEvidence?: boolean;
      seriesYear?: number;
      isAfterFutureEpisode?: boolean;
      episodeTitle?: string;
      referenceDate?: Date;
    }
  ): boolean {
    let effReleaseDate: string | null | undefined = undefined;
    let effContext = context;

    if (typeof releaseDateOrContext === 'string') {
      effReleaseDate = releaseDateOrContext;
    } else if (typeof releaseDateOrContext === 'object' && releaseDateOrContext !== null) {
      effContext = releaseDateOrContext;
    }

    const raw = airDate || effReleaseDate;
    const now = effContext?.referenceDate instanceof Date && !isNaN(effContext.referenceDate.getTime())
      ? effContext.referenceDate
      : new Date();
    const todayYear = now.getFullYear();
    const todayMonth = now.getMonth();
    const todayDay = now.getDate();
    const todayNumber = todayYear * 10000 + (todayMonth + 1) * 100 + todayDay;

    // Se possui data informada:
    if (raw && typeof raw === 'string' && raw.trim()) {
      const trimmed = raw.trim();

      // Se possui timestamp completo ISO com horário (ex: 2026-10-15T20:00:00Z)
      if (trimmed.includes('T')) {
        const releaseTime = new Date(trimmed).getTime();
        if (!isNaN(releaseTime)) {
          return releaseTime <= now.getTime();
        }
      }

      // Se é formato de data apenas (YYYY-MM-DD)
      const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (match) {
        const year = parseInt(match[1], 10);
        const month = parseInt(match[2], 10) - 1;
        const day = parseInt(match[3], 10);
        const epNumber = year * 10000 + (month + 1) * 100 + day;

        // Se a data do episódio for superior a hoje, é comprovadamente futuro
        if (epNumber > todayNumber) {
          return false;
        }
        return true;
      }

      // Fallback para outros formatos de string de data
      const parsed = new Date(trimmed).getTime();
      if (!isNaN(parsed)) {
        return parsed <= now.getTime();
      }
    }

    // Se NÃO possui data cadastrada:
    // 1. Se sucede um episódio com estreia futura na mesma temporada, é futuro
    if (effContext?.isAfterFutureEpisode) {
      return false;
    }

    // 2. Se o título ou descrição sugerem episódio futuro/placeholder
    if (effContext?.episodeTitle && /futuro|in[eé]dito|tba|tbd|a anunciar|placeholder|fict[ií]cio/i.test(effContext.episodeTitle)) {
      return false;
    }

    // 3. Se a série/temporada possui ano futuro comprovado
    if (effContext?.seriesYear && effContext.seriesYear > todayYear) {
      return false;
    }

    // 4. Se possui evidência de existência oficial (ID oficial, título com conteúdo, sinopse ou still)
    if (effContext?.hasOfficialEvidence) {
      return true;
    }

    // Chamada sem data e sem qualquer contexto ou evidência
    return false;
  }

  /**
   * Classifica explicitamente o estado do episódio distinguindo:
   * - 'published': já estreou oficialmente e não é indisponível confirmado
   * - 'future': estreia futura ou placeholder não publicado
   * - 'unavailable': já estreou, mas foi confirmado sem fonte reproduzível no cache
   */
  public classifyEpisodeStatus(
    ep: {
      number: number;
      airDate?: string;
      releaseDate?: string;
      title?: string;
      id?: string;
      image?: string;
      stillPath?: string;
    },
    options?: {
      seriesId?: string;
      season?: number;
      seriesYear?: number;
      isAfterFutureEpisode?: boolean;
      hasAnyDatedEpisodeInSeason?: boolean;
      referenceDate?: Date;
    }
  ): 'published' | 'future' | 'unavailable' {
    if (!Number.isInteger(ep.number) || ep.number < 1) return 'future';

    const refNow = options?.referenceDate instanceof Date && !isNaN(options.referenceDate.getTime())
      ? options.referenceDate
      : new Date();

    const rawDate = ep.airDate || ep.releaseDate;
    if (rawDate && typeof rawDate === 'string' && rawDate.trim()) {
      const aired = this.isEpisodeOfficiallyAired(ep.airDate, ep.releaseDate, { referenceDate: refNow });
      if (!aired) return 'future';
    } else {
      const hasImage = Boolean((ep.stillPath && ep.stillPath.length > 0) || (ep.image && ep.image.startsWith('http')));
      const isGeneric = isGenericEpisodeTitle(ep.title);
      if (options?.isAfterFutureEpisode || (options?.hasAnyDatedEpisodeInSeason && isGeneric && !hasImage)) {
        return 'future';
      }
      const hasTitle = Boolean(ep.title && ep.title.trim().length > 0 && !/futuro|in[eé]dito|tba|tbd|a anunciar|placeholder|fict[ií]cio/i.test(ep.title));
      const hasId = Boolean(ep.id && !ep.id.includes('placeholder'));
      const isPastOrCurrentSeason = Boolean(options?.seriesYear && options.seriesYear <= refNow.getFullYear());
      const hasOfficialEvidence = (hasTitle && (hasImage || hasId)) || (isPastOrCurrentSeason && (!isGeneric || hasImage));

      const aired = this.isEpisodeOfficiallyAired(ep.airDate, ep.releaseDate, {
        hasOfficialEvidence,
        seriesYear: options?.seriesYear,
        isAfterFutureEpisode: options?.isAfterFutureEpisode,
        episodeTitle: ep.title,
        referenceDate: refNow
      });
      if (!aired) return 'future';
    }

    if (options?.seriesId && options?.season) {
      const key = this.getEpisodeCacheKey(options.seriesId, options.season, ep.number);
      const cached = this.cache.get(key);
      if (cached && Date.now() < cached.expiresAt && cached.isConfirmedUnavailable && !cached.hasValidSource) {
        return 'unavailable';
      }
    }

    return 'published';
  }

  /**
   * Filtra uma lista de episódios brutos preservando rigorosamente a numeração original,
   * removendo episódios que ainda não estrearam, placeholders sem data (ex: Cour 2 futuro)
   * e evitando duplicações por número de episódio dentro da temporada.
   * Não oculta episódios reais lançados apenas pela ausência de data individual em metadados.
   */
  public filterAiredEpisodes<T extends {
    number: number;
    airDate?: string;
    releaseDate?: string;
    title?: string;
    id?: string;
    image?: string;
    stillPath?: string;
    description?: string;
  }>(
    episodes: T[],
    seasonContext?: { seriesYear?: number; totalEpisodesCount?: number; isCompletedSeries?: boolean; referenceDate?: Date }
  ): T[] {
    if (!Array.isArray(episodes) || episodes.length === 0) return [];

    const refNow = seasonContext?.referenceDate instanceof Date && !isNaN(seasonContext.referenceDate.getTime())
      ? seasonContext.referenceDate
      : new Date();

    // Ordena por número relativo crescente para que episódios futuros bloqueiem corretamente placeholders subsequentes
    const sorted = [...episodes].sort((a, b) => (a.number ?? 0) - (b.number ?? 0));
    const hasAnyDatedEpisode = sorted.some(ep => Boolean((ep.airDate || ep.releaseDate || '').trim()));

    let firstFutureEpNum = Infinity;
    for (const ep of sorted) {
      if (!Number.isInteger(ep.number) || ep.number < 1) continue;
      const rawDate = ep.airDate || ep.releaseDate;
      if (rawDate && typeof rawDate === 'string' && rawDate.trim()) {
        if (!this.isEpisodeOfficiallyAired(ep.airDate, ep.releaseDate, { referenceDate: refNow })) {
          firstFutureEpNum = Math.min(firstFutureEpNum, ep.number);
        }
      }
    }

    const seenNumbers = new Set<number>();
    const filtered: T[] = [];

    for (const ep of sorted) {
      // 1. Rejeita números de episódio inválidos, fictícios ou duplicados na temporada
      if (!Number.isInteger(ep.number) || ep.number < 1 || seenNumbers.has(ep.number)) {
        continue;
      }

      // 2. Verifica se a data cadastrada é explicitamente no futuro
      const rawDate = ep.airDate || ep.releaseDate;
      if (rawDate && typeof rawDate === 'string' && rawDate.trim()) {
        const isAired = this.isEpisodeOfficiallyAired(ep.airDate, ep.releaseDate, { referenceDate: refNow });
        if (!isAired) {
          firstFutureEpNum = Math.min(firstFutureEpNum, ep.number);
          continue;
        }
        seenNumbers.add(ep.number);
        filtered.push(ep);
        continue;
      }

      // 3. Caso sem data explícita: bloqueia imediatamente se sucede episódio futuro ou se for placeholder genérico sem imagem
      //    em uma temporada onde episódios lançados possuem data (ex: Cinemeta Cour 2 Abril 2027 "Episode 13..24" com released: null)
      const isAfterFuture = ep.number >= firstFutureEpNum;
      const hasImage = Boolean((ep.stillPath && ep.stillPath.length > 0) || (ep.image && ep.image.startsWith('http')));
      const isGeneric = isGenericEpisodeTitle(ep.title);
      if (isAfterFuture || (hasAnyDatedEpisode && isGeneric && !hasImage)) {
        continue;
      }

      const hasTitle = Boolean(ep.title && ep.title.trim().length > 0 && !/futuro|in[eé]dito|tba|tbd|a anunciar|placeholder|fict[ií]cio/i.test(ep.title));
      const hasId = Boolean(ep.id && !ep.id.includes('placeholder'));
      const isPastOrCurrentSeason = Boolean(seasonContext?.seriesYear && seasonContext.seriesYear <= refNow.getFullYear());

      const hasOfficialEvidence = (hasTitle && (hasImage || hasId)) || (isPastOrCurrentSeason && (!isGeneric || hasImage));

      const isAired = this.isEpisodeOfficiallyAired(ep.airDate, ep.releaseDate, {
        hasOfficialEvidence,
        seriesYear: seasonContext?.seriesYear,
        isAfterFutureEpisode: isAfterFuture,
        episodeTitle: ep.title,
        referenceDate: refNow
      });

      if (isAired) {
        seenNumbers.add(ep.number);
        filtered.push(ep);
      }
    }

    return filtered;
  }

  /**
   * Gera a chave única de identificação canônica do episódio no cache
   */
  public getEpisodeCacheKey(seriesId: string, season: number, episode: number): string {
    const cleanId = String(seriesId).toLowerCase().trim();
    return `${cleanId}_s${season}_e${episode}`;
  }

  /**
   * Consulta rápida em memória/storage se o episódio tem fonte confirmada
   */
  public getCachedAvailability(seriesId: string, season: number, episode: number): {
    checked: boolean;
    hasSource: boolean;
    isTemporaryError: boolean;
  } {
    const key = this.getEpisodeCacheKey(seriesId, season, episode);
    const cached = this.cache.get(key);
    if (!cached || Date.now() > cached.expiresAt) {
      return { checked: false, hasSource: false, isTemporaryError: false };
    }
    return {
      checked: true,
      hasSource: cached.hasValidSource,
      isTemporaryError: cached.isTemporaryError
    };
  }

  /**
   * Registra manualmente que uma fonte foi encontrada para o episódio (ex: durante prefetch ou reprodução)
   */
  public recordEpisodeSourceFound(seriesId: string, season: number, episode: number, sourceCount = 1): void {
    const key = this.getEpisodeCacheKey(seriesId, season, episode);
    const now = Date.now();
    this.cache.set(key, {
      hasValidSource: true,
      isConfirmedUnavailable: false,
      isTemporaryError: false,
      sourceCount: Math.max(1, sourceCount),
      lastChecked: now,
      expiresAt: now + TTL_AVAILABLE_MS
    });
    this.saveToStorage();
  }

  /**
   * Registra que o episódio não possui fontes válidas ou sofreu erro temporário
   */
  public recordEpisodeSourceFailed(
    seriesId: string,
    season: number,
    episode: number,
    isTemporaryError = false,
    isRecentAirDate = false
  ): void {
    const key = this.getEpisodeCacheKey(seriesId, season, episode);
    const now = Date.now();
    const ttl = isTemporaryError
      ? TTL_ERROR_MS
      : (isRecentAirDate ? TTL_RECENT_UNAVAILABLE_MS : TTL_UNAVAILABLE_MS);

    this.cache.set(key, {
      hasValidSource: false,
      isConfirmedUnavailable: !isTemporaryError,
      isTemporaryError,
      sourceCount: 0,
      lastChecked: now,
      expiresAt: now + ttl
    });
    this.saveToStorage();
  }

  /**
   * Verifica se um episódio específico possui ao menos uma fonte válida de reprodução.
   * Utiliza deduplicação de requisições em voo (inFlightVerifications) e cache inteligente.
   */
  public async verifyEpisodeAvailability(
    item: ContentItem,
    season: number,
    episode: number,
    airDate?: string
  ): Promise<boolean> {
    const seriesId = item.id || item.imdbId || item.tmdbId || '';
    const key = this.getEpisodeCacheKey(seriesId, season, episode);

    // 1. Acervo verificado: verifica se existe stream oficial direto cadastrado
    const verifiedItem = VERIFIED_OPEN_ITEMS.find(it => it.id === item.id || (it.imdbId && it.imdbId === item.imdbId));
    if (verifiedItem?.episodes && verifiedItem.episodes.length > 0) {
      const hasVerifiedEp = verifiedItem.episodes.some((e: any) => 
        (e.season ?? 1) === season && e.number === episode && Boolean(e.videoUrl)
      );
      if (hasVerifiedEp) {
        this.recordEpisodeSourceFound(seriesId, season, episode, 1);
        return true;
      }
    }

    // 2. Consulta de cache vigente
    const cached = this.cache.get(key);
    const now = Date.now();
    if (cached && now < cached.expiresAt) {
      if (cached.hasValidSource) return true;
      if (cached.isConfirmedUnavailable) return false;
      // Se for erro temporário, podemos tentar novamente se não houver verificação em voo
    }

    // 3. Reutiliza promessa em andamento para o mesmo episódio
    if (this.inFlightVerifications.has(key)) {
      return this.inFlightVerifications.get(key)!;
    }

    const verificationPromise = (async () => {
      try {
        const mediaType = item.type === ContentType.ANIME ? 'anime' : 'series';
        let targetImdbId = item.imdbId;
        if (!targetImdbId && (item.tmdbId || item.id)) {
          const candidateTmdb = String(item.tmdbId || item.id).replace(/^tmdb-?/i, '');
          if (/^\d+$/.test(candidateTmdb)) {
            try {
              const res = await Promise.race([
                tmdbService.getImdbId(candidateTmdb, mediaType),
                new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 3000))
              ]);
              if (res) targetImdbId = res;
            } catch {}
          }
        }

        const coords = resolveCanonicalEpisodeCoordinates(item, season, episode);
        const epParams = { season, episode, absoluteEpisode: coords.absoluteNumber };

        // Timeout seguro (12000ms) para acomodar consulta real de múltiplos provedores de streaming
        const streams = await Promise.race([
          providerRegistry.resolveStreams(
            mediaType,
            { id: item.id, imdbId: targetImdbId || coords.imdbId, tmdbId: item.tmdbId || coords.tmdbId, title: item.title, originalTitle: item.originalTitle, year: item.year },
            { season, episode }
          ),
          new Promise<any[]>((_, reject) => setTimeout(() => reject(new Error('TIMEOUT_EP_CHECK')), 12000))
        ]);

        const cleanStreams = streamValidator.filterCleanStreams(streams, item.title, item.originalTitle, item.alternateTitles, epParams);
        const hasValidSource = cleanStreams.length > 0;

        const isRecent = this.isAiredRecently(airDate);
        if (hasValidSource) {
          this.recordEpisodeSourceFound(seriesId, season, episode, cleanStreams.length);
          return true;
        } else {
          // Marca como erro transitório (isTemporaryError = true) para não banir o episódio da lista no modal
          // caso os provedores externos sofram lentidão ou timeout na primeira busca
          this.recordEpisodeSourceFailed(seriesId, season, episode, true, isRecent);
          return false;
        }
      } catch (err: any) {
        // Se for falha de rede/timeout, registra como erro transitório (NÃO exclui permanentemente)
        this.recordEpisodeSourceFailed(seriesId, season, episode, true, false);
        // Se já tínhamos confirmação anterior de fonte, mantém temporariamente
        return cached?.hasValidSource || false;
      } finally {
        this.inFlightVerifications.delete(key);
      }
    })();

    this.inFlightVerifications.set(key, verificationPromise);
    return verificationPromise;
  }

  /**
   * Filtra temporadas oficiais disponíveis:
   * Oculta temporadas futuras, temporadas com 0 episódios ou que ainda não estrearam.
   */
  public getAvailableSeasons(
    rawSeasons?: Array<{ season_number: number; air_date?: string; episode_count?: number }>,
    fallbackCount = 1
  ): number[] {
    if (Array.isArray(rawSeasons) && rawSeasons.length > 0) {
      const now = new Date();
      const todayNumber = now.getFullYear() * 10000 + (now.getMonth() + 1) * 100 + now.getDate();

      const regularSeasons = rawSeasons.filter(s => s && Number.isInteger(Number(s.season_number)) && Number(s.season_number) > 0);
      let hasExplicitFutureRegularSeason = false;

      const validSeasons = regularSeasons.filter(s => {
        // Se tem data de lançamento, verifica primeiro se é futura (mesmo quando episode_count === 0)
        if (s.air_date) {
          const match = s.air_date.match(/^(\d{4})-(\d{2})-(\d{2})/);
          if (match) {
            const y = parseInt(match[1], 10);
            const m = parseInt(match[2], 10);
            const d = parseInt(match[3], 10);
            const sDateNum = y * 10000 + m * 100 + d;
            if (sDateNum > todayNumber) {
              hasExplicitFutureRegularSeason = true;
              return false;
            }
          }
        }
        // Ignora temporadas sem nenhum episódio informado
        if (typeof s.episode_count === 'number' && s.episode_count <= 0) return false;
        return true;
      }).map(s => Number(s.season_number)).sort((a, b) => a - b);

      if (validSeasons.length > 0) {
        return Array.from(new Set(validSeasons));
      }

      // Se o provedor listou explicitamente temporadas regulares, mas TODAS ainda são futuras,
      // nunca fabricar temporadas artificiais [1..N] como se já estivessem publicadas.
      if (hasExplicitFutureRegularSeason) {
        return [];
      }
    }

    const count = Math.max(1, fallbackCount);
    return Array.from({ length: count }, (_, i) => i + 1);
  }

  /**
   * Classifica explicitamente o estado do ciclo de vida de uma temporada sem nunca
   * ocultar temporadas confirmadas apenas por ausência temporária de fontes de vídeo.
   */
  public classifySeasonStatus(input: {
    seasonNumber: number;
    seasonMeta?: { season_number: number; air_date?: string; episode_count?: number };
    rawEpisodes?: EpisodeItem[];
    availableSeasons?: number[];
    providerError?: boolean;
    hasPlayableSources?: boolean;
    now?: Date;
  }): SeasonStatusAssessment {
    const now = input.now || new Date();
    const todayNumber = now.getFullYear() * 10000 + (now.getMonth() + 1) * 100 + now.getDate();
    const sNum = Number(input.seasonNumber);

    const parseDateNum = (d?: string | null): number | null => {
      if (!d || typeof d !== 'string') return null;
      const m = d.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (!m) return null;
      return parseInt(m[1], 10) * 10000 + parseInt(m[2], 10) * 100 + parseInt(m[3], 10);
    };

    const rawEps = Array.isArray(input.rawEpisodes) ? input.rawEpisodes : [];
    const hasSeasonInList = Array.isArray(input.availableSeasons)
      ? input.availableSeasons.includes(sNum)
      : Boolean(input.seasonMeta);

    if (!Number.isInteger(sNum) || sNum <= 0 || (!input.seasonMeta && !hasSeasonInList && rawEps.length === 0 && !input.providerError)) {
      return {
        status: 'nonexistent',
        shouldHideSeason: true,
        airedEpisodesCount: 0,
        upcomingEpisodesCount: 0,
        reason: `Temporada ${sNum} não consta nos metadados oficiais da obra.`
      };
    }

    const seasonAirNum = parseDateNum(input.seasonMeta?.air_date);
    if (seasonAirNum !== null && seasonAirNum > todayNumber) {
      return {
        status: 'announced',
        shouldHideSeason: true,
        airedEpisodesCount: 0,
        upcomingEpisodesCount: Math.max(rawEps.length, input.seasonMeta?.episode_count || 0),
        reason: `Temporada ${sNum} anunciada para ${input.seasonMeta?.air_date}, ainda não estreou.`
      };
    }

    if (input.providerError && rawEps.length === 0) {
      return {
        status: 'provider_error',
        shouldHideSeason: false,
        airedEpisodesCount: 0,
        upcomingEpisodesCount: 0,
        reason: `Falha temporária ao consultar provedor para a Temporada ${sNum}; temporada confirmada preservada.`
      };
    }

    let airedCount = 0;
    let upcomingCount = 0;
    for (const ep of rawEps) {
      const epDateNum = parseDateNum(ep.airDate || ep.releaseDate);
      if (epDateNum !== null && epDateNum > todayNumber) {
        upcomingCount += 1;
      } else if (epDateNum !== null && epDateNum <= todayNumber) {
        airedCount += 1;
      } else if (this.isEpisodeOfficiallyAired(ep.airDate, ep.releaseDate, { episodeTitle: ep.title, hasOfficialEvidence: Boolean(ep.title || ep.description) })) {
        airedCount += 1;
      } else {
        upcomingCount += 1;
      }
    }

    if (rawEps.length === 0) {
      return {
        status: 'incomplete_metadata',
        shouldHideSeason: false,
        airedEpisodesCount: 0,
        upcomingEpisodesCount: 0,
        reason: `Temporada ${sNum} confirmada, porém sem lista completa de episódios nos provedores.`
      };
    }

    if (airedCount === 0 && upcomingCount > 0) {
      return {
        status: 'announced',
        shouldHideSeason: true,
        airedEpisodesCount: 0,
        upcomingEpisodesCount: upcomingCount,
        reason: `Todos os episódios cadastrados da Temporada ${sNum} têm estreia futura.`
      };
    }

    if (input.hasPlayableSources === false) {
      return {
        status: 'published_no_sources',
        shouldHideSeason: false,
        airedEpisodesCount: airedCount,
        upcomingEpisodesCount: upcomingCount,
        reason: `Temporada ${sNum} publicada (${airedCount} ep(s)), atualmente sem fontes reproduzíveis disponíveis.`
      };
    }

    const expectedTotal = input.seasonMeta?.episode_count || rawEps.length;
    if (upcomingCount > 0 || (expectedTotal > airedCount && seasonAirNum !== null && (todayNumber - seasonAirNum) < 10000)) {
      return {
        status: 'airing',
        shouldHideSeason: false,
        airedEpisodesCount: airedCount,
        upcomingEpisodesCount: upcomingCount > 0 ? upcomingCount : Math.max(0, expectedTotal - airedCount),
        reason: `Temporada ${sNum} em lançamento progressivo (${airedCount} exibido(s)).`
      };
    }

    return {
      status: 'published',
      shouldHideSeason: false,
      airedEpisodesCount: airedCount,
      upcomingEpisodesCount: 0,
      reason: `Temporada ${sNum} completamente publicada (${airedCount} ep(s)).`
    };
  }

  /**
   * Determina o próximo episódio disponível e lançado para navegação e autoplay contínuo.
   * Respeita a ordem original dos episódios e ignora episódios indisponíveis ou futuros.
   */
  public getNextAvailableEpisode(
    currentSeason: number,
    currentEpisode: number,
    currentSeasonEpisodes: EpisodeItem[],
    availableSeasons: number[],
    nextSeasonEpisodes?: EpisodeItem[],
    seriesContext?: { id?: string; tmdbId?: string | number; imdbId?: string; title?: string }
  ): { season: number; episode: number; title: string } | null {
    const curSeasonNum = Number(currentSeason || 1);
    const curEpNum = Number(currentEpisode || 1);
    const getEpNum = (ep: any): number => Number(ep?.number ?? ep?.episode ?? 0);

    // 1. Procura o próximo episódio dentro da temporada atual se episódios foram fornecidos
    if (Array.isArray(currentSeasonEpisodes) && currentSeasonEpisodes.length > 0) {
      const sortedCurrent = [...currentSeasonEpisodes]
        .filter(e => getEpNum(e) > 0)
        .sort((a, b) => getEpNum(a) - getEpNum(b));

      const currentIndex = sortedCurrent.findIndex(e => getEpNum(e) === curEpNum);

      if (currentIndex !== -1 && currentIndex + 1 < sortedCurrent.length) {
        const nextEp = sortedCurrent[currentIndex + 1];
        const nextEpNum = getEpNum(nextEp);
        return {
          season: curSeasonNum,
          episode: nextEpNum,
          title: nextEp.title || `Episódio ${nextEpNum}`
        };
      } else if (currentIndex === -1) {
        // Se o episódio atual não estiver na lista (ex: estava indisponível ou filtrado), procura o primeiro com número maior
        const nextEp = sortedCurrent.find(e => getEpNum(e) > curEpNum);
        if (nextEp) {
          const nextEpNum = getEpNum(nextEp);
          return {
            season: curSeasonNum,
            episode: nextEpNum,
            title: nextEp.title || `Episódio ${nextEpNum}`
          };
        }
      }
    }

    // 2. Se a temporada atual terminou (ou não há mais episódios nela), procura a próxima temporada válida
    const sortedSeasons = [...(availableSeasons || [])]
      .map(Number)
      .filter(s => s > 0)
      .sort((a, b) => a - b);
    const nextSeason = sortedSeasons.find(s => s > curSeasonNum);

    if (nextSeason !== undefined) {
      // Se os episódios da próxima temporada foram fornecidos
      if (Array.isArray(nextSeasonEpisodes) && nextSeasonEpisodes.length > 0) {
        const sortedNext = [...nextSeasonEpisodes]
          .filter(e => getEpNum(e) > 0)
          .sort((a, b) => getEpNum(a) - getEpNum(b));
        if (sortedNext.length > 0) {
          const firstEp = sortedNext[0];
          const firstEpNum = getEpNum(firstEp);
          return {
            season: nextSeason,
            episode: firstEpNum,
            title: firstEp.title || `Temporada ${nextSeason} • Episódio ${firstEpNum}`
          };
        }
      }

      // Se a próxima temporada é conhecida como disponível, aponta para o primeiro episódio
      // Para séries/animes com numeração absoluta contínua (ex: One Piece, onde a temporada já começa > 1 ou excede 40 eps sem reiniciar em 1):
      const curEpNums = Array.isArray(currentSeasonEpisodes) && currentSeasonEpisodes.length > 0
        ? currentSeasonEpisodes.map(getEpNum).filter(n => n > 0)
        : [curEpNum];
      const firstCurEpNum = curEpNums.length > 0 ? Math.min(...curEpNums) : 1;
      const lastCurEpNum = curEpNums.length > 0 ? Math.max(...curEpNums) : curEpNum;
      const isContinuousNumbering = firstCurEpNum > 1 || (lastCurEpNum > 40 && curEpNum >= lastCurEpNum);
      const fallbackEp = isContinuousNumbering ? curEpNum + 1 : 1;

      let epTitle = `Temporada ${nextSeason} • Episódio ${fallbackEp}`;
      if (nextSeason === 14 && fallbackEp === 1) {
        const rawCtxId = seriesContext?.tmdbId ?? seriesContext?.id ?? '';
        const ctxTmdb = rawCtxId ? String(rawCtxId).trim().replace(/^tmdb-?/i, '') : '';
        const ctxImdb = (seriesContext?.imdbId || '').trim().toLowerCase();
        const ctxTitle = (seriesContext?.title || '').trim().toLowerCase();
        const isExplicitDoctorWho = seriesContext
          ? (ctxTmdb === '57243' || ctxImdb === 'tt0436992' || /\bdoctor\s*who\b/i.test(ctxTitle))
          : Array.isArray(currentSeasonEpisodes) && currentSeasonEpisodes.some(ep => {
              const epId = String(ep?.id || '').toLowerCase();
              const epName = String(ep?.title || '').toLowerCase();
              return (
                epId.includes('ep-57243-') ||
                epId.includes('tt0436992') ||
                epName.includes('the vanquishers') ||
                epName.includes('the halloween apocalypse') ||
                epName.includes('survivors of the flux')
              );
            });
        if (isExplicitDoctorWho) {
          epTitle = 'Space Babies';
        }
      }

      return {
        season: nextSeason,
        episode: fallbackEp,
        title: epTitle
      };
    }

    // Fim da série alcançado
    return null;
  }

  /**
   * Helper para verificar se a estreia ocorreu nos últimos 7 dias
   */
  private isAiredRecently(airDate?: string): boolean {
    if (!airDate) return false;
    const parsed = new Date(airDate).getTime();
    if (isNaN(parsed)) return false;
    const diffDays = (Date.now() - parsed) / (1000 * 60 * 60 * 24);
    return diffDays >= 0 && diffDays <= 7;
  }

  public purgeNegativeCache(): void {
    for (const [k, entry] of this.cache.entries()) {
      if (!entry.hasValidSource) {
        this.cache.delete(k);
      }
    }
    this.saveToStorage();
  }

  private loadFromStorage(): void {
    if (typeof window === 'undefined' || !window.localStorage) return;
    try {
      const raw = localStorage.getItem(STORAGE_CACHE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      const now = Date.now();
      for (const [k, v] of Object.entries(parsed)) {
        const entry = v as EpisodeSourceCacheEntry;
        if (entry && entry.expiresAt > now) {
          // Purga automaticamente caches negativos de obras que sofreram regressão
          if (!entry.hasValidSource) {
            const lowerK = k.toLowerCase();
            if (
              lowerK.includes('63247') ||
              lowerK.includes('westworld') ||
              lowerK.includes('tt0475784') ||
              lowerK.includes('258165') ||
              lowerK.includes('eden') ||
              lowerK.includes('éden') ||
              lowerK.includes('tt21097264') ||
              lowerK.includes('tt22020214')
            ) {
              continue;
            }
          }
          this.cache.set(k, entry);
        }
      }
    } catch {
      // Fallback silencioso caso storage esteja corrompido ou inacessível
    }
  }

  private saveToStorage(): void {
    if (typeof window === 'undefined' || !window.localStorage) return;
    try {
      const obj: Record<string, EpisodeSourceCacheEntry> = {};
      const now = Date.now();
      // Salva apenas registros válidos não expirados (máx 500 para proteger cota)
      let count = 0;
      for (const [k, v] of this.cache.entries()) {
        if (v.expiresAt > now && count < 500) {
          obj[k] = v;
          count++;
        }
      }
      localStorage.setItem(STORAGE_CACHE_KEY, JSON.stringify(obj));
    } catch {}
  }

  /**
   * Invalida o cache de disponibilidade de um episódio ou temporada específica.
   */
  public invalidateEpisode(seriesId: string, season?: number, episode?: number): void {
    if (season !== undefined && episode !== undefined) {
      const key = this.getEpisodeCacheKey(seriesId, season, episode);
      this.cache.delete(key);
      this.inFlightVerifications.delete(key);
    } else {
      const prefix = `${seriesId.toLowerCase()}_`;
      for (const k of Array.from(this.cache.keys())) {
        if (k.startsWith(prefix)) {
          this.cache.delete(k);
          this.inFlightVerifications.delete(k);
        }
      }
    }
    this.saveToStorage();
  }

  /**
   * Limpa integralmente o cache de episódios.
   */
  public clearCache(): void {
    this.cache.clear();
    this.inFlightVerifications.clear();
    if (typeof window !== 'undefined' && window.localStorage) {
      try { localStorage.removeItem(STORAGE_CACHE_KEY); } catch {}
    }
  }
}

export const episodeAvailabilityService = EpisodeAvailabilityService.getInstance();
