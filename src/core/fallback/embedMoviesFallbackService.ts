import { ContentItem, ContentType } from '../../../types';
import { catalogEligibilityService } from '../catalog/CatalogEligibilityService';
import { bannedContentRegistry } from '../catalog/BannedContentRegistry';
import { adultContentService } from '../adult/AdultContentService';
import { episodeAvailabilityService } from '../episodes/episodeAvailabilityService';
import { animeSeasonMappingService } from '../anime/animeSeasonMappingService';
import { resolveCanonicalAnimeEntry, resolveCanonicalEpisodeCoordinates } from '../anime/animeSeasonNormalizer';
import { seriesSeasonMappingService } from '../series/seriesSeasonMappingService';
import { tmdbService } from '../tmdb/tmdbClient';
import { fetchEmbedMoviesFallbackSetting } from '../admin/globalSettingsClient';

/**
 * ZapiTV — EmbedMovies Sandboxed Iframe Fallback Service
 *
 * Último recurso estritamente isolado após esgotamento integral do pipeline convencional
 * (providerRegistry + sourceVerificationService + smartStreamOrchestrator + ZapiPlayer).
 *
 * Documentação oficial (https://embedmovies.org/):
 * - Filme: https://myembed.biz/filme/{id} (aceita TMDB ID numérico ou IMDb ID tt...)
 * - Série/Anime: https://myembed.biz/serie/{id}/{season}/{episode}
 */

export const EMBED_MOVIES_OFFICIAL_DOCS_URL = 'https://embedmovies.org/';
export const EMBED_MOVIES_ALLOWED_ORIGIN = 'https://myembed.biz';

/**
 * Tokens de sandbox imutáveis (Regras 10 e 11).
 * NUNCA conceder allow-popups, allow-top-navigation, allow-downloads ou similares.
 */
export const EMBED_MOVIES_SANDBOX_TOKENS = [
  'allow-scripts',
  'allow-same-origin',
  'allow-forms',
  'allow-presentation',
] as const;

export const EMBED_MOVIES_SANDBOX_ATTR = EMBED_MOVIES_SANDBOX_TOKENS.join(' ');

export const EMBED_MOVIES_FORBIDDEN_SANDBOX_TOKENS = [
  'allow-popups',
  'allow-popups-to-escape-sandbox',
  'allow-top-navigation',
  'allow-top-navigation-by-user-activation',
  'allow-top-navigation-to-custom-protocols',
  'allow-downloads',
  'allow-downloads-without-user-activation',
  'allow-modals',
  'allow-pointer-lock',
  'allow-storage-access-by-user-activation',
] as const;

export const EMBED_MOVIES_ALLOW_ATTR = 'autoplay; fullscreen; encrypted-media; picture-in-picture';
export const EMBED_MOVIES_REFERRER_POLICY = 'no-referrer' as const;
export const EMBED_MOVIES_LOAD_TIMEOUT_MS = 15_000;

/**
 * Capacidades documentadas do provedor externo (Regras 17, 18 e 23).
 * O EmbedMovies não fornece API postMessage documentada para progresso nem prova de áudio PT-BR.
 */
export const EMBED_MOVIES_CAPABILITIES = {
  supportsDocumentedProgressSync: false,
  treatsIframeLoadAsPlaybackConfirmed: false,
  audioClassification: 'unknown' as const,
  isDubbedPtBr: false,
  audioLanguageVerified: false,
} as const;

/**
 * Textos obrigatórios da janela modal de consentimento (Regra 7 — literal).
 */
export const EMBED_MOVIES_MODAL_COPY = {
  title: 'Reprodução alternativa',
  bodyLine1: 'Infelizmente, não encontramos uma fonte compatível com o player do ZapiTV.',
  bodyLine2: 'Você ainda pode assistir utilizando um player alternativo, mas ele poderá conter anúncios.',
  bodyLine3: 'Deseja prosseguir?',
  backButton: 'Voltar',
  proceedButton: 'Prosseguir',
} as const;

const SAFE_TMDB_ID_RE = /^[1-9]\d{0,9}$/;
const SAFE_IMDB_ID_RE = /^tt\d{7,10}$/;
const SAFE_EMBED_MOVIE_PATH_RE = /^\/filme\/(?:[1-9]\d{0,9}|tt\d{7,10})$/;
const SAFE_EMBED_SERIES_PATH_RE = /^\/serie\/(?:[1-9]\d{0,9}|tt\d{7,10})\/[1-9]\d{0,2}\/[1-9]\d{0,3}$/;

export interface EmbedEpisodeMetadata {
  number?: number;
  airDate?: string;
  releaseDate?: string;
  title?: string;
  id?: string;
  image?: string;
  stillPath?: string;
}

export interface EmbedMoviesAuthorizationContext {
  isWatchParty?: boolean;
  activeProfile?: { id?: string; isChild?: boolean } | null;
  episodeMetadata?: EmbedEpisodeMetadata | null;
  availableSeasons?: number[];
  knownEpisodeNumbers?: number[];
  verificationState?: string;
  allConventionalBlockedAsCam?: boolean;
}

export interface EmbedMoviesAuthorizationResult {
  authorized: boolean;
  reason?:
    | 'AUTHORIZED'
    | 'WATCH_PARTY_UNSUPPORTED'
    | 'LIVE_TV_UNSUPPORTED'
    | 'BANNED_CONTENT'
    | 'ILLEGAL_OR_RESTRICTED'
    | 'TEMPORARILY_LOCKED'
    | 'NOT_PUBLICLY_PLAYABLE'
    | 'ADULT_CONTENT_RESTRICTED'
    | 'INVALID_EPISODE_COORDINATES'
    | 'FUTURE_OR_UNAVAILABLE_EPISODE'
    | 'SEASON_NOT_AVAILABLE'
    | 'TRANSIENT_FAILURE_RETRY_CONVENTIONAL'
    | 'THEATRICAL_CAM_ONLY_BLOCKED';
}

export interface EmbedMoviesCanonicalDescriptor {
  provider: 'embedmovies';
  mediaType: 'movie' | 'series';
  idType: 'tmdb' | 'imdb';
  externalId: string;
  tmdbId?: string;
  imdbId?: string;
  canonicalTitle: string;
  season?: number;
  episode?: number;
  presentationSeason?: number;
  presentationEpisode?: number;
  embedUrl: string;
  sandbox: string;
  allow: string;
  referrerPolicy: typeof EMBED_MOVIES_REFERRER_POLICY;
  audioClassification: 'unknown';
  isDubbedPtBr: false;
  audioLanguageVerified: false;
  supportsDocumentedProgressSync: false;
  treatsIframeLoadAsPlaybackConfirmed: false;
}

export interface EmbedMoviesEvaluationResult {
  eligible: boolean;
  available: boolean;
  descriptor: EmbedMoviesCanonicalDescriptor | null;
  reason: string;
  audioClassification: 'unknown';
  isDubbedPtBr: false;
  supportsDocumentedProgressSync: false;
}

export function assertStrictEmbedSandbox(sandboxAttr: string): boolean {
  const tokens = sandboxAttr
    .split(/\s+/)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  if (tokens.length === 0) return false;
  for (const forbidden of EMBED_MOVIES_FORBIDDEN_SANDBOX_TOKENS) {
    if (tokens.includes(forbidden)) return false;
  }
  return EMBED_MOVIES_SANDBOX_TOKENS.every((required) => tokens.includes(required));
}

export function validateEmbedMoviesUrl(rawUrl: string): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.origin !== EMBED_MOVIES_ALLOWED_ORIGIN) return false;
    if (parsed.search !== '' || parsed.hash !== '') return false;
    if (parsed.username !== '' || parsed.password !== '') return false;
    return SAFE_EMBED_MOVIE_PATH_RE.test(parsed.pathname) || SAFE_EMBED_SERIES_PATH_RE.test(parsed.pathname);
  } catch {
    return false;
  }
}

function sanitizeNumericTmdbId(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const str = String(raw).trim().replace(/^tmdb[:-]?/i, '');
  return SAFE_TMDB_ID_RE.test(str) ? str : undefined;
}

function sanitizeImdbId(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const str = String(raw).trim().toLowerCase();
  return SAFE_IMDB_ID_RE.test(str) ? str : undefined;
}

export function isEpisodicContent(item: Partial<ContentItem>): boolean {
  if (!item) return false;
  if (item.mediaFormat === 'movie' || item.type === ContentType.MOVIE) return false;
  return (
    item.type === ContentType.SERIES ||
    item.type === ContentType.ANIME ||
    item.mediaFormat === 'series' ||
    item.mediaFormat === 'anime' ||
    (typeof item.seasonsCount === 'number' && item.seasonsCount > 0)
  );
}

/**
 * Regra 6 e Regra 16: valida autorização de reprodução, elegibilidade de catálogo,
 * bloqueios temporários, proteção infantil/adulto e disponibilidade oficial do episódio.
 */
export function checkEmbedMoviesAuthorization(
  item: ContentItem,
  episode?: { season: number; episode: number } | null,
  context?: EmbedMoviesAuthorizationContext
): EmbedMoviesAuthorizationResult {
  if (!item || !item.id) {
    return { authorized: false, reason: 'NOT_PUBLICLY_PLAYABLE' };
  }

  if (context?.isWatchParty) {
    return { authorized: false, reason: 'WATCH_PARTY_UNSUPPORTED' };
  }

  if ((item as any).type === 'live' || (item as any).mediaFormat === 'live') {
    return { authorized: false, reason: 'LIVE_TV_UNSUPPORTED' };
  }

  // Requisito 43: NUNCA acionar player alternativo após falha transitória/inconclusiva;
  // apenas após esgotamento real/conclusivo das fontes convencionais.
  if (context?.verificationState === 'INCONCLUSIVE' || context?.verificationState === 'SEARCHING' || context?.verificationState === 'RETRYING') {
    return { authorized: false, reason: 'TRANSIENT_FAILURE_RETRY_CONVENTIONAL' };
  }

  // Requisito 43: Se todas as fontes convencionais encontradas foram bloqueadas por CAM/gravação de cinema,
  // não contornar o bloqueio de qualidade/CAM via EmbedMovies.
  if (context?.allConventionalBlockedAsCam) {
    return { authorized: false, reason: 'THEATRICAL_CAM_ONLY_BLOCKED' };
  }

  if (bannedContentRegistry.isBanned(item)) {
    return { authorized: false, reason: 'BANNED_CONTENT' };
  }

  if (
    adultContentService.isIllegalOrExploitative(item.title || '') ||
    adultContentService.isIllegalOrExploitative(item.originalTitle || '')
  ) {
    return { authorized: false, reason: 'ILLEGAL_OR_RESTRICTED' };
  }

  if (!catalogEligibilityService.isCatalogVisibleNow(item)) {
    return { authorized: false, reason: 'TEMPORARILY_LOCKED' };
  }

  if (!catalogEligibilityService.isItemPubliclyPlayableSync(item)) {
    return { authorized: false, reason: 'NOT_PUBLICLY_PLAYABLE' };
  }

  if (adultContentService.isAdultContent(item)) {
    const profile = context?.activeProfile;
    if (!profile || profile.isChild) {
      return { authorized: false, reason: 'ADULT_CONTENT_RESTRICTED' };
    }
    if (!adultContentService.canAccessAdult(profile as any)) {
      return { authorized: false, reason: 'ADULT_CONTENT_RESTRICTED' };
    }
    if (profile.id && !adultContentService.isAgeConfirmed(profile.id)) {
      return { authorized: false, reason: 'ADULT_CONTENT_RESTRICTED' };
    }
  }

  if (isEpisodicContent(item)) {
    if (
      !episode ||
      !Number.isSafeInteger(episode.season) ||
      !Number.isSafeInteger(episode.episode) ||
      episode.season < 1 ||
      episode.episode < 1
    ) {
      return { authorized: false, reason: 'INVALID_EPISODE_COORDINATES' };
    }

    if (context?.availableSeasons && context.availableSeasons.length > 0 && !context.availableSeasons.includes(episode.season)) {
      return { authorized: false, reason: 'SEASON_NOT_AVAILABLE' };
    }

    if (
      context?.knownEpisodeNumbers &&
      context.knownEpisodeNumbers.length > 0 &&
      !context.knownEpisodeNumbers.includes(episode.episode)
    ) {
      return { authorized: false, reason: 'INVALID_EPISODE_COORDINATES' };
    }

    if (context?.episodeMetadata) {
      // Nota: 'unavailable' em classifyEpisodeStatus significa ausência de fonte convencional
      // recém-registrada por recordEpisodeSourceFailed (exatamente o gatilho do fallback);
      // somente 'future' representa episódio ainda não lançado/não autorizado.
      const epStatus = episodeAvailabilityService.classifyEpisodeStatus(
        {
          number: episode.episode,
          airDate: context.episodeMetadata.airDate,
          releaseDate: context.episodeMetadata.releaseDate,
          title: context.episodeMetadata.title,
          id: context.episodeMetadata.id,
          image: context.episodeMetadata.image,
          stillPath: context.episodeMetadata.stillPath,
        },
        {
          seriesYear: item.year,
        }
      );
      if (epStatus === 'future') {
        return { authorized: false, reason: 'FUTURE_OR_UNAVAILABLE_EPISODE' };
      }
    }
  }

  return { authorized: true, reason: 'AUTHORIZED' };
}

/**
 * Regra 5 e Regra 16: constrói o descritor canônico do EmbedMovies preservando
 * identidade TMDB/IMDb, eras de franquia (ex: Doctor Who) e temporadas canônicas de animes
 * (ex: Diários de uma Apotecária), sem jamais misturar IDs AniList/Kitsu como TMDB ID.
 */
export function buildEmbedMoviesCanonicalDescriptorSync(
  item: ContentItem,
  episode?: { season: number; episode: number } | null
): EmbedMoviesCanonicalDescriptor | null {
  const episodic = isEpisodicContent(item);
  let resolvedTmdbId = sanitizeNumericTmdbId(item.tmdbId);
  let resolvedImdbId = sanitizeImdbId(item.imdbId);
  let targetSeason = episode?.season;
  let targetEpisode = episode?.episode;
  let canonicalTitle = (item.title || item.originalTitle || '').trim();

  // Nunca tratar IDs AniList/Kitsu (ex: al-161645, anilist-161645, kitsu-...) como TMDB ID
  if (!resolvedTmdbId && typeof item.id === 'string') {
    const explicitTmdb = item.id.match(/^tmdb[-:]?([1-9]\d{0,9})$/i);
    if (explicitTmdb) {
      resolvedTmdbId = explicitTmdb[1];
    }
  }
  if (!resolvedImdbId && typeof item.id === 'string' && SAFE_IMDB_ID_RE.test(item.id.trim().toLowerCase())) {
    resolvedImdbId = item.id.trim().toLowerCase();
  }

  if (episodic) {
    if (!targetSeason || !targetEpisode || targetSeason < 1 || targetEpisode < 1) {
      return null;
    }

    // 1. Mapeamento canônico de séries multi-era (ex: Doctor Who 1963 / 2005 / 2024)
    const franchiseEra = seriesSeasonMappingService.identifyFranchiseVersion(item);
    if (franchiseEra === 'modern_2005') {
      const mapping = seriesSeasonMappingService.mapPresentationToProductionSeason(targetSeason);
      resolvedTmdbId = sanitizeNumericTmdbId(mapping.targetTmdbId) || resolvedTmdbId;
      resolvedImdbId = sanitizeImdbId(mapping.targetImdbId) || resolvedImdbId;
      targetSeason = mapping.targetSeason;
    } else if (franchiseEra === 'classic_1963') {
      resolvedTmdbId = '121';
      resolvedImdbId = 'tt0056751';
    } else if (franchiseEra === 'era_2024') {
      resolvedTmdbId = '239770';
      resolvedImdbId = 'tt30842880';
    }

    // 2. Mapeamento canônico de animes (ex: Diários de uma Apotecária / Dr. Stone / Solo Leveling)
    if (item.type === ContentType.ANIME || item.aniListId || item.malId || item.kitsuId) {
      const animeIdentity = animeSeasonMappingService.resolveAnimeTmdbIdentity(item);
      const canonicalAnime = resolveCanonicalAnimeEntry({
        ...item,
        tmdbId: resolvedTmdbId || animeIdentity?.tmdbId,
        imdbId: resolvedImdbId || animeIdentity?.imdbId,
      });

      if (animeIdentity?.tmdbId) {
        resolvedTmdbId = sanitizeNumericTmdbId(animeIdentity.tmdbId) || resolvedTmdbId;
      }
      if (canonicalAnime?.tmdbId) {
        resolvedTmdbId = sanitizeNumericTmdbId(canonicalAnime.tmdbId) || resolvedTmdbId;
      }
      if (!resolvedImdbId && (animeIdentity?.imdbId || canonicalAnime?.imdbId)) {
        resolvedImdbId = sanitizeImdbId(animeIdentity?.imdbId || canonicalAnime?.imdbId);
      }
      if (animeIdentity?.canonicalTitle) {
        canonicalTitle = animeIdentity.canonicalTitle;
      }

      const coords = resolveCanonicalEpisodeCoordinates(
        {
          ...item,
          tmdbId: resolvedTmdbId || item.tmdbId,
          imdbId: resolvedImdbId || item.imdbId,
        },
        targetSeason,
        targetEpisode
      );
      if (coords && coords.season >= 1 && coords.episode >= 1) {
        targetSeason = coords.season;
        targetEpisode = coords.episode;
      }
    }
  }

  // Prioridade de identificador conforme testes reais no EmbedMovies:
  // - TMDB numérico é o identificador mais confiável tanto para filmes quanto para séries/animes.
  // - IMDb (tt...) funciona como fallback secundário caso TMDB numérico não esteja disponível.
  const externalId = resolvedTmdbId || resolvedImdbId;
  const idType: 'tmdb' | 'imdb' | null = resolvedTmdbId ? 'tmdb' : resolvedImdbId ? 'imdb' : null;
  if (!externalId || !idType) {
    return null;
  }

  const embedUrl = episodic
    ? `${EMBED_MOVIES_ALLOWED_ORIGIN}/serie/${externalId}/${targetSeason}/${targetEpisode}`
    : `${EMBED_MOVIES_ALLOWED_ORIGIN}/filme/${externalId}`;

  if (!validateEmbedMoviesUrl(embedUrl) || !assertStrictEmbedSandbox(EMBED_MOVIES_SANDBOX_ATTR)) {
    return null;
  }

  return {
    provider: 'embedmovies',
    mediaType: episodic ? 'series' : 'movie',
    idType,
    externalId,
    tmdbId: resolvedTmdbId,
    imdbId: resolvedImdbId,
    canonicalTitle: canonicalTitle || item.title || 'Conteúdo',
    season: episodic ? targetSeason : undefined,
    episode: episodic ? targetEpisode : undefined,
    presentationSeason: episodic ? episode?.season : undefined,
    presentationEpisode: episodic ? episode?.episode : undefined,
    embedUrl,
    sandbox: EMBED_MOVIES_SANDBOX_ATTR,
    allow: EMBED_MOVIES_ALLOW_ATTR,
    referrerPolicy: EMBED_MOVIES_REFERRER_POLICY,
    audioClassification: 'unknown',
    isDubbedPtBr: false,
    audioLanguageVerified: false,
    supportsDocumentedProgressSync: false,
    treatsIframeLoadAsPlaybackConfirmed: false,
  };
}

/**
 * Resolve identificadores ausentes via TMDB oficial (quando possível) sem usar similaridade textual solta,
 * e constrói o descritor canônico final.
 */
export async function resolveEmbedMoviesCanonicalDescriptor(
  item: ContentItem,
  episode?: { season: number; episode: number } | null,
  signal?: AbortSignal
): Promise<EmbedMoviesCanonicalDescriptor | null> {
  if (signal?.aborted) return null;

  let enrichedItem = item;
  const initialDescriptor = buildEmbedMoviesCanonicalDescriptorSync(item, episode);

  // Se é série/anime e só temos IMDb (sem TMDB numérico), tenta resolver TMDB numérico oficial
  if (initialDescriptor && initialDescriptor.mediaType === 'series' && initialDescriptor.idType === 'imdb' && initialDescriptor.imdbId) {
    try {
      const resolvedFromImdb = await Promise.race([
        tmdbService.findByImdb(initialDescriptor.imdbId, 'series'),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
      ]);
      if (signal?.aborted) return null;
      const candidateTmdb = sanitizeNumericTmdbId(resolvedFromImdb?.tmdbId || resolvedFromImdb?.id);
      if (candidateTmdb && resolvedFromImdb && isEpisodicContent(resolvedFromImdb)) {
        enrichedItem = { ...item, tmdbId: candidateTmdb };
      }
    } catch {
      // Mantém descritor inicial se resolução complementar falhar
    }
  } else if (!initialDescriptor && item.tmdbId) {
    try {
      const imdb = await Promise.race([
        tmdbService.getImdbId(String(item.tmdbId), isEpisodicContent(item) ? 'series' : 'movie'),
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 3000)),
      ]);
      if (signal?.aborted) return null;
      if (imdb) {
        enrichedItem = { ...item, imdbId: imdb };
      }
    } catch {
      return null;
    }
  }

  return buildEmbedMoviesCanonicalDescriptorSync(enrichedItem, episode);
}

/**
 * Avaliação completa de último recurso:
 * 1. Verifica autorização e elegibilidade do conteúdo (Regra 6 e 16)
 * 2. Resolve descritor canônico (Regra 5 e 16)
 * 3. Verifica política administrativa global (Regra 21)
 * 4. Verifica disponibilidade e compatibilidade de isolamento no backend (Regra 6 e 11)
 */
export async function evaluateEmbedMoviesFallback(
  item: ContentItem,
  episode?: { season: number; episode: number } | null,
  options?: {
    authorizationContext?: EmbedMoviesAuthorizationContext;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
  }
): Promise<EmbedMoviesEvaluationResult> {
  const deny = (reason: string): EmbedMoviesEvaluationResult => ({
    eligible: false,
    available: false,
    descriptor: null,
    reason,
    audioClassification: 'unknown',
    isDubbedPtBr: false,
    supportsDocumentedProgressSync: false,
  });

  if (options?.signal?.aborted) {
    return deny('CANCELLED');
  }

  const authCheck = checkEmbedMoviesAuthorization(item, episode, options?.authorizationContext);
  if (!authCheck.authorized) {
    return deny(authCheck.reason || 'UNAUTHORIZED');
  }

  const descriptor = await resolveEmbedMoviesCanonicalDescriptor(item, episode, options?.signal);
  if (!descriptor) {
    return deny('CANONICAL_ID_UNAVAILABLE');
  }

  if (options?.signal?.aborted) {
    return deny('CANCELLED');
  }

  // Checagem administrativa global (Regra 21)
  try {
    if (!options?.fetchImpl) {
      const setting = await fetchEmbedMoviesFallbackSetting(options?.signal);
      if (!setting.enabled) {
        return deny('DISABLED_BY_ADMIN');
      }
    }
  } catch {
    // Se a consulta isolada da flag falhar por rede transitória, o endpoint /check valida a política no servidor.
  }

  if (options?.signal?.aborted) {
    return deny('CANCELLED');
  }

  const fetchImpl = options?.fetchImpl ?? fetch;
  const params = new URLSearchParams({
    type: descriptor.mediaType,
    id: descriptor.externalId,
  });
  if (descriptor.mediaType === 'series' && descriptor.season && descriptor.episode) {
    params.set('season', String(descriptor.season));
    params.set('episode', String(descriptor.episode));
  }

  try {
    const requestSignal = options?.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(7000)])
      : AbortSignal.timeout(7000);

    const response = await fetchImpl(`/api/fallback/embedmovies/check?${params.toString()}`, {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
      signal: requestSignal,
    });

    if (!response.ok) {
      return deny(`CHECK_HTTP_${response.status}`);
    }

    const body = await response.json().catch(() => null);
    if (!body || body.available !== true || body.sandboxCompatible !== true) {
      return deny(body?.reason || 'PROVIDER_UNAVAILABLE');
    }

    const confirmedUrl = typeof body.embedUrl === 'string' && validateEmbedMoviesUrl(body.embedUrl)
      ? body.embedUrl
      : descriptor.embedUrl;

    return {
      eligible: true,
      available: true,
      descriptor: {
        ...descriptor,
        embedUrl: confirmedUrl,
      },
      reason: body.reason || 'VERIFIED_REACHABLE',
      audioClassification: 'unknown',
      isDubbedPtBr: false,
      supportsDocumentedProgressSync: false,
    };
  } catch (err: any) {
    if (options?.signal?.aborted || err?.name === 'AbortError') {
      return deny('CANCELLED');
    }
    return deny('CHECK_NETWORK_ERROR');
  }
}
