import { seriesSeasonMappingService } from '../series/seriesSeasonMappingService';
/**
 * ZapiTV — CanonicalMediaIdentity
 * Estabelece a identidade canônica obrigatória para qualquer mídia (filme, série ou anime)
 * antes da busca e seleção de fontes de reprodução.
 */

import { ContentItem, ContentType } from '../../../types';
import { theatricalFilterService } from '../catalog/theatricalFilterService';
import { canonicalCatalogMaster } from '../catalog/CanonicalCatalogMaster';
import {
  extractExplicitSeasonFromTitle,
  isNonSeriesAnimeEntry,
  normalizeUnicodeTitle,
  resolveCanonicalAnimeEntry,
  resolveCanonicalEpisodeCoordinates,
  stripSeasonSuffixFromTitle
} from '../anime/animeSeasonNormalizer';

export interface CanonicalMediaIdentity {
  id: string;
  canonicalId?: string;
  tmdbId?: string;
  imdbId?: string;
  aniListId?: number;
  malId?: number;
  title: string;
  originalTitle?: string;
  year: number;
  type: ContentType;
  season?: number;
  episode?: number;
  absoluteEpisode?: number;
  genres: string[];
  isChildFriendly: boolean;
  isTheatricalUnreleased: boolean;
  approximateDurationMinutes?: number;
  knownAliases: string[];
}

/**
 * Palavras irrelevantes que não devem ser usadas isoladamente para validar títulos
 */
const STOP_WORDS = new Set([
  'o', 'a', 'os', 'as', 'um', 'uma', 'uns', 'umas',
  'de', 'do', 'da', 'dos', 'das', 'em', 'no', 'na',
  'por', 'para', 'com', 'sem', 'sob', 'sobre',
  'the', 'a', 'an', 'of', 'in', 'on', 'at', 'to', 'for', 'with'
]);

export class CanonicalIdentityService {
  public isSameWork(
    expected: Partial<ContentItem> & Pick<ContentItem, 'title' | 'originalTitle' | 'year' | 'type'>,
    candidate: Partial<ContentItem> & Pick<ContentItem, 'title' | 'originalTitle' | 'year' | 'type'>
  ): boolean {
    const expIsMovie = expected.type === ContentType.MOVIE || expected.mediaFormat === 'movie';
    const candIsMovie = candidate.type === ContentType.MOVIE || candidate.mediaFormat === 'movie';
    if (expIsMovie !== candIsMovie) return false;

    if (isNonSeriesAnimeEntry(expected) !== isNonSeriesAnimeEntry(candidate)) return false;

    const era1 = seriesSeasonMappingService.identifyFranchiseVersion(expected);
    const era2 = seriesSeasonMappingService.identifyFranchiseVersion(candidate);
    if (era1 && era2 && era1 !== era2) return false;

    // Correspondência canônica verificada de franquias de anime (ex: AniList S1/S2/S3 <-> TMDB 220542)
    if (!expIsMovie && !candIsMovie) {
      const canonExp = resolveCanonicalAnimeEntry(expected);
      const canonCand = resolveCanonicalAnimeEntry(candidate);
      if (canonExp && canonCand) {
        return canonExp.canonicalSeriesId === canonCand.canonicalSeriesId;
      }
    }

    if (expected.type !== candidate.type) return false;

    // IDs externos confiáveis idênticos (quando ambos são do mesmo tipo)
    if (expected.imdbId && candidate.imdbId && expected.imdbId.trim().toLowerCase() === candidate.imdbId.trim().toLowerCase()) {
      return true;
    }
    if (expected.tmdbId && candidate.tmdbId && String(expected.tmdbId).trim() === String(candidate.tmdbId).trim()) {
      return true;
    }

    const collectTitles = (obj: Partial<ContentItem>) => {
      const raw = [
        obj.title,
        obj.originalTitle,
        ...(obj.alternateTitles || []),
        ...(obj.knownAliases || [])
      ].filter((v): v is string => Boolean(v && v.trim()));
      const normalized = new Set<string>();
      for (const value of raw) {
        const norm = this.normalizeTitle(value);
        if (norm.length >= 3) normalized.add(norm);
        const stripped = this.normalizeTitle(stripSeasonSuffixFromTitle(value));
        if (stripped.length >= 3) normalized.add(stripped);
      }
      return normalized;
    };

    const titles = collectTitles(expected);
    const candidates = collectTitles(candidate);
    const hasTitleMatch = Array.from(titles).some(title => candidates.has(title));
    if (!hasTitleMatch) return false;

    if (expected.year && candidate.year && Math.abs(expected.year - candidate.year) > 1) {
      // Permite diferença de ano apenas quando uma das entradas representa temporada sequencial de anime/série
      const hasSeasonMarker = Boolean(
        extractExplicitSeasonFromTitle(expected.title) ||
        extractExplicitSeasonFromTitle(expected.originalTitle) ||
        extractExplicitSeasonFromTitle(candidate.title) ||
        extractExplicitSeasonFromTitle(candidate.originalTitle)
      );
      if (expIsMovie || !hasSeasonMarker) {
        return false;
      }
    }
    return true;
  }
  /**
   * Constrói a identidade canônica a partir de um ContentItem e parâmetros de episódio
   */
  public buildIdentity(
    item: ContentItem,
    epParams?: { season: number; episode: number; absoluteEpisode?: number } | null
  ): CanonicalMediaIdentity {
    const genres = (item.genres || []).map(g => g.toLowerCase());
    
    // Identifica se é conteúdo estritamente infantil ou familiar (ex: Doraemon, Ben 10, Peppa Pig)
    const isChildFriendly = (
      genres.some(g => /infantil|fam[ií]lia|kids|children|desenho|crian[çc]a/i.test(g)) ||
      /doraemon|peppa|galinha pintadinha|patrulha canina|pocoyo|chaves/i.test(item.title)
    );

    // Identifica apenas filmes cuja estreia ainda está no futuro.
    const currentYear = new Date().getFullYear();
    const isTheatricalUnreleased = (
      theatricalFilterService.isKnownUnreleasedOrTheatrical(item) ||
      Boolean(item.year && item.year > currentYear)
    );

    const aliases: string[] = [item.title.toLowerCase()];
    if (item.originalTitle) {
      aliases.push(item.originalTitle.toLowerCase());
    }

    // Preserva títulos alternativos explícitos fornecidos por metadados confiáveis
    const extraSources = [(item as any).alternateTitles, (item as any).knownAliases].filter(Array.isArray);
    const extraAliases: string[] = [];
    for (const arr of extraSources) {
      arr.forEach((alias: any) => {
        if (typeof alias === 'string' && alias.trim().length >= 2) {
          extraAliases.push(alias.trim().toLowerCase());
        }
      });
    }
    if (Array.isArray(extraAliases)) {
      extraAliases.forEach((alias: any) => {
        if (typeof alias === 'string' && alias.trim().length >= 3) {
          aliases.push(alias.trim().toLowerCase());
        }
      });
    }

    // Adiciona variações completas de subtítulo apenas se a parte constituir um nome substancial
    // e NUNCA palavras isoladas ou abreviações arbitrárias que gerem falsas colisões (ex: "Chicago" para "Chicago Typewriter")
    const addSubTitleParts = (raw: string | undefined) => {
      if (!raw) return;
      const parts = raw.split(/[:\-\–\—/|]/);
      if (parts.length > 1) {
        parts.forEach(p => {
          const clean = p.trim().toLowerCase();
          const tokens = this.extractSignificantTokens(clean);
          // Exige pelo menos 2 palavras significativas para que um subtítulo seja considerado um alias válido
          if (tokens.length >= 2 && clean.length >= 8) {
            aliases.push(clean);
          }
        });
      }
    };
    addSubTitleParts(item.title);
    addSubTitleParts(item.originalTitle);

    // Aliases oficiais para temporadas posteriores (ex: "Clevatess II", "Mushoku Tensei II" para temporada 2)
    if (epParams?.season && epParams.season > 1) {
      const romanNumerals = ['', 'i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix', 'x'];
      const roman = romanNumerals[epParams.season];
      if (roman) {
        aliases.push(`${item.title.toLowerCase()} ${roman}`);
        if (item.originalTitle) {
          aliases.push(`${item.originalTitle.toLowerCase()} ${roman}`);
        }
      }
      aliases.push(`${item.title.toLowerCase()} season ${epParams.season}`);
      aliases.push(`${item.title.toLowerCase()} temporada ${epParams.season}`);
    }

    // Aliases específicos conhecidos
    const whoEra = seriesSeasonMappingService.identifyFranchiseVersion({
      id: item.id,
      tmdbId: item.tmdbId,
      imdbId: item.imdbId,
      title: item.title,
      year: item.year
    });
    if (whoEra === 'modern_2005') {
      aliases.push('doctor who', 'doctor who 2005', 'dr who');
    } else if (whoEra === 'classic_1963') {
      aliases.push('doctor who 1963', 'doctor who classic', 'classic doctor who');
    } else if (whoEra === 'era_2024') {
      aliases.push('doctor who 2024');
    }

    if (/doraemon/i.test(item.title)) {
      aliases.push('doraemon', 'gato do futuro', 'ドラえもん');
    }
    if (/hope.*primeiro.*impacto/i.test(item.title)) {
      aliases.push('hope', 'hopeu', '호프');
    }
    if (/bleach.*thousand|bleach.*sennen/i.test(item.title) || /bleach.*thousand|bleach.*sennen/i.test(item.originalTitle || '')) {
      aliases.push('bleach sennen kessen hen', 'bleach sennen kessen-hen', 'bleach thousand-year blood war', 'bleach: sennen kessen-hen', 'bleach: thousand-year blood war');
    }
    if (/dr\.?\s*stone/i.test(item.title) || /dr\.?\s*stone/i.test(item.originalTitle || '')) {
      aliases.push('dr. stone', 'dr stone', 'dr.stone', 'dokuta suton', 'ドクターストーン');
    }
    if (/verity/i.test(item.title) || /verity/i.test(item.originalTitle || '')) {
      aliases.push('verity', 'the verity');
    }
    if (/odisseia|odyssey/i.test(item.title) || /odisseia|odyssey/i.test(item.originalTitle || '')) {
      aliases.push('odyssey', 'the odyssey', 'odisseia', 'a odisseia', 'odyssea');
    }
    if (/sussurros.*cora[cç][aã]o|whisper.*heart|mimi.*sumaseba/i.test(item.title) || /sussurros.*cora[cç][aã]o|whisper.*heart|mimi.*sumaseba/i.test(item.originalTitle || '')) {
      aliases.push('whisper of the heart', 'mimi wo sumaseba', 'sussurros do coracao');
    }

    const canonicalAnime = !isNonSeriesAnimeEntry(item) ? resolveCanonicalAnimeEntry(item) : null;
    if (canonicalAnime?.aliases) {
      canonicalAnime.aliases.forEach(a => aliases.push(a.toLowerCase()));
    }

    const resolvedImdb = item.imdbId || canonicalAnime?.imdbId;
    const resolvedTmdb = item.tmdbId ? String(item.tmdbId) : canonicalAnime?.tmdbId;
    const epCoords = epParams
      ? resolveCanonicalEpisodeCoordinates({ ...item, tmdbId: resolvedTmdb, imdbId: resolvedImdb }, epParams.season, epParams.episode)
      : undefined;
    const absoluteEpisode = epParams?.absoluteEpisode ?? epCoords?.absoluteNumber;

    const canonicalId = item.canonicalId || canonicalCatalogMaster.buildCanonicalId(
      item.type,
      resolvedImdb ? 'imdb' : (item.aniListId ? 'anilist' : (resolvedTmdb ? 'tmdb' : 'local')),
      resolvedImdb || item.aniListId || resolvedTmdb || item.id,
      epParams
    );

    return {
      id: item.id,
      canonicalId,
      tmdbId: resolvedTmdb,
      imdbId: resolvedImdb,
      aniListId: item.aniListId,
      malId: item.malId,
      title: item.title,
      originalTitle: item.originalTitle,
      year: item.year || currentYear,
      type: item.type,
      season: epParams?.season,
      episode: epParams?.episode,
      absoluteEpisode,
      genres: item.genres || [],
      isChildFriendly,
      isTheatricalUnreleased,
      knownAliases: Array.from(new Set(aliases))
    };
  }

  /**
   * Normaliza um título removendo pontuações, anos e tags de qualidade,
   * preservando letras Unicode (inclusive kanji/kana/hangul/cirílico).
   */
  public normalizeTitle(str: string): string {
    return normalizeUnicodeTitle(str);
  }

  /**
   * Extrai palavras-chave significativas para comparação
   */
  public extractSignificantTokens(title: string): string[] {
    const normalized = this.normalizeTitle(title);
    return normalized
      .split(' ')
      .filter(w => w.length >= 3 && !STOP_WORDS.has(w));
  }
}

export const canonicalIdentityService = new CanonicalIdentityService();
