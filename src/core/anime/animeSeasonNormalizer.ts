/**
 * ZapiTV — AnimeSeasonNormalizer (Leaf Module — zero circular dependencies)
 *
 * Normalização sistêmica de temporadas e episódios de animes entre múltiplos provedores:
 * - TMDB (que frequentemente achata várias temporadas em uma única Season 1 contínua,
 *   enquanto mantém a divisão real em `episode_groups` do tipo 6 "Seasons" / TV).
 * - Cinemeta / IMDb (divisão por temporada oficial com títulos em inglês e datas ISO).
 * - AniList / MyAnimeList / Kitsu (que frequentemente registram cada temporada ou cour
 *   como uma obra separada ligada por relações SEQUEL/PREQUEL).
 *
 * Regras invioláveis:
 * 1. Preserva o número relativo (`season`, `number`) e o número absoluto (`absoluteNumber`)
 *    sem nunca usar o número absoluto para misturar temporadas (ex: abs 25 = S02E01).
 * 2. Nunca mistura especiais (S00 / ONA / OVA), filmes ou animes distintos nas temporadas.
 * 3. Nunca trata episódios futuros ou placeholders sem estreia confirmada como publicados.
 */

import { ContentItem, ContentType } from '../../../types';

export interface CanonicalSeasonSpec {
  seasonNumber: number;
  name?: string;
  episodeCount: number;
  startAbsolute: number;
  endAbsolute?: number;
  airDate?: string;
  aniListIds?: number[];
  malIds?: number[];
  kitsuIds?: number[];
  /** Datas de partes futuras já anunciadas (ex: Cour 2 em Abril de 2027) — nunca publicadas antes da estreia */
  futureCourAirDate?: string;
}

export interface CanonicalAnimeFranchise {
  canonicalSeriesId: string;
  tmdbId: string;
  imdbId: string;
  tvdbId?: number;
  tmdbEpisodeGroupId?: string;
  canonicalTitle: string;
  originalTitle?: string;
  premiereYear: number;
  aliases: string[];
  /** Termos/IDs de filmes, OVAs ou ONAs derivados da franquia que NUNCA devem ser unidos à série principal */
  excludedAniListIds?: number[];
  excludedKitsuIds?: number[];
  excludedTitlePatterns?: RegExp[];
  seasons: CanonicalSeasonSpec[];
}

export interface NormalizedSeasonMetadata {
  season_number: number;
  name: string;
  episode_count: number;
  air_date?: string;
}

export interface NormalizedEpisodeMetadata {
  id: string;
  season: number;
  number: number;
  absoluteNumber?: number;
  title: string;
  description: string;
  image: string;
  stillPath?: string;
  airDate?: string;
  releaseDate?: string;
}

export interface NormalizedShowSeasonsResult {
  tmdbId: string;
  imdbId?: string;
  source: 'tmdb-episode-group' | 'cinemeta' | 'canonical-slice';
  episodeGroupId?: string;
  seasons: NormalizedSeasonMetadata[];
  episodesBySeason: Record<number, NormalizedEpisodeMetadata[]>;
  hasOngoingOrFutureEpisodes: boolean;
  fetchedAt: number;
}

export interface AnimeSeasonIdentityEntry {
  canonicalSeriesId: string;
  tmdbId: string;
  imdbId?: string;
  defaultSeason: number;
  canonicalTitle: string;
  seasonsCount: number;
  aniListId?: number;
  malId?: number;
  kitsuId?: number;
  aliases?: string[];
  premiereYear?: number;
}

export interface ResolvedEpisodeCoordinates {
  canonicalSeriesId?: string;
  canonicalEpisodeKey?: string;
  season: number;
  episode: number;
  absoluteNumber?: number;
  tmdbId?: string;
  imdbId?: string;
  kitsuId?: number;
  aniListId?: number;
  malId?: number;
}

export interface DynamicSeasonRange {
  seasonNumber: number;
  episodeCount: number;
  airedCount?: number;
  startAbsolute?: number;
  endAbsolute?: number;
  airDate?: string;
  kitsuId?: number;
  aniListId?: number;
  malId?: number;
}

const TMDB_IMAGE_BASE = 'https://image.tmdb.org/t/p/w500';

/**
 * Exceção canônica documentada: Diários de uma Apotecária (The Apothecary Diaries / Kusuriya no Hitorigoto)
 * Justificativa:
 * - No TMDB (ID 220542), a política de numeração contínua mantém todas as temporadas sob `Season 1`
 *   (episódios 1..60+), enquanto a estrutura oficial de temporadas reside no Episode Group type 6
 *   (`6782169d78cfcd77ed4e89be`, "Seasons") e no IMDb/Cinemeta (`tt26743760`).
 * - No AniList/MAL/Kitsu, cada temporada/cour é cadastrada como entrada independente:
 *   - Temporada 1 (2023–2024, 24 eps, abs 1–24): AniList 161645 / MAL 54492 / Kitsu 47083
 *   - Temporada 2 (2025, 24 eps, abs 25–48): AniList 176301 / MAL 58514 / Kitsu 48649
 *   - Temporada 3 (iniciada em 02/10/2026, Cour 1 12 eps, abs 49+; Cour 2 previsto abril/2027):
 *     AniList 195516 / MAL 61987 / Kitsu 50021 (Cour 2 futuro: AniList 200927 / MAL 62841 / Kitsu 50896)
 * - Derivados explicitamente isolados (NUNCA mesclados às temporadas da série TV):
 *   - Filme `Kusuriya no Hitorigoto: Bouhi no Hihou` (AniList 200929 / MAL 62844 / Kitsu 50842)
 *   - Curtas ONA `Maomao no Hitorigoto` / `Maomao's Diaries` (AniList 170508 / MAL 56975 / Kitsu 48183 / TMDB S00)
 */
export const APOTHECARY_DIARIES_CANONICAL: CanonicalAnimeFranchise = {
  canonicalSeriesId: 'anime-the-apothecary-diaries',
  tmdbId: '220542',
  imdbId: 'tt26743760',
  tvdbId: 431162,
  tmdbEpisodeGroupId: '6782169d78cfcd77ed4e89be',
  canonicalTitle: 'Diários de uma Apotecária',
  originalTitle: '薬屋のひとりごと',
  premiereYear: 2023,
  aliases: [
    'Diários de uma Apotecária',
    'Diarios de uma Apotecaria',
    'The Apothecary Diaries',
    'Kusuriya no Hitorigoto',
    '薬屋のひとりごと',
    'Drugstore Soliloquy',
    'Los diarios de la boticaria',
    'Les Carnets de l\'Apothicaire'
  ],
  excludedAniListIds: [200929, 170508],
  excludedKitsuIds: [50842, 48183],
  excludedTitlePatterns: [
    /bouhi\s+no\s+hihou/i,
    /late\s+lady'?s\s+treasure/i,
    /亡妃の秘宝/i,
    /maomao\s+no\s+hitorigoto/i,
    /maomao'?s\s+diaries/i,
    /\b(?:ova|ona|specials?|especiais|the\s+movie|o\s+filme)\b/i
  ],
  seasons: [
    {
      seasonNumber: 1,
      name: 'Temporada 1',
      episodeCount: 24,
      startAbsolute: 1,
      endAbsolute: 24,
      airDate: '2023-10-22',
      aniListIds: [161645],
      malIds: [54492],
      kitsuIds: [47083]
    },
    {
      seasonNumber: 2,
      name: 'Temporada 2',
      episodeCount: 24,
      startAbsolute: 25,
      endAbsolute: 48,
      airDate: '2025-01-10',
      aniListIds: [176301],
      malIds: [58514],
      kitsuIds: [48649]
    },
    {
      seasonNumber: 3,
      name: 'Temporada 3',
      episodeCount: 12,
      startAbsolute: 49,
      airDate: '2026-10-02',
      aniListIds: [195516, 200927],
      malIds: [61987, 62841],
      kitsuIds: [50021, 50896],
      futureCourAirDate: '2027-04-01'
    }
  ]
};

/**
 * Registro canônico verificado de franquias de anime com mapeamento conhecido
 * (inclui franquias achatadas no TMDB e franquias divididas em múltiplas entradas no AniList).
 */
export const VERIFIED_ANIME_FRANCHISES: CanonicalAnimeFranchise[] = [
  APOTHECARY_DIARIES_CANONICAL,
  {
    canonicalSeriesId: 'anime-solo-leveling',
    tmdbId: '127532',
    imdbId: 'tt21209876',
    tmdbEpisodeGroupId: '67786ddbc11ee61dd874bc97',
    canonicalTitle: 'Solo Leveling',
    originalTitle: '俺だけレベルアップな件',
    premiereYear: 2024,
    aliases: ['Solo Leveling', 'Ore dake Level Up na Ken', '俺だけレベルアップな件'],
    excludedTitlePatterns: [/reawakening/i, /\bmovie\b|\bfilme\b/i],
    seasons: [
      { seasonNumber: 1, name: 'Temporada 1', episodeCount: 12, startAbsolute: 1, endAbsolute: 12, airDate: '2024-01-07', aniListIds: [151807] },
      { seasonNumber: 2, name: 'Temporada 2', episodeCount: 13, startAbsolute: 13, endAbsolute: 25, airDate: '2025-01-05', aniListIds: [176496] }
    ]
  },
  {
    canonicalSeriesId: 'anime-frieren',
    tmdbId: '209867',
    imdbId: 'tt22248376',
    tmdbEpisodeGroupId: '679231eba8ce3489ceb57efc',
    canonicalTitle: "Frieren: Beyond Journey's End",
    originalTitle: '葬送のフリーレン',
    premiereYear: 2023,
    aliases: ["Frieren: Beyond Journey's End", 'Sousou no Frieren', 'Frieren e a Jornada para o Além', '葬送のフリーレン'],
    seasons: [
      { seasonNumber: 1, name: 'Temporada 1', episodeCount: 28, startAbsolute: 1, endAbsolute: 28, airDate: '2023-09-29', aniListIds: [154587] },
      { seasonNumber: 2, name: 'Temporada 2', episodeCount: 10, startAbsolute: 29, endAbsolute: 38, airDate: '2026-01-16', aniListIds: [182255] }
    ]
  },
  {
    canonicalSeriesId: 'anime-dandadan',
    tmdbId: '240411',
    imdbId: 'tt30217403',
    tmdbEpisodeGroupId: '6867281200716e516c5e35b0',
    canonicalTitle: 'Dandadan',
    originalTitle: 'ダンダダン',
    premiereYear: 2024,
    aliases: ['Dandadan', 'Dan Da Dan', 'ダンダダン'],
    seasons: [
      { seasonNumber: 1, name: 'Temporada 1', episodeCount: 12, startAbsolute: 1, endAbsolute: 12, airDate: '2024-10-04', aniListIds: [171018] },
      { seasonNumber: 2, name: 'Temporada 2', episodeCount: 12, startAbsolute: 13, endAbsolute: 24, airDate: '2025-07-04', aniListIds: [185660] }
    ]
  }
];

/** Cache dinâmico em memória para estruturas de temporadas descobertas via TMDB Episode Groups / Cinemeta */
const dynamicSeasonStructures = new Map<string, DynamicSeasonRange[]>();
const dynamicImdbToTmdb = new Map<string, string>();
const dynamicFlattenedTmdbShows = new Set<string>();

/**
 * Normaliza texto preservando letras Unicode (inclusive kanji/kana japoneses) para comparações seguras.
 */
export function normalizeUnicodeTitle(value?: string | null): string {
  if (!value) return '';
  return value
    .normalize('NFKC')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\([^\)]*\)/g, ' ')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Detecta se um item representa filme, OVA, ONA ou especial que NÃO deve ser mesclado como temporada de série TV.
 */
export function isNonSeriesAnimeEntry(input: {
  id?: string;
  tmdbId?: string | number;
  imdbId?: string;
  type?: ContentType | string;
  mediaFormat?: string;
  format?: string | null;
  title?: string;
  originalTitle?: string;
  aniListId?: number;
  kitsuId?: number;
}): boolean {
  if (!input) return false;
  if (input.mediaFormat === 'movie') return true;
  if (input.type === ContentType.MOVIE) return true;
  const fmt = String(input.format || '').toUpperCase().trim();
  if (fmt === 'MOVIE' || fmt === 'OVA' || fmt === 'ONA' || fmt === 'SPECIAL' || fmt === 'MUSIC') {
    return true;
  }

  let aniId = input.aniListId;
  if (!aniId && typeof input.id === 'string') {
    const m = input.id.match(/^anilist-(\d+)$/i);
    if (m) aniId = parseInt(m[1], 10);
  }
  let kitsuId = input.kitsuId;
  if (!kitsuId && typeof input.id === 'string') {
    const m = input.id.match(/^kitsu[-:](\d+)/i);
    if (m) kitsuId = parseInt(m[1], 10);
  }

  for (const franchise of VERIFIED_ANIME_FRANCHISES) {
    if (aniId && franchise.excludedAniListIds?.includes(aniId)) {
      return true;
    }
    if (kitsuId && franchise.excludedKitsuIds?.includes(kitsuId)) {
      return true;
    }
  }

  const combined = `${input.title || ''} ${input.originalTitle || ''}`.trim();
  if (combined) {
    if (/\b(?:the\s+movie|o\s+filme|gekijouban|ova|ona|recap|summary|mini\s+anime|picture\s+drama)\b/i.test(combined)) {
      return true;
    }
    if (/maomao\s+no\s+hitorigoto|maomao'?s\s+diaries|bouhi\s+no\s+hihou|late\s+lady'?s\s+treasure|亡妃の秘宝/i.test(combined)) {
      return true;
    }
  }
  return false;
}

/**
 * Extrai número de temporada explícito de títulos de provedores que separam temporadas em obras independentes
 * (ex: "2nd Season", "Season 3", "3ª Temporada", "第2期", "第3期").
 */
export function extractExplicitSeasonFromTitle(title?: string | null): number | null {
  if (!title) return null;
  const t = title.trim();

  // "2nd Season", "3rd Season", "4th Season", "1st Season"
  const ordinalSeason = t.match(/\b(\d{1,2})(?:st|nd|rd|th)\s+season\b/i);
  if (ordinalSeason) return parseInt(ordinalSeason[1], 10);

  // "Season 2", "Season 3", "Temporada 2", "S2", "S02"
  const namedSeason = t.match(/\b(?:season|temporada|saison)\s*0*(\d{1,2})\b/i);
  if (namedSeason) return parseInt(namedSeason[1], 10);

  // "2ª Temporada", "3ª Temporada"
  const ptOrdinal = t.match(/\b(\d{1,2})[ªa°º]\s*temporada\b/i);
  if (ptOrdinal) return parseInt(ptOrdinal[1], 10);

  // Japonês: "第2期", "第3期", "第2シーズン"
  const jpSeason = t.match(/第\s*(\d{1,2})\s*(?:期|シーズン)/);
  if (jpSeason) return parseInt(jpSeason[1], 10);

  // Numeral romano no final do título para sequências oficiais (II, III, IV) quando não for "Part II"
  const trailingRoman = t.match(/(?<!\bpart\s)(?<!\bcour\s)\b(II|III|IV|V)\s*$/);
  if (trailingRoman) {
    const map: Record<string, number> = { II: 2, III: 3, IV: 4, V: 5 };
    return map[trailingRoman[1]] || null;
  }

  return null;
}

/**
 * Remove sufixos de temporada/cour/parte para localizar a série-mãe canônica no TMDB.
 */
export function stripSeasonSuffixFromTitle(title?: string | null): string {
  if (!title) return '';
  return title
    .replace(/\s*[:\-–—]?\s*\b\d{1,2}(?:st|nd|rd|th)\s+season\b(?:\s*(?:part|cour)\s*\d+)?/gi, '')
    .replace(/\s*[:\-–—]?\s*\b(?:season|temporada|saison)\s*\d{1,2}\b(?:\s*(?:part|cour)\s*\d+)?/gi, '')
    .replace(/\s*[:\-–—]?\s*\b\d{1,2}[ªa°º]\s*temporada\b(?:\s*(?:parte|cour)\s*\d+)?/gi, '')
    .replace(/\s*[:\-–—]?\s*\b(?:part|parte|cour)\s*\d+\b/gi, '')
    .replace(/\s*第\s*\d{1,2}\s*(?:期|シーズン)(?:\s*第\s*\d{1,2}\s*クール)?/g, '')
    .replace(/\s*\([^)]*\)\s*$/g, '')
    .replace(/\s*[:\-–—]\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Detecta se um título de episódio é apenas um placeholder genérico com número absoluto
 * (ex: "Episódio 55", "Episode 49") divergindo do número relativo dentro da temporada (ex: 7 ou 1).
 */
export function isGenericEpisodeTitle(title?: string | null): boolean {
  if (!title || !title.trim()) return true;
  return /^(?:epis[oó]dio|episode|ep\.?)\s*#?\s*\d+\s*$/i.test(title.trim());
}

/**
 * Detecta se um nome de grupo de episódios no TMDB representa especiais/extras e não uma temporada regular.
 */
export function isSpecialEpisodeGroupName(name?: string | null, order?: number): boolean {
  if (order === 0) return true;
  const n = (name || '').trim().toLowerCase();
  if (!n) return false;
  return /\b(?:specials?|especiais|especial|extras?|ovas?|onas?|movies?|filmes?|recaps?|shorts?|mini|prologue|pilots?)\b/i.test(n);
}

const indexedFranchises = VERIFIED_ANIME_FRANCHISES.map(franchise => ({
  franchise,
  aliases: new Set([franchise.canonicalTitle, franchise.originalTitle, ...franchise.aliases]
    .map(normalizeUnicodeTitle).filter(alias => alias.length >= 3))
}));

/**
 * Resolve uma franquia verificada a partir de qualquer combinação de identificadores ou títulos estritos.
 * Rejeita explicitamente filmes, OVAs, ONAs e especiais da franquia.
 */
export function findVerifiedAnimeFranchise(input: {
  id?: string;
  canonicalId?: string;
  tmdbId?: string | number;
  imdbId?: string;
  aniListId?: number;
  malId?: number;
  kitsuId?: number;
  title?: string;
  originalTitle?: string;
  alternateTitles?: string[];
  knownAliases?: string[];
  type?: ContentType | string;
  mediaFormat?: string;
  format?: string | null;
}): { franchise: CanonicalAnimeFranchise; matchedSeason?: number } | null {
  if (!input) return null;
  if (isNonSeriesAnimeEntry(input)) return null;

  const cleanTmdb = input.tmdbId
    ? String(input.tmdbId).trim().replace(/^tmdb-?/i, '')
    : (typeof input.id === 'string' && /^tmdb-(\d+)$/i.test(input.id.trim()) ? input.id.trim().slice(5) : '');
  const cleanImdb = (input.imdbId || (typeof input.id === 'string' && /^tt\d+$/i.test(input.id.trim()) ? input.id.trim() : '')).trim().toLowerCase();

  let aniId = input.aniListId;
  if (!aniId && typeof input.id === 'string') {
    const m = input.id.match(/^anilist-(\d+)$/i);
    if (m) aniId = parseInt(m[1], 10);
  }
  if (!aniId && typeof input.canonicalId === 'string') {
    const m = input.canonicalId.match(/anilist:(\d+)/i);
    if (m) aniId = parseInt(m[1], 10);
  }

  let kitsuId = input.kitsuId;
  if (!kitsuId && typeof input.id === 'string') {
    const m = input.id.match(/^kitsu[-:](\d+)/i);
    if (m) kitsuId = parseInt(m[1], 10);
  }

  let candidates: Array<{ title: string; exact: string; stripped: string }> | undefined;
  for (const { franchise, aliases } of indexedFranchises) {
    // 1. Checagem de exclusão explícita de derivados da franquia
    if (aniId && franchise.excludedAniListIds?.includes(aniId)) return null;
    if (kitsuId && franchise.excludedKitsuIds?.includes(kitsuId)) return null;
    const rawTitlesJoined = `${input.title || ''} ${input.originalTitle || ''}`;
    if (franchise.excludedTitlePatterns?.some(pat => pat.test(rawTitlesJoined))) {
      return null;
    }

    // 2. Correspondência exata por AniList / MAL / Kitsu ID (identifica inclusive a temporada!)
    if (aniId) {
      const s = franchise.seasons.find(sn => sn.aniListIds?.includes(aniId!));
      if (s) return { franchise, matchedSeason: s.seasonNumber };
    }
    if (input.malId) {
      const s = franchise.seasons.find(sn => sn.malIds?.includes(input.malId!));
      if (s) return { franchise, matchedSeason: s.seasonNumber };
    }
    if (kitsuId) {
      const s = franchise.seasons.find(sn => sn.kitsuIds?.includes(kitsuId!));
      if (s) return { franchise, matchedSeason: s.seasonNumber };
    }

    // 3. Correspondência exata por TMDB / IMDb / canonicalSeriesId
    if (cleanTmdb && cleanTmdb === franchise.tmdbId) {
      const inferred = extractExplicitSeasonFromTitle(input.title) ?? extractExplicitSeasonFromTitle(input.originalTitle);
      return { franchise, matchedSeason: inferred ?? undefined };
    }
    if (cleanImdb && cleanImdb === franchise.imdbId.toLowerCase()) {
      const inferred = extractExplicitSeasonFromTitle(input.title) ?? extractExplicitSeasonFromTitle(input.originalTitle);
      return { franchise, matchedSeason: inferred ?? undefined };
    }
    if (input.id === franchise.canonicalSeriesId || input.canonicalId === franchise.canonicalSeriesId) {
      return { franchise };
    }

    // 4. Correspondência estrita por título/título original/aliases normalizados (com strip de sufixo de temporada)
    candidates ??= [
      input.title,
      input.originalTitle,
      ...(input.alternateTitles || []),
      ...(input.knownAliases || [])
    ].filter((v): v is string => Boolean(v && v.trim())).map(title => ({
      title, exact: normalizeUnicodeTitle(title), stripped: normalizeUnicodeTitle(stripSeasonSuffixFromTitle(title))
    }));

    for (const candidate of candidates) {
      if (aliases.has(candidate.exact) || aliases.has(candidate.stripped)) {
        const inferred = extractExplicitSeasonFromTitle(candidate.title)
          ?? extractExplicitSeasonFromTitle(input.title)
          ?? extractExplicitSeasonFromTitle(input.originalTitle);
        return { franchise, matchedSeason: inferred ?? undefined };
      }
    }
  }

  return null;
}

/**
 * Converte uma correspondência verificada para o formato AnimeSeasonIdentityEntry usado pelos serviços.
 */
export function resolveCanonicalAnimeEntry(input: Parameters<typeof findVerifiedAnimeFranchise>[0]): AnimeSeasonIdentityEntry | null {
  const found = findVerifiedAnimeFranchise(input);
  if (!found) return null;
  const { franchise, matchedSeason } = found;
  const seasonSpec = franchise.seasons.find(s => s.seasonNumber === (matchedSeason || 1)) || franchise.seasons[0];

  // Conta temporadas já lançadas ou em exibição (não conta temporadas inteiramente futuras)
  const todayStr = new Date().toISOString().slice(0, 10);
  const launchedSeasons = franchise.seasons.filter(s => !s.airDate || s.airDate <= todayStr);
  const effectiveSeasonsCount = Math.max(1, launchedSeasons.length);

  return {
    canonicalSeriesId: franchise.canonicalSeriesId,
    tmdbId: franchise.tmdbId,
    imdbId: franchise.imdbId,
    defaultSeason: matchedSeason || 1,
    canonicalTitle: franchise.canonicalTitle,
    seasonsCount: effectiveSeasonsCount,
    aniListId: seasonSpec?.aniListIds?.[0],
    malId: seasonSpec?.malIds?.[0],
    kitsuId: seasonSpec?.kitsuIds?.[0],
    aliases: [...franchise.aliases],
    premiereYear: franchise.premiereYear
  };
}

/**
 * Indica se o TMDB ID corresponde a uma obra sabidamente achatada em Season 1 no TMDB
 * (ou já teve achatamento confirmado via Episode Groups / fatiamento canônico).
 */
export function isKnownFlattenedTmdbShow(tmdbId: string | number): boolean {
  const clean = String(tmdbId || '').trim().replace(/^tmdb-?/i, '');
  if (!clean) return false;
  if (dynamicFlattenedTmdbShows.has(clean)) return true;
  return VERIFIED_ANIME_FRANCHISES.some(f => f.tmdbId === clean && Boolean(f.tmdbEpisodeGroupId));
}

export function getPreferredEpisodeGroupId(tmdbId: string | number): string | undefined {
  const clean = String(tmdbId || '').trim().replace(/^tmdb-?/i, '');
  return VERIFIED_ANIME_FRANCHISES.find(f => f.tmdbId === clean)?.tmdbEpisodeGroupId;
}

/**
 * Registra em cache dinâmico a estrutura de temporadas obtida via TMDB Episode Group / Cinemeta
 * para uso em conversão absoluto↔relativo, continuidade e validação de streams.
 */
export function recordDynamicSeasonStructure(
  tmdbId: string | number,
  ranges: DynamicSeasonRange[],
  imdbId?: string,
  options?: { isFlattened?: boolean }
): void {
  const clean = String(tmdbId || '').trim().replace(/^tmdb-?/i, '');
  if (!clean || !Array.isArray(ranges) || ranges.length === 0) return;

  const verifiedFranchise = VERIFIED_ANIME_FRANCHISES.find(f => f.tmdbId === clean);
  const existing = dynamicSeasonStructures.get(clean) || [];
  const mergedMap = new Map<number, DynamicSeasonRange>();

  for (const r of existing) {
    mergedMap.set(r.seasonNumber, r);
  }

  for (const incoming of ranges) {
    const prev = mergedMap.get(incoming.seasonNumber);
    const verifiedSeason = verifiedFranchise?.seasons.find(s => s.seasonNumber === incoming.seasonNumber);
    const startAbsolute = verifiedSeason?.startAbsolute ?? incoming.startAbsolute ?? prev?.startAbsolute;
    const endAbsolute = (typeof startAbsolute === 'number' && incoming.episodeCount > 0)
      ? Math.max(incoming.endAbsolute ?? 0, startAbsolute + incoming.episodeCount - 1)
      : (incoming.endAbsolute ?? prev?.endAbsolute);

    mergedMap.set(incoming.seasonNumber, {
      ...prev,
      ...incoming,
      startAbsolute,
      endAbsolute,
      kitsuId: incoming.kitsuId ?? prev?.kitsuId ?? verifiedSeason?.kitsuIds?.[0],
      aniListId: incoming.aniListId ?? prev?.aniListId ?? verifiedSeason?.aniListIds?.[0],
      malId: incoming.malId ?? prev?.malId ?? verifiedSeason?.malIds?.[0]
    });
  }

  const sorted = Array.from(mergedMap.values()).sort((a, b) => a.seasonNumber - b.seasonNumber);
  dynamicSeasonStructures.set(clean, sorted);
  if (options?.isFlattened) {
    dynamicFlattenedTmdbShows.add(clean);
  }
  if (imdbId && /^tt\d+$/i.test(imdbId.trim())) {
    dynamicImdbToTmdb.set(imdbId.trim().toLowerCase(), clean);
  }
}

export function clearDynamicSeasonStructures(): void {
  dynamicSeasonStructures.clear();
  dynamicImdbToTmdb.clear();
  dynamicFlattenedTmdbShows.clear();
}

/**
 * Seleciona sistemicamente o melhor Episode Group do TMDB para dividir uma série achatada em Season 1.
 * Prioriza:
 * 1. Episode Group explicitamente verificado para a franquia (quando presente na lista).
 * 2. Episode Group `type === 6` ("TV" / "Seasons") cujo nome indique temporadas (`seasons`, `temporadas`, `tv`).
 * 3. Qualquer Episode Group `type === 6` com `group_count >= 2`.
 * Nunca seleciona grupos de "Cours" (type 7), "Story Arcs" (type 5) ou "Absolute" (type 2).
 */
export function selectCanonicalSeasonEpisodeGroup(
  rawGroups: Array<{ id: string; name?: string; type?: number; group_count?: number; episode_count?: number }> | undefined,
  tmdbId?: string | number
): { id: string; name: string; type: number } | null {
  if (!Array.isArray(rawGroups) || rawGroups.length === 0) return null;

  const preferredId = tmdbId ? getPreferredEpisodeGroupId(tmdbId) : undefined;
  if (preferredId) {
    const exact = rawGroups.find(g => g.id === preferredId);
    if (exact) {
      return { id: exact.id, name: exact.name || 'Seasons', type: exact.type ?? 6 };
    }
  }

  const type6 = rawGroups.filter(g => g.type === 6 && (g.group_count || 0) >= 2 && (g.episode_count || 0) > 0);
  if (type6.length === 0) return null;

  const isSubdivisionGroup = (name?: string) => /\b(?:cours?|parts?|partes?|arcs?|arcos?|split|blu-?ray|dvd|broadcast)\b/i.test(name || '');
  const namedSeasons =
    type6.find(g => /\b(?:seasons?|temporadas?)\b/i.test(g.name || '') && !isSubdivisionGroup(g.name)) ||
    type6.find(g => /\btv\b/i.test(g.name || '') && !isSubdivisionGroup(g.name)) ||
    type6.find(g => !isSubdivisionGroup(g.name)) ||
    type6.find(g => /\b(?:seasons?|temporadas?|tv)\b/i.test(g.name || ''));
  const chosen = namedSeasons || type6[0];
  return { id: chosen.id, name: chosen.name || 'Seasons', type: 6 };
}

/**
 * Detecta se a resposta padrão do TMDB para um anime/série de animação está achatada em Season 1
 * (ex: apenas 1 temporada regular com > 12 episódios ou múltiplas temporadas em `episode_groups`).
 */
export function shouldUseTmdbEpisodeGroupSplitting(
  tmdbData: {
    id?: number | string;
    original_language?: string;
    genres?: Array<{ id: number; name?: string }>;
    seasons?: Array<{ season_number: number; episode_count?: number; air_date?: string }>;
    episode_groups?: { results?: Array<{ id: string; name?: string; type?: number; group_count?: number; episode_count?: number }> };
  }
): boolean {
  if (!tmdbData) return false;
  const regularSeasons = (tmdbData.seasons || []).filter(s => s.season_number > 0 && (s.episode_count ?? 1) > 0);
  // Só substitui a estrutura padrão do TMDB quando ele achatou todas as temporadas em 1 única temporada regular
  if (regularSeasons.length !== 1) return false;

  const chosenGroup = selectCanonicalSeasonEpisodeGroup(tmdbData.episode_groups?.results, tmdbData.id);
  if (!chosenGroup) return false;

  // Para obras verificadas ou animações/animes japoneses, usa o agrupamento oficial de temporadas
  if (tmdbData.id && isKnownFlattenedTmdbShow(tmdbData.id)) return true;
  const isJaAnimation = tmdbData.original_language === 'ja' && Boolean(tmdbData.genres?.some(g => g.id === 16));
  const hasManyFlatEpisodes = (regularSeasons[0].episode_count || 0) >= 18;
  return isJaAnimation && hasManyFlatEpisodes;
}

/**
 * Normaliza a resposta de `/tv/episode_group/{id}` do TMDB em temporadas canônicas separadas,
 * preservando `season`, `number` (relativo 1..N) e `absoluteNumber` (número plano original).
 * Filtra completamente grupos de especiais (order 0 ou nome Special/Extra/OVA).
 * Opcionalmente enriquece títulos genéricos ("Episódio 55") com títulos de fallback (ex: Cinemeta / TMDB en-US).
 */
export function normalizeTmdbEpisodeGroupResponse(
  tmdbId: string | number,
  episodeGroupPayload: {
    id?: string;
    name?: string;
    groups?: Array<{
      id?: string;
      name?: string;
      order?: number;
      episodes?: Array<{
        id?: number;
        name?: string;
        overview?: string;
        episode_number?: number;
        season_number?: number;
        order?: number;
        air_date?: string | null;
        still_path?: string | null;
      }>;
    }>;
  },
  options?: {
    imdbId?: string;
    cinemetaVideos?: Array<{
      id?: string;
      season: number;
      number?: number;
      episode?: number;
      name?: string;
      title?: string;
      overview?: string;
      description?: string;
      thumbnail?: string;
      released?: string | null;
    }>;
    now?: Date;
  }
): NormalizedShowSeasonsResult | null {
  const cleanId = String(tmdbId).trim().replace(/^tmdb-?/i, '');
  const rawGroups = Array.isArray(episodeGroupPayload?.groups) ? episodeGroupPayload.groups : [];
  if (rawGroups.length === 0) return null;

  // Filtra grupos de especiais/extras e ordena por `order` crescente
  const regularGroups = rawGroups
    .filter(g => {
      if (isSpecialEpisodeGroupName(g.name, g.order)) return false;
      const eps = Array.isArray(g.episodes) ? g.episodes : [];
      if (eps.length === 0) return false;
      // Se todos os episódios do grupo pertencem a Season 0 (Especiais), exclui
      if (eps.every(ep => ep.season_number === 0)) return false;
      return true;
    })
    .sort((a, b) => (a.order ?? 999) - (b.order ?? 999));

  if (regularGroups.length < 2) return null;

  // Indexa títulos do Cinemeta por `season:episode` para enriquecer placeholders como "Episódio 55"
  const cinemetaIndex = new Map<string, { title?: string; overview?: string; thumbnail?: string; released?: string | null }>();
  if (Array.isArray(options?.cinemetaVideos)) {
    for (const v of options.cinemetaVideos) {
      const s = Number(v.season);
      const e = Number(v.episode ?? v.number);
      if (s > 0 && e > 0) {
        cinemetaIndex.set(`${s}:${e}`, {
          title: v.name || v.title,
          overview: v.overview || v.description,
          thumbnail: v.thumbnail,
          released: v.released
        });
      }
    }
  }

  const now = options?.now || new Date();
  const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

  const seasons: NormalizedSeasonMetadata[] = [];
  const episodesBySeason: Record<number, NormalizedEpisodeMetadata[]> = {};
  const dynamicRanges: DynamicSeasonRange[] = [];
  const seenAbsoluteNumbers = new Set<number>();
  const groupedEpisodesBySeason = new Map<number, NormalizedEpisodeMetadata[]>();
  const seenRelativeBySeason = new Map<number, Set<number>>();
  let hasOngoingOrFutureEpisodes = false;
  let runningAbsolute = 1;
  let nextImplicitSeason = 1;

  regularGroups.forEach((grp) => {
    // Tenta extrair número explícito da temporada no nome do grupo ("Season 2" -> 2, "Season 3 Part 1" -> 3),
    // senão usa ordem sequencial livre para evitar colisões com grupos já numerados
    const explicitNum = extractExplicitSeasonFromTitle(grp.name);
    const seasonNumber = (explicitNum && explicitNum > 0) ? explicitNum : nextImplicitSeason;
    nextImplicitSeason = (explicitNum && explicitNum > 0)
      ? Math.max(nextImplicitSeason, seasonNumber + 1)
      : seasonNumber + 1;

    // Ordena episódios dentro do grupo por `order` (ou por `episode_number`)
    const sortedRawEps = [...(grp.episodes || [])]
      .filter(ep => ep.season_number !== 0)
      .sort((a, b) => {
        const orderA = typeof a.order === 'number' ? a.order : (a.episode_number ?? 9999);
        const orderB = typeof b.order === 'number' ? b.order : (b.episode_number ?? 9999);
        if (orderA !== orderB) return orderA - orderB;
        return (a.episode_number ?? 9999) - (b.episode_number ?? 9999);
      });

    const existingSeasonEps = groupedEpisodesBySeason.get(seasonNumber) || [];
    const seenRelativeNumbers = seenRelativeBySeason.get(seasonNumber) || new Set<number>();

    sortedRawEps.forEach((rawEp) => {
      const rawAbs = typeof rawEp.episode_number === 'number' && rawEp.episode_number > 0
        ? rawEp.episode_number
        : runningAbsolute;

      // Garante ausência de duplicação entre temporadas/partes pelo número absoluto quando proveniente de temporada plana
      if (rawEp.season_number === 1 && seenAbsoluteNumbers.has(rawAbs)) {
        return;
      }

      const relativeNumber = existingSeasonEps.length + 1;
      if (seenRelativeNumbers.has(relativeNumber)) return;

      seenRelativeNumbers.add(relativeNumber);
      if (rawEp.season_number === 1) {
        seenAbsoluteNumbers.add(rawAbs);
      }

      const cineMatch = cinemetaIndex.get(`${seasonNumber}:${relativeNumber}`);
      const airDate = rawEp.air_date || (cineMatch?.released ? cineMatch.released.slice(0, 10) : undefined);

      if (!airDate || airDate > todayStr) {
        hasOngoingOrFutureEpisodes = true;
      }

      // Evita exibir título genérico com número absoluto ("Episódio 55") para o S03E07:
      // prioriza título real do TMDB PT-BR, depois título real do Cinemeta, senão "Episódio <relativo>"
      let epTitle = (rawEp.name || '').trim();
      if (!epTitle || isGenericEpisodeTitle(epTitle)) {
        if (cineMatch?.title && !isGenericEpisodeTitle(cineMatch.title)) {
          epTitle = cineMatch.title.trim();
        } else {
          epTitle = `Episódio ${relativeNumber}`;
        }
      }

      const description = (rawEp.overview || '').trim()
        || (cineMatch?.overview || '').trim()
        || 'Sinopse oficial deste episódio não informada.';

      const image = rawEp.still_path
        ? `${TMDB_IMAGE_BASE}${rawEp.still_path}`
        : (cineMatch?.thumbnail || '');

      existingSeasonEps.push({
        id: `ep-${cleanId}-${seasonNumber}-${relativeNumber}`,
        season: seasonNumber,
        number: relativeNumber,
        absoluteNumber: rawAbs,
        title: epTitle,
        description,
        image,
        stillPath: rawEp.still_path || undefined,
        airDate,
        releaseDate: airDate
      });

      runningAbsolute = Math.max(runningAbsolute + 1, rawAbs + 1);
    });

    if (existingSeasonEps.length > 0) {
      groupedEpisodesBySeason.set(seasonNumber, existingSeasonEps);
      seenRelativeBySeason.set(seasonNumber, seenRelativeNumbers);
    }
  });

  const sortedSeasonNumbers = Array.from(groupedEpisodesBySeason.keys()).sort((a, b) => a - b);
  const verifiedFranchise = VERIFIED_ANIME_FRANCHISES.find(f => f.tmdbId === cleanId);

  for (const seasonNumber of sortedSeasonNumbers) {
    const normalizedEps = groupedEpisodesBySeason.get(seasonNumber) || [];
    if (normalizedEps.length === 0) continue;

    const firstAirDate = normalizedEps.find(e => e.airDate)?.airDate;
    const airedInSeason = normalizedEps.filter(e => e.airDate && e.airDate <= todayStr).length;

    seasons.push({
      season_number: seasonNumber,
      name: `Temporada ${seasonNumber}`,
      episode_count: normalizedEps.length,
      air_date: firstAirDate
    });
    episodesBySeason[seasonNumber] = normalizedEps;

    const absValues = normalizedEps
      .map(e => e.absoluteNumber)
      .filter((n): n is number => typeof n === 'number' && n > 0);
    const verifiedSeason = verifiedFranchise?.seasons.find(s => s.seasonNumber === seasonNumber);

    dynamicRanges.push({
      seasonNumber,
      episodeCount: normalizedEps.length,
      airedCount: airedInSeason,
      startAbsolute: absValues.length > 0 ? Math.min(...absValues) : verifiedSeason?.startAbsolute,
      endAbsolute: absValues.length > 0 ? Math.max(...absValues) : verifiedSeason?.endAbsolute,
      airDate: firstAirDate,
      kitsuId: verifiedSeason?.kitsuIds?.[0],
      aniListId: verifiedSeason?.aniListIds?.[0],
      malId: verifiedSeason?.malIds?.[0]
    });
  }

  if (seasons.length < 2) return null;

  seasons.sort((a, b) => a.season_number - b.season_number);
  recordDynamicSeasonStructure(cleanId, dynamicRanges, options?.imdbId, { isFlattened: true });

  return {
    tmdbId: cleanId,
    imdbId: options?.imdbId,
    source: 'tmdb-episode-group',
    episodeGroupId: episodeGroupPayload.id,
    seasons,
    episodesBySeason,
    hasOngoingOrFutureEpisodes,
    fetchedAt: now.getTime()
  };
}

/**
 * Fallback resiliente: fatia uma lista plana de episódios (ex: TMDB Season 1 com 60 episódios)
 * usando os limites canônicos verificados da franquia caso o endpoint de Episode Group falhe.
 */
export function sliceFlatEpisodesByCanonicalSeasons(
  tmdbId: string | number,
  flatEpisodes: Array<{
    id?: string | number;
    number?: number;
    episode_number?: number;
    title?: string;
    name?: string;
    description?: string;
    overview?: string;
    image?: string;
    still_path?: string | null;
    stillPath?: string;
    airDate?: string;
    air_date?: string | null;
    releaseDate?: string;
  }>,
  options?: { now?: Date }
): NormalizedShowSeasonsResult | null {
  const cleanId = String(tmdbId).trim().replace(/^tmdb-?/i, '');
  const franchise = VERIFIED_ANIME_FRANCHISES.find(f => f.tmdbId === cleanId);
  if (!franchise || !Array.isArray(flatEpisodes) || flatEpisodes.length === 0) return null;

  const now = options?.now || new Date();
  const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

  const sortedFlat = [...flatEpisodes]
    .map(ep => ({
      ...ep,
      absNum: Number(ep.episode_number ?? ep.number ?? 0)
    }))
    .filter(ep => Number.isInteger(ep.absNum) && ep.absNum > 0)
    .sort((a, b) => a.absNum - b.absNum);

  const seasons: NormalizedSeasonMetadata[] = [];
  const episodesBySeason: Record<number, NormalizedEpisodeMetadata[]> = {};
  const dynamicRanges: DynamicSeasonRange[] = [];
  let hasOngoingOrFutureEpisodes = false;

  for (const seasonSpec of franchise.seasons) {
    const startAbs = seasonSpec.startAbsolute;
    const endAbs = seasonSpec.endAbsolute ?? Infinity;

    const matching = sortedFlat.filter(ep => ep.absNum >= startAbs && ep.absNum <= endAbs);
    if (matching.length === 0) continue;

    const normalizedEps: NormalizedEpisodeMetadata[] = matching.map((ep, idx) => {
      const relativeNum = ep.absNum - startAbs + 1;
      const airDate = ep.airDate || ep.air_date || ep.releaseDate || undefined;
      if (!airDate || airDate > todayStr) hasOngoingOrFutureEpisodes = true;

      let title = (ep.title || ep.name || '').trim();
      if (!title || isGenericEpisodeTitle(title)) {
        title = `Episódio ${relativeNum}`;
      }

      const stillPath = ep.stillPath || ep.still_path || undefined;
      const image = ep.image || (stillPath ? `${TMDB_IMAGE_BASE}${stillPath}` : '');

      return {
        id: `ep-${cleanId}-${seasonSpec.seasonNumber}-${relativeNum || idx + 1}`,
        season: seasonSpec.seasonNumber,
        number: relativeNum || idx + 1,
        absoluteNumber: ep.absNum,
        title,
        description: (ep.description || ep.overview || '').trim() || 'Sinopse oficial deste episódio não informada.',
        image,
        stillPath,
        airDate,
        releaseDate: airDate
      };
    });

    const firstAirDate = normalizedEps.find(e => e.airDate)?.airDate || seasonSpec.airDate;
    seasons.push({
      season_number: seasonSpec.seasonNumber,
      name: seasonSpec.name || `Temporada ${seasonSpec.seasonNumber}`,
      episode_count: normalizedEps.length,
      air_date: firstAirDate
    });
    episodesBySeason[seasonSpec.seasonNumber] = normalizedEps;

    dynamicRanges.push({
      seasonNumber: seasonSpec.seasonNumber,
      episodeCount: normalizedEps.length,
      airedCount: normalizedEps.filter(e => e.airDate && e.airDate <= todayStr).length,
      startAbsolute: startAbs,
      endAbsolute: normalizedEps[normalizedEps.length - 1]?.absoluteNumber,
      airDate: firstAirDate,
      kitsuId: seasonSpec.kitsuIds?.[0],
      aniListId: seasonSpec.aniListIds?.[0],
      malId: seasonSpec.malIds?.[0]
    });
  }

  if (seasons.length === 0) return null;
  recordDynamicSeasonStructure(cleanId, dynamicRanges, franchise.imdbId, { isFlattened: true });

  return {
    tmdbId: cleanId,
    imdbId: franchise.imdbId,
    source: 'canonical-slice',
    seasons,
    episodesBySeason,
    hasOngoingOrFutureEpisodes,
    fetchedAt: now.getTime()
  };
}

/**
 * Normaliza vídeos do Cinemeta em temporadas separadas (fallback quando TMDB falha ou para enriquecimento).
 * Exclui Season 0 (especiais) e preserva número absoluto estimado por soma cumulativa das temporadas anteriores.
 */
export function normalizeCinemetaVideosToSeasons(
  idKey: string,
  videos: Array<{
    id?: string;
    season: number;
    number?: number;
    episode?: number;
    name?: string;
    title?: string;
    overview?: string;
    description?: string;
    thumbnail?: string;
    released?: string | null;
  }>,
  options?: { tmdbId?: string; imdbId?: string; now?: Date }
): NormalizedShowSeasonsResult | null {
  if (!Array.isArray(videos) || videos.length === 0) return null;

  const now = options?.now || new Date();
  const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

  const grouped = new Map<number, typeof videos>();
  for (const v of videos) {
    const s = Number(v.season);
    const e = Number(v.episode ?? v.number);
    if (!Number.isInteger(s) || s <= 0 || !Number.isInteger(e) || e <= 0) continue;
    if (!grouped.has(s)) grouped.set(s, []);
    grouped.get(s)!.push(v);
  }

  const seasonNumbers = Array.from(grouped.keys()).sort((a, b) => a - b);
  if (seasonNumbers.length === 0) return null;

  const seasons: NormalizedSeasonMetadata[] = [];
  const episodesBySeason: Record<number, NormalizedEpisodeMetadata[]> = {};
  const dynamicRanges: DynamicSeasonRange[] = [];
  let cumulativeOffset = 0;
  let hasOngoingOrFutureEpisodes = false;

  const cleanTmdb = options?.tmdbId ? String(options.tmdbId).trim().replace(/^tmdb-?/i, '') : undefined;
  const cleanImdb = options?.imdbId ? options.imdbId.trim().toLowerCase() : undefined;
  const verifiedFranchise = VERIFIED_ANIME_FRANCHISES.find(f =>
    (cleanTmdb && f.tmdbId === cleanTmdb) || (cleanImdb && f.imdbId.toLowerCase() === cleanImdb)
  );

  for (const sNum of seasonNumbers) {
    const rawList = grouped.get(sNum)!;
    const seenEp = new Set<number>();
    const sorted = [...rawList]
      .sort((a, b) => Number(a.episode ?? a.number ?? 0) - Number(b.episode ?? b.number ?? 0))
      .filter(v => {
        const epNum = Number(v.episode ?? v.number ?? 0);
        if (epNum <= 0 || seenEp.has(epNum)) return false;
        seenEp.add(epNum);
        return true;
      });

    const verifiedSeason = verifiedFranchise?.seasons.find(sn => sn.seasonNumber === sNum);
    const seasonStartAbs = verifiedSeason?.startAbsolute ?? (cumulativeOffset + 1);

    const normalizedEps: NormalizedEpisodeMetadata[] = sorted.map(v => {
      const epNum = Number(v.episode ?? v.number);
      const airDate = v.released ? String(v.released).slice(0, 10) : undefined;
      if (!airDate || airDate > todayStr) hasOngoingOrFutureEpisodes = true;
      const rawTitle = (v.name || v.title || '').trim();
      const title = (!rawTitle || isGenericEpisodeTitle(rawTitle)) ? `Episódio ${epNum}` : rawTitle;
      return {
        id: v.id || `${idKey}:${sNum}:${epNum}`,
        season: sNum,
        number: epNum,
        absoluteNumber: seasonStartAbs + epNum - 1,
        title,
        description: (v.overview || v.description || '').trim() || 'Sinopse oficial via catálogo Stremio Cinemeta.',
        image: v.thumbnail || '',
        airDate,
        releaseDate: airDate
      };
    });

    if (normalizedEps.length === 0) continue;
    const firstAir = normalizedEps.find(e => e.airDate)?.airDate;
    seasons.push({
      season_number: sNum,
      name: `Temporada ${sNum}`,
      episode_count: normalizedEps.length,
      air_date: firstAir
    });
    episodesBySeason[sNum] = normalizedEps;
    dynamicRanges.push({
      seasonNumber: sNum,
      episodeCount: normalizedEps.length,
      airedCount: normalizedEps.filter(e => e.airDate && e.airDate <= todayStr).length,
      startAbsolute: seasonStartAbs,
      endAbsolute: seasonStartAbs + normalizedEps.length - 1,
      airDate: firstAir,
      kitsuId: verifiedSeason?.kitsuIds?.[0],
      aniListId: verifiedSeason?.aniListIds?.[0],
      malId: verifiedSeason?.malIds?.[0]
    });
    cumulativeOffset = Math.max(cumulativeOffset + normalizedEps.length, seasonStartAbs + normalizedEps.length - 1);
  }

  if (options?.tmdbId) {
    recordDynamicSeasonStructure(options.tmdbId, dynamicRanges, options.imdbId);
  }

  return {
    tmdbId: options?.tmdbId || idKey,
    imdbId: options?.imdbId,
    source: 'cinemeta',
    seasons,
    episodesBySeason,
    hasOngoingOrFutureEpisodes,
    fetchedAt: now.getTime()
  };
}

/**
 * Converte `(season, episode)` em coordenadas canônicas completas incluindo `absoluteNumber` e IDs de temporada (Kitsu/AniList/MAL).
 */
export function resolveCanonicalEpisodeCoordinates(
  itemOrIds: {
    id?: string;
    canonicalId?: string;
    tmdbId?: string | number;
    imdbId?: string;
    aniListId?: number;
    malId?: number;
    kitsuId?: number;
    title?: string;
    originalTitle?: string;
    type?: ContentType | string;
    mediaFormat?: string;
  },
  season: number,
  episode: number
): ResolvedEpisodeCoordinates {
  const s = Math.max(1, Math.floor(season));
  const e = Math.max(1, Math.floor(episode));

  const cleanTmdb = itemOrIds.tmdbId
    ? String(itemOrIds.tmdbId).trim().replace(/^tmdb-?/i, '')
    : (itemOrIds.imdbId ? dynamicImdbToTmdb.get(itemOrIds.imdbId.trim().toLowerCase()) : undefined);

  const buildCanonicalCoords = (
    seriesId: string,
    extra: Omit<ResolvedEpisodeCoordinates, 'canonicalSeriesId' | 'canonicalEpisodeKey' | 'season' | 'episode'>
  ): ResolvedEpisodeCoordinates => ({
    canonicalSeriesId: seriesId,
    canonicalEpisodeKey: `${seriesId}:s${s}:e${e}`,
    season: s,
    episode: e,
    ...extra
  });

  const fallbackSeriesId = cleanTmdb
    ? `tmdb:${cleanTmdb}`
    : (itemOrIds.imdbId
        ? `imdb:${itemOrIds.imdbId.trim().toLowerCase()}`
        : `item:${String(itemOrIds.id || 'unknown').trim().toLowerCase()}`);

  // 1. Consulta estrutura dinâmica descoberta via TMDB Episode Group (tem contagem real mais recente)
  if (cleanTmdb && dynamicSeasonStructures.has(cleanTmdb)) {
    const ranges = dynamicSeasonStructures.get(cleanTmdb)!;
    const range = ranges.find(r => r.seasonNumber === s);
    if (range && typeof range.startAbsolute === 'number') {
      const verifiedForDynamic = VERIFIED_ANIME_FRANCHISES.find(f => f.tmdbId === cleanTmdb);
      return buildCanonicalCoords(verifiedForDynamic?.canonicalSeriesId || `tmdb:${cleanTmdb}`, {
        absoluteNumber: range.startAbsolute + e - 1,
        tmdbId: cleanTmdb,
        imdbId: itemOrIds.imdbId || verifiedForDynamic?.imdbId,
        kitsuId: range.kitsuId,
        aniListId: range.aniListId,
        malId: range.malId
      });
    }
  }

  // 2. Consulta registro canônico verificado
  const verified = findVerifiedAnimeFranchise(itemOrIds);
  if (verified) {
    const { franchise } = verified;
    const seasonSpec = franchise.seasons.find(sn => sn.seasonNumber === s);
    if (seasonSpec) {
      return buildCanonicalCoords(franchise.canonicalSeriesId, {
        absoluteNumber: seasonSpec.startAbsolute + e - 1,
        tmdbId: franchise.tmdbId,
        imdbId: franchise.imdbId,
        kitsuId: seasonSpec.kitsuIds?.[0],
        aniListId: seasonSpec.aniListIds?.[0],
        malId: seasonSpec.malIds?.[0]
      });
    }
    return buildCanonicalCoords(franchise.canonicalSeriesId, {
      tmdbId: franchise.tmdbId,
      imdbId: franchise.imdbId
    });
  }

  return buildCanonicalCoords(fallbackSeriesId, {
    tmdbId: cleanTmdb,
    imdbId: itemOrIds.imdbId
  });
}

/**
 * Converte um número absoluto conhecido de volta para `(season, episode)` relativo.
 * Ex: Diários de uma Apotecária abs 25 -> { season: 2, episode: 1 }; abs 49 -> { season: 3, episode: 1 }.
 */
export function convertAbsoluteToRelativeEpisode(
  itemOrIds: Parameters<typeof findVerifiedAnimeFranchise>[0],
  absoluteEpisode: number
): { season: number; episode: number; absoluteNumber: number } | null {
  if (!Number.isInteger(absoluteEpisode) || absoluteEpisode < 1) return null;

  const cleanTmdb = itemOrIds.tmdbId
    ? String(itemOrIds.tmdbId).trim().replace(/^tmdb-?/i, '')
    : (itemOrIds.imdbId ? dynamicImdbToTmdb.get(itemOrIds.imdbId.trim().toLowerCase()) : undefined);

  if (cleanTmdb && dynamicSeasonStructures.has(cleanTmdb)) {
    const ranges = dynamicSeasonStructures.get(cleanTmdb)!;
    for (const r of ranges) {
      if (typeof r.startAbsolute === 'number') {
        const end = r.endAbsolute ?? (r.startAbsolute + r.episodeCount - 1);
        if (absoluteEpisode >= r.startAbsolute && absoluteEpisode <= end) {
          return {
            season: r.seasonNumber,
            episode: absoluteEpisode - r.startAbsolute + 1,
            absoluteNumber: absoluteEpisode
          };
        }
      }
    }
  }

  const verified = findVerifiedAnimeFranchise(itemOrIds);
  if (!verified) return null;
  const { franchise } = verified;
  for (let i = 0; i < franchise.seasons.length; i++) {
    const spec = franchise.seasons[i];
    const nextSpec = franchise.seasons[i + 1];
    const upperBound = spec.endAbsolute ?? (nextSpec ? nextSpec.startAbsolute - 1 : Infinity);
    if (absoluteEpisode >= spec.startAbsolute && absoluteEpisode <= upperBound) {
      return {
        season: spec.seasonNumber,
        episode: absoluteEpisode - spec.startAbsolute + 1,
        absoluteNumber: absoluteEpisode
      };
    }
  }
  return null;
}

/**
 * Retorna a contagem conhecida de episódios de uma temporada específica (usado por continuidade de reprodução
 * para que S01E24 concluído avance para S02E01 e S02E24 concluído avance para S03E01 sem depender de preload).
 */
export function getKnownSeasonEpisodeCount(
  itemOrIds: Parameters<typeof findVerifiedAnimeFranchise>[0],
  seasonNumber: number
): number | undefined {
  const s = Math.floor(seasonNumber);
  if (!Number.isInteger(s) || s < 1) return undefined;

  const cleanTmdb = itemOrIds.tmdbId
    ? String(itemOrIds.tmdbId).trim().replace(/^tmdb-?/i, '')
    : (itemOrIds.imdbId ? dynamicImdbToTmdb.get(itemOrIds.imdbId.trim().toLowerCase()) : undefined);

  if (cleanTmdb && dynamicSeasonStructures.has(cleanTmdb)) {
    const range = dynamicSeasonStructures.get(cleanTmdb)!.find(r => r.seasonNumber === s);
    if (range) {
      return range.airedCount && range.airedCount > 0 ? range.airedCount : range.episodeCount;
    }
  }

  const verified = findVerifiedAnimeFranchise(itemOrIds);
  if (verified) {
    const spec = verified.franchise.seasons.find(sn => sn.seasonNumber === s);
    if (spec?.endAbsolute && spec.startAbsolute) {
      return spec.endAbsolute - spec.startAbsolute + 1;
    }
    if (spec?.episodeCount) return spec.episodeCount;
  }

  return undefined;
}

/**
 * Verifica com rigor se uma entrada separada de provedor (ex: AniList/Kitsu) pertence
 * à mesma série canônica TV de anime — avaliando tipo, título original/alternativos, ano,
 * IDs externos e cadeia de relações SEQUEL/PREQUEL. Nunca une por similaridade textual solta.
 */
export function matchSplitAnimeSeasonEntry(
  baseSeries: {
    tmdbId?: string;
    imdbId?: string;
    aniListId?: number;
    malId?: number;
    title: string;
    originalTitle?: string;
    alternateTitles?: string[];
    year?: number;
    type?: ContentType;
    mediaFormat?: 'movie' | 'series';
  },
  candidateEntry: {
    aniListId?: number;
    malId?: number;
    kitsuId?: number;
    tmdbId?: string;
    imdbId?: string;
    title: string;
    originalTitle?: string;
    synonyms?: string[];
    format?: string | null;
    mediaFormat?: 'movie' | 'series';
    year?: number;
    relations?: Array<{
      relationType: string;
      node: { id?: number; idMal?: number; format?: string | null; title?: { romaji?: string | null; english?: string | null; native?: string | null } };
    }>;
  }
): { isMatch: boolean; seasonNumber: number; confidence: 'exact-id' | 'sequel-relation' | 'canonical-title' | 'none'; reason: string } {
  // 1. Rejeita imediatamente filmes, OVAs, ONAs, especiais e música
  if (isNonSeriesAnimeEntry(candidateEntry) || isNonSeriesAnimeEntry(baseSeries)) {
    return { isMatch: false, seasonNumber: 1, confidence: 'none', reason: 'Formato não-seriado (Filme/OVA/ONA/Especial) isolado da série principal' };
  }

  // 2. Correspondência exata via registro canônico verificado
  const baseVerified = findVerifiedAnimeFranchise(baseSeries);
  const candVerified = findVerifiedAnimeFranchise({
    ...candidateEntry,
    alternateTitles: candidateEntry.synonyms
  });
  if (baseVerified && candVerified) {
    if (baseVerified.franchise.canonicalSeriesId === candVerified.franchise.canonicalSeriesId) {
      return {
        isMatch: true,
        seasonNumber: candVerified.matchedSeason || extractExplicitSeasonFromTitle(candidateEntry.title) || 1,
        confidence: 'exact-id',
        reason: `Correspondência canônica verificada (${baseVerified.franchise.canonicalSeriesId})`
      };
    }
    return { isMatch: false, seasonNumber: 1, confidence: 'none', reason: 'Franquias verificadas distintas' };
  }

  // 3. Correspondência via IDs externos confiáveis (TMDB / IMDb)
  if (baseSeries.tmdbId && candidateEntry.tmdbId && String(baseSeries.tmdbId) === String(candidateEntry.tmdbId)) {
    return {
      isMatch: true,
      seasonNumber: extractExplicitSeasonFromTitle(candidateEntry.title) || 1,
      confidence: 'exact-id',
      reason: 'TMDB ID idêntico'
    };
  }
  if (baseSeries.imdbId && candidateEntry.imdbId && baseSeries.imdbId.toLowerCase() === candidateEntry.imdbId.toLowerCase()) {
    return {
      isMatch: true,
      seasonNumber: extractExplicitSeasonFromTitle(candidateEntry.title) || 1,
      confidence: 'exact-id',
      reason: 'IMDb ID idêntico'
    };
  }

  // 4. Correspondência via cadeia de relações oficiais SEQUEL / PREQUEL (ex: AniList GraphQL relations)
  if (Array.isArray(candidateEntry.relations) && candidateEntry.relations.length > 0) {
    const linked = candidateEntry.relations.some(edge => {
      if (edge.relationType !== 'PREQUEL' && edge.relationType !== 'SEQUEL') return false;
      const nodeFmt = String(edge.node?.format || '').toUpperCase();
      if (nodeFmt && nodeFmt !== 'TV' && nodeFmt !== 'TV_SHORT') return false;
      if (baseSeries.aniListId && edge.node?.id === baseSeries.aniListId) return true;
      if (baseSeries.malId && edge.node?.idMal === baseSeries.malId) return true;
      return false;
    });
    if (linked) {
      const inferredSeason = extractExplicitSeasonFromTitle(candidateEntry.title)
        ?? extractExplicitSeasonFromTitle(candidateEntry.originalTitle)
        ?? (candidateEntry.year && baseSeries.year && candidateEntry.year > baseSeries.year ? 2 : 1);
      return {
        isMatch: true,
        seasonNumber: inferredSeason,
        confidence: 'sequel-relation',
        reason: 'Relação oficial PREQUEL/SEQUEL confirmada no provedor'
      };
    }
  }

  // 5. Correspondência estrita por título original/alternativo (com strip apenas de sufixo oficial de temporada) + coerência temporal
  const baseNormalized = new Set(
    [baseSeries.title, baseSeries.originalTitle, ...(baseSeries.alternateTitles || [])]
      .filter(Boolean)
      .map(t => normalizeUnicodeTitle(stripSeasonSuffixFromTitle(t!)))
      .filter(t => t.length >= 4)
  );

  const candTitles = [candidateEntry.title, candidateEntry.originalTitle, ...(candidateEntry.synonyms || [])].filter(Boolean) as string[];
  let exactTitleMatched = false;
  let inferredSeason = extractExplicitSeasonFromTitle(candidateEntry.title) ?? extractExplicitSeasonFromTitle(candidateEntry.originalTitle);

  for (const ct of candTitles) {
    const stripped = normalizeUnicodeTitle(stripSeasonSuffixFromTitle(ct));
    if (stripped && baseNormalized.has(stripped)) {
      exactTitleMatched = true;
      if (!inferredSeason) inferredSeason = extractExplicitSeasonFromTitle(ct);
      break;
    }
  }

  if (!exactTitleMatched) {
    return { isMatch: false, seasonNumber: 1, confidence: 'none', reason: 'Sem correspondência canônica exata de título' };
  }

  // Validação temporal estrita: uma sequência não pode ter estreado antes da série base
  if (baseSeries.year && candidateEntry.year) {
    if (candidateEntry.year < baseSeries.year - 1) {
      return { isMatch: false, seasonNumber: 1, confidence: 'none', reason: 'Ano da entrada candidata anterior à série base' };
    }
    if (!inferredSeason && Math.abs(candidateEntry.year - baseSeries.year) > 1) {
      return { isMatch: false, seasonNumber: 1, confidence: 'none', reason: 'Divergência de ano sem marcador explícito de temporada' };
    }
  }

  return {
    isMatch: true,
    seasonNumber: inferredSeason || 1,
    confidence: 'canonical-title',
    reason: 'Título base canônico e coerência temporal confirmados'
  };
}
