/**
 * ZapiTV — AnimeSeasonMappingService
 * Mapeamento e resolução canônica de animes entre AniList, MyAnimeList (MAL) e TMDB.
 * 
 * Responsabilidades:
 * 1. Associar registros de animes (que no AniList frequentemente possuem entradas separadas por temporada ou cour)
 *    à produção e temporada correta no TMDB (onde todas as temporadas compõem uma única série de TV).
 * 2. Garantir que episódios de temporadas diferentes NUNCA sejam misturados.
 * 3. Prevenir que IDs do AniList sejam tratados cegamente como números de temporada no TMDB.
 * 4. Suportar resolução instantânea via dicionário verificado e fallback dinâmico resiliente com validação estrita.
 */

import { ContentItem, ContentType } from '../../../types';
import { tmdbService } from '../tmdb/tmdbClient';
import { LruCache } from '../cache/LruCache';
import {
  extractExplicitSeasonFromTitle,
  isNonSeriesAnimeEntry,
  matchSplitAnimeSeasonEntry,
  resolveCanonicalAnimeEntry,
  stripSeasonSuffixFromTitle
} from './animeSeasonNormalizer';

export interface AnimeSeasonMapEntry {
  canonicalSeriesId: string;
  tmdbId: string;
  imdbId?: string;
  defaultSeason: number;
  canonicalTitle: string;
  seasonsCount?: number;
  aniListId?: number;
  malId?: number;
  kitsuId?: number;
}

// Mapeamento canônico verificado de franquias oficiais de anime
const VERIFIED_ANIME_MAPS: Record<number, AnimeSeasonMapEntry> = {
  // Diários de uma Apotecária (The Apothecary Diaries / Kusuriya no Hitorigoto)
  161645: { canonicalSeriesId: 'anime-the-apothecary-diaries', tmdbId: '220542', imdbId: 'tt26743760', defaultSeason: 1, canonicalTitle: 'Diários de uma Apotecária', seasonsCount: 3, aniListId: 161645, malId: 54492, kitsuId: 47083 },
  176301: { canonicalSeriesId: 'anime-the-apothecary-diaries', tmdbId: '220542', imdbId: 'tt26743760', defaultSeason: 2, canonicalTitle: 'Diários de uma Apotecária', seasonsCount: 3, aniListId: 176301, malId: 58514, kitsuId: 48649 },
  195516: { canonicalSeriesId: 'anime-the-apothecary-diaries', tmdbId: '220542', imdbId: 'tt26743760', defaultSeason: 3, canonicalTitle: 'Diários de uma Apotecária', seasonsCount: 3, aniListId: 195516, malId: 61987, kitsuId: 50021 },
  200927: { canonicalSeriesId: 'anime-the-apothecary-diaries', tmdbId: '220542', imdbId: 'tt26743760', defaultSeason: 3, canonicalTitle: 'Diários de uma Apotecária', seasonsCount: 3, aniListId: 200927, malId: 62841, kitsuId: 50896 },

  // Dr. Stone
  105333: { canonicalSeriesId: 'anime-dr-stone', tmdbId: '86031', imdbId: 'tt9679542', defaultSeason: 1, canonicalTitle: 'Dr. Stone', seasonsCount: 3, aniListId: 105333, malId: 38691 },
  113936: { canonicalSeriesId: 'anime-dr-stone', tmdbId: '86031', imdbId: 'tt9679542', defaultSeason: 2, canonicalTitle: 'Dr. Stone: Stone Wars', seasonsCount: 3, aniListId: 113936, malId: 40852 },
  142876: { canonicalSeriesId: 'anime-dr-stone', tmdbId: '86031', imdbId: 'tt9679542', defaultSeason: 0, canonicalTitle: 'Dr. Stone: Ryuusui', seasonsCount: 3, aniListId: 142876, malId: 50612 },
  131518: { canonicalSeriesId: 'anime-dr-stone', tmdbId: '86031', imdbId: 'tt9679542', defaultSeason: 3, canonicalTitle: 'Dr. Stone: New World', seasonsCount: 3, aniListId: 131518, malId: 48549 },
  162670: { canonicalSeriesId: 'anime-dr-stone', tmdbId: '86031', imdbId: 'tt9679542', defaultSeason: 3, canonicalTitle: 'Dr. Stone: New World Part 2', seasonsCount: 3, aniListId: 162670, malId: 55644 },
  172019: { canonicalSeriesId: 'anime-dr-stone', tmdbId: '86031', imdbId: 'tt9679542', defaultSeason: 4, canonicalTitle: 'Dr. Stone: Science Future', seasonsCount: 4, aniListId: 172019, malId: 57592 },

  // Solo Leveling
  151807: { canonicalSeriesId: 'anime-solo-leveling', tmdbId: '127532', imdbId: 'tt21209876', defaultSeason: 1, canonicalTitle: 'Solo Leveling', seasonsCount: 2, aniListId: 151807 },
  176496: { canonicalSeriesId: 'anime-solo-leveling', tmdbId: '127532', imdbId: 'tt21209876', defaultSeason: 2, canonicalTitle: 'Solo Leveling', seasonsCount: 2, aniListId: 176496 },

  // Dandadan
  171018: { canonicalSeriesId: 'anime-dandadan', tmdbId: '240411', imdbId: 'tt30217403', defaultSeason: 1, canonicalTitle: 'Dandadan', seasonsCount: 2, aniListId: 171018 },
  185660: { canonicalSeriesId: 'anime-dandadan', tmdbId: '240411', imdbId: 'tt30217403', defaultSeason: 2, canonicalTitle: 'Dandadan', seasonsCount: 2, aniListId: 185660 },

  // Bleach
  269:    { canonicalSeriesId: 'anime-bleach-classic', tmdbId: '30984', imdbId: 'tt0434665', defaultSeason: 1, canonicalTitle: 'Bleach', seasonsCount: 2, aniListId: 269 },
  116674: { canonicalSeriesId: 'anime-bleach-tybw', tmdbId: '30984', imdbId: 'tt0434665', defaultSeason: 2, canonicalTitle: 'Bleach: Thousand-Year Blood War', seasonsCount: 2, aniListId: 116674 },

  // Frieren
  154587: { canonicalSeriesId: 'anime-frieren', tmdbId: '209867', imdbId: 'tt22248376', defaultSeason: 1, canonicalTitle: "Frieren: Beyond Journey's End", seasonsCount: 2, aniListId: 154587 },
  182255: { canonicalSeriesId: 'anime-frieren', tmdbId: '209867', imdbId: 'tt22248376', defaultSeason: 2, canonicalTitle: "Frieren: Beyond Journey's End", seasonsCount: 2, aniListId: 182255 },

  // Chainsaw Man
  127230: { canonicalSeriesId: 'anime-chainsaw-man', tmdbId: '114410', imdbId: 'tt13616990', defaultSeason: 1, canonicalTitle: 'Chainsaw Man', seasonsCount: 1, aniListId: 127230 },

  // Jujutsu Kaisen
  113415: { canonicalSeriesId: 'anime-jujutsu-kaisen', tmdbId: '95479', imdbId: 'tt12343534', defaultSeason: 1, canonicalTitle: 'Jujutsu Kaisen', seasonsCount: 2, aniListId: 113415 },
  145064: { canonicalSeriesId: 'anime-jujutsu-kaisen', tmdbId: '95479', imdbId: 'tt12343534', defaultSeason: 2, canonicalTitle: 'Jujutsu Kaisen Season 2', seasonsCount: 2, aniListId: 145064 },

  // Demon Slayer (Kimetsu no Yaiba)
  101922: { canonicalSeriesId: 'anime-demon-slayer', tmdbId: '85937', imdbId: 'tt9335498', defaultSeason: 1, canonicalTitle: 'Demon Slayer: Kimetsu no Yaiba', seasonsCount: 4, aniListId: 101922 },
  129874: { canonicalSeriesId: 'anime-demon-slayer', tmdbId: '85937', imdbId: 'tt9335498', defaultSeason: 2, canonicalTitle: 'Demon Slayer: Mugen Train Arc', seasonsCount: 4, aniListId: 129874 },
  142329: { canonicalSeriesId: 'anime-demon-slayer', tmdbId: '85937', imdbId: 'tt9335498', defaultSeason: 2, canonicalTitle: 'Demon Slayer: Entertainment District Arc', seasonsCount: 4, aniListId: 142329 },
  145139: { canonicalSeriesId: 'anime-demon-slayer', tmdbId: '85937', imdbId: 'tt9335498', defaultSeason: 3, canonicalTitle: 'Demon Slayer: Swordsmith Village Arc', seasonsCount: 4, aniListId: 145139 },
  166240: { canonicalSeriesId: 'anime-demon-slayer', tmdbId: '85937', imdbId: 'tt9335498', defaultSeason: 4, canonicalTitle: 'Demon Slayer: Hashira Training Arc', seasonsCount: 4, aniListId: 166240 },

  // Attack on Titan (Shingeki no Kyojin)
  16498:  { canonicalSeriesId: 'anime-attack-on-titan', tmdbId: '1429', imdbId: 'tt2560140', defaultSeason: 1, canonicalTitle: 'Attack on Titan', seasonsCount: 4, aniListId: 16498 },
  20958:  { canonicalSeriesId: 'anime-attack-on-titan', tmdbId: '1429', imdbId: 'tt2560140', defaultSeason: 2, canonicalTitle: 'Attack on Titan Season 2', seasonsCount: 4, aniListId: 20958 },
  99147:  { canonicalSeriesId: 'anime-attack-on-titan', tmdbId: '1429', imdbId: 'tt2560140', defaultSeason: 3, canonicalTitle: 'Attack on Titan Season 3', seasonsCount: 4, aniListId: 99147 },
  110277: { canonicalSeriesId: 'anime-attack-on-titan', tmdbId: '1429', imdbId: 'tt2560140', defaultSeason: 4, canonicalTitle: 'Attack on Titan: The Final Season', seasonsCount: 4, aniListId: 110277 },

  // Blue Lock
  137822: { canonicalSeriesId: 'anime-blue-lock', tmdbId: '131041', imdbId: 'tt15234904', defaultSeason: 1, canonicalTitle: 'Blue Lock', seasonsCount: 2, aniListId: 137822 },
  163148: { canonicalSeriesId: 'anime-blue-lock', tmdbId: '131041', imdbId: 'tt15234904', defaultSeason: 2, canonicalTitle: 'Blue Lock: Vs. U-20 Japan', seasonsCount: 2, aniListId: 163148 },

  // Spy x Family
  140960: { canonicalSeriesId: 'anime-spy-family', tmdbId: '120089', imdbId: 'tt13706018', defaultSeason: 1, canonicalTitle: 'Spy x Family', seasonsCount: 2, aniListId: 140960 },
  158870: { canonicalSeriesId: 'anime-spy-family', tmdbId: '120089', imdbId: 'tt13706018', defaultSeason: 2, canonicalTitle: 'Spy x Family Season 2', seasonsCount: 2, aniListId: 158870 },

  // Kaiju No. 8
  153288: { canonicalSeriesId: 'anime-kaiju-no-8', tmdbId: '206586', imdbId: 'tt21614728', defaultSeason: 1, canonicalTitle: 'Kaiju No. 8', seasonsCount: 1, aniListId: 153288 },

  // One Piece (1999)
  21: { canonicalSeriesId: 'anime-one-piece', tmdbId: '37854', imdbId: 'tt0388629', defaultSeason: 1, canonicalTitle: 'One Piece', seasonsCount: 23, aniListId: 21, malId: 21 },
};

export class AnimeSeasonMappingService {
  private static instance: AnimeSeasonMappingService;
  private memoryCache = new LruCache<string, AnimeSeasonMapEntry>(300);

  private constructor() {}

  public static getInstance(): AnimeSeasonMappingService {
    if (!AnimeSeasonMappingService.instance) {
      AnimeSeasonMappingService.instance = new AnimeSeasonMappingService();
    }
    return AnimeSeasonMappingService.instance;
  }

  /**
   * Resolve a identidade TMDB de um anime a partir de identificadores AniList, ID local ou título.
   * Método síncrono ultra-rápido para uso em inicialização de estado e renders.
   */
  public resolveAnimeTmdbIdentity(item: Partial<ContentItem>): AnimeSeasonMapEntry | null {
    if (!item) return null;

    // Preserva exceção explícita do especial Dr. Stone: Ryuusui (Season 0)
    if (item.aniListId === 142876 || item.id === 'anilist-142876') {
      return VERIFIED_ANIME_MAPS[142876];
    }

    // Rejeita filmes, OVAs, ONAs e especiais para nunca misturá-los às temporadas da série TV
    if (isNonSeriesAnimeEntry(item)) {
      return null;
    }

    // 0. Resolução canônica unificada (suporta TMDB, IMDb, AniList, MAL, Kitsu e títulos em PT-BR/EN/JA)
    const canonicalEntry = resolveCanonicalAnimeEntry(item);
    if (canonicalEntry) {
      return {
        canonicalSeriesId: canonicalEntry.canonicalSeriesId,
        tmdbId: canonicalEntry.tmdbId,
        imdbId: canonicalEntry.imdbId,
        defaultSeason: canonicalEntry.defaultSeason,
        canonicalTitle: canonicalEntry.canonicalTitle,
        seasonsCount: canonicalEntry.seasonsCount,
        aniListId: canonicalEntry.aniListId,
        malId: canonicalEntry.malId,
        kitsuId: canonicalEntry.kitsuId
      };
    }

    // 1. Resolução direta por AniList ID numérico
    if (item.id === 'anime-one-piece') {
      return VERIFIED_ANIME_MAPS[21];
    }

    if (item.aniListId && VERIFIED_ANIME_MAPS[item.aniListId]) {
      return VERIFIED_ANIME_MAPS[item.aniListId];
    }

    // 2. Resolução por ID do item no formato "anilist-XXXXX"
    if (item.id && item.id.startsWith('anilist-')) {
      const match = item.id.match(/^anilist-(\d+)/i);
      if (match) {
        const aniId = parseInt(match[1], 10);
        if (VERIFIED_ANIME_MAPS[aniId]) {
          return VERIFIED_ANIME_MAPS[aniId];
        }
      }
    }

    // 3. Resolução por canonicalId contendo anilist:XXXXX
    if (item.canonicalId && item.canonicalId.includes('anilist:')) {
      const match = item.canonicalId.match(/anilist:(\d+)/i);
      if (match) {
        const aniId = parseInt(match[1], 10);
        if (VERIFIED_ANIME_MAPS[aniId]) {
          return VERIFIED_ANIME_MAPS[aniId];
        }
      }
    }

    // 4. Verificação no cache de descobertas dinâmicas
    const cacheKey = this.getCacheKey(item);
    if (cacheKey && this.memoryCache.has(cacheKey)) {
      return this.memoryCache.get(cacheKey)!;
    }

    // 5. Mapeamento por título estrito de franquias conhecidas
    const title = (item.title || item.originalTitle || '').trim().toLowerCase();

    // Dr. Stone
    if (/^dr\.?\s*stone\b/i.test(title)) {
      if (/stone\s*wars/i.test(title)) {
        return VERIFIED_ANIME_MAPS[113936]; // T2
      }
      if (/new\s*world/i.test(title)) {
        return VERIFIED_ANIME_MAPS[131518]; // T3
      }
      if (/science\s*future/i.test(title)) {
        return VERIFIED_ANIME_MAPS[172019]; // T4
      }
      if (/ryu+sui/i.test(title)) {
        return VERIFIED_ANIME_MAPS[142876]; // Especial
      }
      return VERIFIED_ANIME_MAPS[105333]; // T1
    }

    // Solo Leveling
    if (/solo\s*leveling/i.test(title)) {
      return VERIFIED_ANIME_MAPS[151807];
    }

    // Dandadan
    if (/dan\s*da\s*dan|dandadan/i.test(title)) {
      return VERIFIED_ANIME_MAPS[171018];
    }

    // Bleach TYBW
    if (/bleach.*thousand|bleach.*sennen/i.test(title)) {
      return VERIFIED_ANIME_MAPS[116674];
    }

    // Frieren
    if (/frieren/i.test(title)) {
      return VERIFIED_ANIME_MAPS[154587];
    }

    // Chainsaw Man
    if (/chainsaw\s*man/i.test(title)) {
      return VERIFIED_ANIME_MAPS[127230];
    }

    // Jujutsu Kaisen
    if (/jujutsu\s*kaisen/i.test(title)) {
      if (/season\s*2|2nd\s*season|segunda\s*temporada/i.test(title)) {
        return VERIFIED_ANIME_MAPS[145064];
      }
      return VERIFIED_ANIME_MAPS[113415];
    }

    // One Piece
    if (/^one\s*piece\b/i.test(title)) {
      return VERIFIED_ANIME_MAPS[21];
    }

    return null;
  }

  /**
   * Descobre dinamicamente a produção TMDB correspondente para animes não mapeados estaticamente.
   * Aplica validação estrita de tipo, idioma e similaridade para impedir associações incorretas.
   */
  public async discoverAnimeTmdbIdentity(item: ContentItem): Promise<AnimeSeasonMapEntry | null> {
    if (isNonSeriesAnimeEntry(item)) return null;

    const existing = this.resolveAnimeTmdbIdentity(item);
    if (existing) return existing;

    const cacheKey = this.getCacheKey(item);
    if (cacheKey && this.memoryCache.has(cacheKey)) {
      return this.memoryCache.get(cacheKey)!;
    }

    const rawTitle = item.title || item.originalTitle;
    if (!rawTitle || rawTitle.trim().length < 2) return null;

    try {
      const explicitSeason =
        extractExplicitSeasonFromTitle(item.title) ??
        extractExplicitSeasonFromTitle(item.originalTitle);
      const strippedPrimary = stripSeasonSuffixFromTitle(rawTitle);
      const cleanTitle = (strippedPrimary.length >= 2 ? strippedPrimary : rawTitle).replace(/\s*\([^)]*\)/g, '').trim();

      const queries = [cleanTitle];
      if (item.originalTitle) {
        const strippedOrig = stripSeasonSuffixFromTitle(item.originalTitle);
        if (strippedOrig.length >= 2 && strippedOrig.toLowerCase() !== cleanTitle.toLowerCase()) {
          queries.push(strippedOrig);
        }
      }

      for (const query of queries) {
        const candidates = await tmdbService.searchMulti(query);
        for (const cand of candidates) {
          if (!cand.tmdbId || isNonSeriesAnimeEntry(cand)) continue;
          const isSeriesCand = cand.type === ContentType.SERIES || cand.type === ContentType.ANIME || cand.mediaFormat === 'series';
          if (!isSeriesCand) continue;

          const strictMatch = matchSplitAnimeSeasonEntry(
            {
              tmdbId: String(cand.tmdbId),
              imdbId: cand.imdbId,
              title: cand.title,
              originalTitle: cand.originalTitle,
              alternateTitles: cand.alternateTitles,
              year: cand.year,
              type: cand.type,
              mediaFormat: cand.mediaFormat
            },
            {
              aniListId: item.aniListId,
              malId: item.malId,
              kitsuId: item.kitsuId,
              tmdbId: item.tmdbId ? String(item.tmdbId) : undefined,
              imdbId: item.imdbId,
              title: item.title,
              originalTitle: item.originalTitle,
              synonyms: item.alternateTitles || item.knownAliases,
              mediaFormat: item.mediaFormat,
              year: item.year
            }
          );

          if (strictMatch.isMatch) {
            const seasonNumber = explicitSeason || strictMatch.seasonNumber || 1;
            const entry: AnimeSeasonMapEntry = {
              canonicalSeriesId: `anime:tmdb:${cand.tmdbId}`,
              tmdbId: String(cand.tmdbId),
              imdbId: cand.imdbId,
              defaultSeason: seasonNumber,
              canonicalTitle: cand.title,
              seasonsCount: Math.max(cand.seasonsCount || 1, seasonNumber),
              aniListId: item.aniListId,
              malId: item.malId,
              kitsuId: item.kitsuId
            };

            if (cacheKey) {
              this.memoryCache.set(cacheKey, entry);
            }
            return entry;
          }
        }
      }
    } catch (err) {
      console.warn('[AnimeSeasonMappingService] Falha na descoberta dinâmica TMDB:', err);
    }

    return null;
  }

  private getCacheKey(item: Partial<ContentItem>): string | null {
    if (item.aniListId) return `ani_${item.aniListId}`;
    if (item.id) return `id_${item.id}`;
    if (item.title) return `title_${item.title.toLowerCase().trim()}`;
    return null;
  }
}

export const animeSeasonMappingService = AnimeSeasonMappingService.getInstance();
