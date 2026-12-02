import { ContentItem, ContentType, ActorPerson } from '../../../types';
import { seriesSeasonMappingService, DOCTOR_WHO_CANONICAL } from '../series/seriesSeasonMappingService';
import {
  NormalizedEpisodeMetadata,
  NormalizedShowSeasonsResult,
  findVerifiedAnimeFranchise,
  isGenericEpisodeTitle,
  isKnownFlattenedTmdbShow,
  normalizeCinemetaVideosToSeasons,
  normalizeTmdbEpisodeGroupResponse,
  recordDynamicSeasonStructure,
  resolveCanonicalAnimeEntry,
  selectCanonicalSeasonEpisodeGroup,
  shouldUseTmdbEpisodeGroupSplitting,
  sliceFlatEpisodesByCanonicalSeasons
} from '../anime/animeSeasonNormalizer';

export const TMDB_API_KEY = '468925ac3759d7adeb05b540cfd71cb8';
export const TMDB_BASE_URL = 'https://api.themoviedb.org/3';
export const TMDB_IMAGE_BASE = 'https://image.tmdb.org/t/p/w500';
export const TMDB_BACKDROP_BASE = 'https://image.tmdb.org/t/p/original';
export const CINEMETA_BASE_URL = 'https://v3-cinemeta.strem.io';

export interface TMDBRawItem {
  id: number;
  title?: string;
  name?: string;
  original_title?: string;
  original_name?: string;
  overview?: string;
  poster_path?: string;
  backdrop_path?: string;
  vote_average?: number;
  release_date?: string;
  first_air_date?: string;
  genre_ids?: number[];
  genres?: { id: number; name: string }[];
  media_type?: 'movie' | 'tv';
  original_language?: string;
  adult?: boolean;
}

export interface CinemetaMetaItem {
  id: string; // IMDb ID (tt...)
  imdb_id?: string;
  name: string;
  type: string; // 'movie' | 'series'
  poster?: string;
  background?: string;
  logo?: string;
  description?: string;
  releaseInfo?: string;
  year?: string;
  genres?: string[];
  imdbRating?: string;
  moviedb_id?: number;
  director?: string[] | string;
  cast?: string[] | string;
  videos?: Array<{
    id: string;
    name?: string;
    title?: string;
    season: number;
    number: number;
    episode?: number;
    overview?: string;
    description?: string;
    thumbnail?: string;
    released?: string;
  }>;
}

const GENRE_MAP: Record<number, string> = {
  28: 'Ação',
  12: 'Aventura',
  16: 'Animação',
  35: 'Comédia',
  80: 'Policial',
  99: 'Documentários',
  18: 'Drama',
  10751: 'Infantil / Família',
  14: 'Fantasia',
  36: 'Histórico',
  27: 'Terror',
  10402: 'Musical',
  9648: 'Mistério',
  10749: 'Romance',
  878: 'Ficção Científica',
  10770: 'Cinema TV',
  53: 'Suspense',
  10752: 'Guerra',
  37: 'Faroeste',
  10759: 'Ação e Aventura',
  10762: 'Kids',
  10763: 'Notícias',
  10764: 'Reality Show',
  10765: 'Ficção Científica e Fantasia',
  10766: 'Novela',
  10767: 'Talk Show',
  10768: 'Guerra e Política'
};

export const MOVIE_GENRE_NAME_TO_ID: Record<string, number> = {
  'Ação': 28,
  'Aventura': 12,
  'Animação': 16,
  'Comédia': 35,
  'Policial': 80,
  'Documentários': 99,
  'Drama': 18,
  'Infantil / Família': 10751,
  'Fantasia': 14,
  'Histórico': 36,
  'Terror': 27,
  'Musical': 10402,
  'Mistério': 9648,
  'Romance': 10749,
  'Ficção Científica': 878,
  'Cinema TV': 10770,
  'Suspense': 53,
  'Guerra': 10752,
  'Faroeste': 37
};

export const TV_GENRE_NAME_TO_ID: Record<string, number> = {
  'Ação': 10759,
  'Aventura': 10759,
  'Animação': 16,
  'Comédia': 35,
  'Policial': 80,
  'Documentários': 99,
  'Drama': 18,
  'Infantil / Família': 10762,
  'Fantasia': 10765,
  'Ficção Científica': 10765,
  'Mistério': 9648,
  'Reality Show': 10764,
  'Guerra': 10768,
  'Faroeste': 37
};

export function formatContentItem(raw: TMDBRawItem, forcedType?: ContentType): ContentItem {
  const isMovie = forcedType === ContentType.MOVIE ||
    (forcedType !== ContentType.SERIES && (raw.media_type === 'movie' || Boolean(raw.title && !raw.name)));

  const isAnime = raw.original_language === 'ja' && (raw.genre_ids?.includes(16) || raw.genres?.some(g => g.id === 16));

  const type = isAnime 
    ? ContentType.ANIME 
    : (isMovie ? ContentType.MOVIE : ContentType.SERIES);

  const title = raw.title || raw.name || 'Sem Título';
  const yearStr = raw.release_date || raw.first_air_date || '';
  const year = yearStr ? new Date(yearStr).getFullYear() : 2024;

  const genres: string[] = [];
  if (raw.genres) {
    genres.push(...raw.genres.map(g => g.name));
  } else if (raw.genre_ids) {
    for (const gid of raw.genre_ids) {
      if (GENRE_MAP[gid]) genres.push(GENRE_MAP[gid]);
    }
  }

  if (isAnime && !genres.includes('Anime')) {
    genres.push('Anime');
  }

  const isAdult = Boolean(raw.adult === true || genres.some(g => g.toLowerCase() === 'adult' || g.toLowerCase() === 'adulto' || g.toLowerCase() === 'hentai'));
  if (isAdult && !genres.includes('Adulto')) {
    genres.push('Adulto');
  }

  const poster = raw.poster_path 
    ? `${TMDB_IMAGE_BASE}${raw.poster_path}` 
    : (raw.backdrop_path ? `${TMDB_IMAGE_BASE}${raw.backdrop_path}` : '');

  const backdrop = raw.backdrop_path 
    ? `${TMDB_BACKDROP_BASE}${raw.backdrop_path}` 
    : (poster || '');

  return {
    id: `tmdb-${raw.id}`,
    tmdbId: String(raw.id),
    title,
    type,
    mediaFormat: isMovie ? 'movie' : 'series',
    rating: raw.vote_average ? Number(raw.vote_average.toFixed(1)) : 8.0,
    year: isNaN(year) ? 2024 : year,
    image: poster,
    backdrop,
    description: raw.overview || 'Sinopse oficial em português disponível em breve.',
    genres,
    isFeatured: (raw.vote_average || 0) > 7.5,
    releaseDate: yearStr ? yearStr.slice(0, 10) : undefined,
    originalTitle: raw.original_title || raw.original_name,
    alternateTitles: (raw as any).alternateTitles,
    knownAliases: (raw as any).knownAliases,
    homepage: (raw as any).homepage,
    networks: (raw as any).networks,
    isAdult
  };
}

export function formatCinemetaItem(raw: CinemetaMetaItem): ContentItem {
  const isMovie = raw.type === 'movie';
  const type = isMovie ? ContentType.MOVIE : ContentType.SERIES;
  const yearText = [raw.releaseInfo, raw.year]
    .map(value => String(value || '').match(/\b(?:18|19|20|21)\d{2}\b/)?.[0])
    .find(Boolean);
  const yearNum = yearText ? Number(yearText) : 0;
  const ratingNum = raw.imdbRating ? parseFloat(raw.imdbRating) : 8.0;

  const rawGenres = raw.genres && raw.genres.length > 0 ? [...raw.genres] : ['Geral'];
  const isAdult = rawGenres.some(g => {
    const norm = g.toLowerCase().trim();
    return norm === 'adult' || norm === 'adulto' || norm === 'hentai' || norm === 'erotica';
  });
  if (isAdult && !rawGenres.includes('Adulto')) {
    rawGenres.push('Adulto');
  }

  const poster = raw.poster || raw.background || '';
  const backdrop = raw.background || raw.poster || '';

  return {
    id: raw.id,
    imdbId: raw.id,
    tmdbId: raw.moviedb_id ? String(raw.moviedb_id) : undefined,
    title: raw.name || 'Sem Título',
    type,
    mediaFormat: isMovie ? 'movie' : 'series',
    rating: isNaN(ratingNum) ? 8.0 : ratingNum,
    year: yearNum,
    image: poster,
    backdrop,
    logo: raw.logo,
    description: raw.description || 'Disponível no catálogo oficial do Stremio / Cinemeta.',
    genres: rawGenres,
    isFeatured: ratingNum >= 7.5,
    isAdult
  };
}

export function sameCatalogWork(a: ContentItem, b: ContentItem): boolean {
  if (!a || !b) return false;

  const isAMovie = a.type === ContentType.MOVIE || a.mediaFormat === 'movie';
  const isBMovie = b.type === ContentType.MOVIE || b.mediaFormat === 'movie';
  if (isAMovie !== isBMovie) return false;

  // Correspondência canônica verificada para franquias de anime divididas por temporada
  if (!isAMovie) {
    const franA = findVerifiedAnimeFranchise(a);
    const franB = findVerifiedAnimeFranchise(b);
    if (franA && franB) {
      return franA.franchise.canonicalSeriesId === franB.franchise.canonicalSeriesId;
    }
  }

  const isAAnime = a.type === ContentType.ANIME || Boolean(a.genres?.some(g => /anime|animação|animation/i.test(g)));
  const isBAnime = b.type === ContentType.ANIME || Boolean(b.genres?.some(g => /anime|animação|animation/i.test(g)));
  if (isAAnime !== isBAnime) return false;

  if (a.type !== b.type && !isAAnime) return false;

  if (a.year && b.year && Math.abs(a.year - b.year) > 1) return false;

  const normalize = (value: string) => value.toLowerCase().normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  const titlesA = [a.title, a.originalTitle].filter(Boolean).map(value => normalize(value!));
  const titlesB = [b.title, b.originalTitle].filter(Boolean).map(value => normalize(value!));
  return titlesA.some(title => title.length >= 3 && titlesB.includes(title));
}

class TMDBClientService {
  private static readonly COMPLETED_SEASON_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
  private static readonly ONGOING_SEASON_CACHE_TTL_MS = 30 * 60 * 1000;

  private imdbCache = new Map<string, string>();
  private seasonEpisodesCache = new Map<string, { eps: any[]; timestamp: number; ttlMs?: number }>();
  private inFlightSeasonEpisodes = new Map<string, Promise<any[]>>();
  private normalizedSeasonsCache = new Map<string, NormalizedShowSeasonsResult>();
  private inFlightNormalizedSeasons = new Map<string, Promise<NormalizedShowSeasonsResult | null>>();
  private nonFlattenedShows = new Set<string>();
  private alternativeTitlesCache = new Map<string, string[]>();

  public invalidateSeasonCache(tvId?: string | number): void {
    if (!tvId) {
      this.normalizedSeasonsCache.clear();
      this.seasonEpisodesCache.clear();
      this.nonFlattenedShows.clear();
      return;
    }
    const cleanId = String(tvId).trim().replace(/^tmdb-?/i, '');
    this.normalizedSeasonsCache.delete(cleanId);
    this.nonFlattenedShows.delete(cleanId);
    for (const key of Array.from(this.seasonEpisodesCache.keys())) {
      if (key.startsWith(`${cleanId}_s`)) {
        this.seasonEpisodesCache.delete(key);
      }
    }
  }

  /**
   * Resolve sistemicamente temporadas reais de séries/animes que o TMDB achata em Season 1,
   * utilizando o Episode Group oficial do tipo 6 ("Seasons") com enriquecimento opcional do Cinemeta
   * para títulos genéricos ("Episódio 55") e fallbacks resilientes.
   */
  public async resolveNormalizedTvSeasons(
    tvId: string | number,
    preloadedTvData?: any
  ): Promise<NormalizedShowSeasonsResult | null> {
    const cleanId = String(tvId).trim().replace(/^tmdb-?/i, '');
    if (!cleanId || !/^\d+$/.test(cleanId)) return null;

    const cached = this.normalizedSeasonsCache.get(cleanId);
    if (cached) {
      const ttl = cached.hasOngoingOrFutureEpisodes
        ? TMDBClientService.ONGOING_SEASON_CACHE_TTL_MS
        : TMDBClientService.COMPLETED_SEASON_CACHE_TTL_MS;
      if (Date.now() - cached.fetchedAt < ttl) {
        return cached;
      }
    }

    if (!preloadedTvData && this.nonFlattenedShows.has(cleanId)) {
      return null;
    }

    if (this.inFlightNormalizedSeasons.has(cleanId)) {
      return this.inFlightNormalizedSeasons.get(cleanId)!;
    }

    const workPromise = (async (): Promise<NormalizedShowSeasonsResult | null> => {
      try {
        let tvData = preloadedTvData;
        if (!tvData || !tvData.episode_groups) {
          try {
            tvData = await this.request(`/tv/${cleanId}?append_to_response=external_ids,episode_groups`, 8000);
          } catch {
            // Se falhar o payload base do TMDB, ainda tentaremos fallbacks para franquias conhecidas
          }
        }

        const imdbId: string | undefined =
          tvData?.external_ids?.imdb_id ||
          this.imdbCache.get(cleanId) ||
          resolveCanonicalAnimeEntry({ tmdbId: cleanId })?.imdbId;

        if (imdbId) {
          this.imdbCache.set(cleanId, imdbId);
        }

        const shouldSplit = tvData ? shouldUseTmdbEpisodeGroupSplitting(tvData) : isKnownFlattenedTmdbShow(cleanId);
        if (!shouldSplit && !isKnownFlattenedTmdbShow(cleanId)) {
          if (tvData) {
            this.nonFlattenedShows.add(cleanId);
          }
          return null;
        }

        let normalized: NormalizedShowSeasonsResult | null = null;

        // 1. Primário: TMDB Episode Group oficial (type 6 = "Seasons")
        const chosenGroup = selectCanonicalSeasonEpisodeGroup(tvData?.episode_groups?.results, cleanId);
        if (chosenGroup) {
          try {
            const groupData = await this.request(`/tv/episode_group/${chosenGroup.id}`, 9000);
            const rawGroups = Array.isArray(groupData?.groups) ? groupData.groups : [];
            const needsTitleEnrichment = rawGroups.some((g: any) =>
              Array.isArray(g?.episodes) && g.episodes.some((ep: any) =>
                ep.season_number !== 0 && (!ep.name || isGenericEpisodeTitle(ep.name))
              )
            );

            let cinemetaVideos: CinemetaMetaItem['videos'] | undefined;
            if (needsTitleEnrichment && imdbId) {
              const cineMeta = await this.getCinemetaMeta('series', imdbId, 4500);
              cinemetaVideos = cineMeta?.videos;
            }

            normalized = normalizeTmdbEpisodeGroupResponse(cleanId, groupData, {
              imdbId,
              cinemetaVideos
            });
          } catch (err) {
            console.warn(`[TMDB] Falha ao carregar Episode Group ${chosenGroup.id} (TV ${cleanId}):`, err);
          }
        }

        // 2. Fallback A: Cinemeta (quando TMDB Episode Group indisponível para obra achatada conhecida)
        if (!normalized && isKnownFlattenedTmdbShow(cleanId) && imdbId) {
          try {
            const cineMeta = await this.getCinemetaMeta('series', imdbId, 5500);
            if (cineMeta?.videos && cineMeta.videos.length > 0) {
              normalized = normalizeCinemetaVideosToSeasons(imdbId, cineMeta.videos, {
                tmdbId: cleanId,
                imdbId
              });
            }
          } catch {}
        }

        // 3. Fallback B: fatiamento canônico da Season 1 plana do TMDB
        if (!normalized && isKnownFlattenedTmdbShow(cleanId)) {
          try {
            const flatSeason1 = await this.request(`/tv/${cleanId}/season/1`, 9000);
            if (Array.isArray(flatSeason1?.episodes) && flatSeason1.episodes.length > 0) {
              normalized = sliceFlatEpisodesByCanonicalSeasons(cleanId, flatSeason1.episodes);
            }
          } catch {}
        }

        if (normalized && normalized.seasons.length > 0) {
          this.normalizedSeasonsCache.set(cleanId, normalized);
          const ttlMs = normalized.hasOngoingOrFutureEpisodes
            ? TMDBClientService.ONGOING_SEASON_CACHE_TTL_MS
            : TMDBClientService.COMPLETED_SEASON_CACHE_TTL_MS;
          const nowTs = Date.now();
          for (const [sKey, eps] of Object.entries(normalized.episodesBySeason)) {
            if (Array.isArray(eps) && eps.length > 0) {
              this.seasonEpisodesCache.set(`${cleanId}_s${sKey}`, { eps, timestamp: nowTs, ttlMs });
            }
          }
          return normalized;
        }

        return null;
      } finally {
        this.inFlightNormalizedSeasons.delete(cleanId);
      }
    })();

    this.inFlightNormalizedSeasons.set(cleanId, workPromise);
    return workPromise;
  }

  private async request(endpoint: string, timeoutMs = 8000, signal?: AbortSignal): Promise<any> {
    const url = `${TMDB_BASE_URL}${endpoint}${endpoint.includes('?') ? '&' : '?'}api_key=${TMDB_API_KEY}&language=pt-BR`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const abortHandler = () => controller.abort();
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        throw new DOMException('Aborted', 'AbortError');
      }
      signal.addEventListener('abort', abortHandler, { once: true });
    }
    try {
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timer);
      if (!res.ok) {
        throw new Error(`Erro TMDB ${res.status}: ${res.statusText}`);
      }
      return await res.json();
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abortHandler);
    }
  }

  private async searchCinemeta(url: string, signal?: AbortSignal): Promise<any> {
    const timeout = AbortSignal.timeout(8000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await fetch(url, { signal: requestSignal });
    if (!response.ok) throw new Error(`Cinemeta ${response.status}`);
    return response.json();
  }

  public async getImdbId(id: string | number, type: ContentType | 'movie' | 'series' | 'anime'): Promise<string | undefined> {
    const rawStr = String(id).trim();
    if (rawStr.startsWith('tt')) return rawStr;
    const cleanId = rawStr.replace(/^tmdb-?/i, '');
    if (this.imdbCache.has(cleanId)) return this.imdbCache.get(cleanId);
    if (this.imdbCache.has(rawStr)) return this.imdbCache.get(rawStr);

    const isMovie = type === ContentType.MOVIE || type === 'movie';
    const endpoint = isMovie ? `/movie/${cleanId}/external_ids` : `/tv/${cleanId}/external_ids`;
    try {
      const data = await this.request(endpoint);
      const imdbId = data?.imdb_id;
      if (imdbId) {
        this.imdbCache.set(cleanId, imdbId);
        this.imdbCache.set(rawStr, imdbId);
        return imdbId;
      }
    } catch {
      // Ignora erro
    }
    return undefined;
  }

  public async findByImdb(imdbId: string, expectedType?: ContentType | 'movie' | 'series' | 'anime'): Promise<ContentItem | null> {
    try {
      const data = await this.request(`/find/${imdbId}?external_source=imdb_id`);
      const wantsSeries = expectedType === ContentType.SERIES || expectedType === 'series' || expectedType === 'anime';
      const wantsMovie = expectedType === ContentType.MOVIE || expectedType === 'movie';

      if (wantsSeries) {
        const tv = data.tv_results?.[0];
        if (tv) {
          const item = formatContentItem(tv, ContentType.SERIES);
          item.imdbId = imdbId;
          return item;
        }
        return null;
      }

      if (wantsMovie) {
        const movie = data.movie_results?.[0];
        if (movie) {
          const item = formatContentItem(movie, ContentType.MOVIE);
          item.imdbId = imdbId;
          return item;
        }
        return null;
      }

      const movie = data.movie_results?.[0];
      if (movie) {
        const item = formatContentItem(movie, ContentType.MOVIE);
        item.imdbId = imdbId;
        return item;
      }
      const tv = data.tv_results?.[0];
      if (tv) {
        const item = formatContentItem(tv, ContentType.SERIES);
        item.imdbId = imdbId;
        return item;
      }
    } catch {
      // Ignora erro
    }
    return null;
  }

  public async getCinemetaMeta(type: 'movie' | 'series', imdbId: string, timeoutMs = 8000): Promise<CinemetaMetaItem | null> {
    try {
      const res = await fetch(`${CINEMETA_BASE_URL}/meta/${type}/${imdbId}.json`, {
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (res.ok) {
        const data = await res.json();
        return data.meta || null;
      }
    } catch {
      // Ignora erro
    }
    return null;
  }

  public async getCinemetaCatalog(type: 'movie' | 'series', genre?: string, skip?: number, timeoutMs = 8000, strict = false): Promise<ContentItem[]> {
    try {
      let url = `${CINEMETA_BASE_URL}/catalog/${type}/top`;
      const extras: string[] = [];
      if (genre) extras.push(`genre=${encodeURIComponent(genre)}`);
      if (skip) extras.push(`skip=${skip}`);
      if (extras.length > 0) url += `/${extras.join('&')}`;
      url += '.json';

      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (strict && !res.ok && (res.status === 408 || res.status === 429 || res.status >= 500)) throw new Error(`Cinemeta ${res.status}`);
      if (res.ok) {
        const data = await res.json();
        return (data.metas || []).map((m: CinemetaMetaItem) => formatCinemetaItem(m));
      }
    } catch (error) {
      if (strict) throw error;
    }
    return [];
  }

  public async getTrending(): Promise<ContentItem[]> {
    const data = await this.request('/trending/all/day');
    return (data.results || []).map((r: TMDBRawItem) => formatContentItem(r));
  }

  public async getPopularMovies(page = 1): Promise<ContentItem[]> {
    const data = await this.getPopularMoviesWithMeta(page);
    return data.items;
  }

  public async getPopularMoviesWithMeta(page = 1): Promise<{ items: ContentItem[], total: number }> {
    const data = await this.request(`/movie/popular?page=${page}`);
    return {
      items: (data.results || []).map((r: TMDBRawItem) => formatContentItem(r, ContentType.MOVIE)),
      total: data.total_results || 20000
    };
  }

  public async getPopularSeries(page = 1): Promise<ContentItem[]> {
    const data = await this.getPopularSeriesWithMeta(page);
    return data.items;
  }

  public async getPopularSeriesWithMeta(page = 1): Promise<{ items: ContentItem[], total: number }> {
    const data = await this.request(`/tv/popular?page=${page}`);
    return {
      items: (data.results || []).map((r: TMDBRawItem) => formatContentItem(r, ContentType.SERIES)),
      total: data.total_results || 20000
    };
  }

  public async getOnTheAirSeriesWithMeta(page = 1): Promise<{ items: ContentItem[], total: number }> {
    const data = await this.request(`/tv/on_the_air?page=${page}`);
    return {
      items: (data.results || []).map((r: TMDBRawItem) => formatContentItem(r, ContentType.SERIES)),
      total: data.total_results || 20000
    };
  }

  public async getRecentSeriesWithMeta(page = 1): Promise<{ items: ContentItem[], total: number }> {
    const today = new Date().toISOString().slice(0, 10);
    const lastMonth = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const data = await this.request(
      `/discover/tv?sort_by=first_air_date.desc&first_air_date.lte=${today}&first_air_date.gte=${lastMonth}&page=${page}`
    );
    return {
      items: (data.results || []).map((r: TMDBRawItem) => formatContentItem(r, ContentType.SERIES)),
      total: data.total_results || 20000
    };
  }

  public async getTopRatedMovies(page = 1): Promise<ContentItem[]> {
    const data = await this.request(`/movie/top_rated?page=${page}`);
    return (data.results || []).map((r: TMDBRawItem) => formatContentItem(r, ContentType.MOVIE));
  }

  public async getNowPlayingMovies(page = 1): Promise<ContentItem[]> {
    const data = await this.request(`/movie/now_playing?page=${page}`);
    return (data.results || []).map((r: TMDBRawItem) => formatContentItem(r, ContentType.MOVIE));
  }

  public async getAnimes(page = 1, genreId?: number): Promise<ContentItem[]> {
    const data = await this.getAnimesWithMeta(page, genreId);
    return data.items;
  }

  public async getAnimesWithMeta(page = 1, genreId?: number): Promise<{ items: ContentItem[], total: number }> {
    const genreParam = genreId ? `&with_genres=16,${genreId}` : '&with_genres=16';
    const data = await this.request(
      `/discover/tv?sort_by=popularity.desc&with_original_language=ja&page=${page}${genreParam}`
    );
    return {
      items: (data.results || []).map((r: TMDBRawItem) => formatContentItem(r, ContentType.ANIME)),
      total: data.total_results || 5474
    };
  }

  public async getAnimeMovies(page = 1, genreId?: number): Promise<ContentItem[]> {
    const data = await this.getAnimeMoviesWithMeta(page, genreId);
    return data.items;
  }

  public async getAnimeMoviesWithMeta(page = 1, genreId?: number): Promise<{ items: ContentItem[], total: number }> {
    const genreParam = genreId ? `&with_genres=16,${genreId}` : '&with_genres=16';
    const data = await this.request(
      `/discover/movie?sort_by=popularity.desc&with_original_language=ja&page=${page}${genreParam}`
    );
    return {
      items: (data.results || []).map((r: TMDBRawItem) => formatContentItem(r, ContentType.ANIME)),
      total: data.total_results || 6020
    };
  }

  public async getDiscoverMovies(page = 1, genreId?: number, sortBy = 'popularity.desc'): Promise<ContentItem[]> {
    const data = await this.getDiscoverMoviesWithMeta(page, genreId, sortBy);
    return data.items;
  }

  public async getDiscoverMoviesWithMeta(page = 1, genreId?: number, sortBy = 'popularity.desc'): Promise<{ items: ContentItem[], total: number }> {
    const genreParam = genreId ? `&with_genres=${genreId}` : '';
    const data = await this.request(
      `/discover/movie?sort_by=${sortBy}&page=${page}${genreParam}`
    );
    return {
      items: (data.results || []).map((r: TMDBRawItem) => formatContentItem(r, ContentType.MOVIE)),
      total: data.total_results || 20000
    };
  }

  public async getDiscoverSeries(page = 1, genreId?: number, sortBy = 'popularity.desc'): Promise<ContentItem[]> {
    const data = await this.getDiscoverSeriesWithMeta(page, genreId, sortBy);
    return data.items;
  }

  public async getDiscoverSeriesWithMeta(page = 1, genreId?: number, sortBy = 'popularity.desc'): Promise<{ items: ContentItem[], total: number }> {
    const genreParam = genreId ? `&with_genres=${genreId}` : '';
    const data = await this.request(
      `/discover/tv?sort_by=${sortBy}&page=${page}${genreParam}`
    );
    return {
      items: (data.results || []).map((r: TMDBRawItem) => formatContentItem(r, ContentType.SERIES)),
      total: data.total_results || 20000
    };
  }

  public async searchMulti(
    query: string, 
    signal?: AbortSignal,
    onPartialResults?: (items: ContentItem[]) => void
  ): Promise<ContentItem[]> {
    if (!query || !query.trim()) return [];
    const trimmed = query.trim();

    // 1. Busca direta por IMDb ID (ex: tt1431045)
    if (/^tt\d+$/i.test(trimmed)) {
      const fromTmdb = await this.findByImdb(trimmed);
      if (fromTmdb) return [fromTmdb];

      const [cineMovie, cineSeries] = await Promise.all([
        this.getCinemetaMeta('movie', trimmed),
        this.getCinemetaMeta('series', trimmed)
      ]);
      const cine = cineMovie || cineSeries;
      if (cine) return [formatCinemetaItem(cine)];
    }

    const normalized = encodeURIComponent(trimmed);

    // 2. Busca Híbrida Não-Bloqueante: TMDB (PT-BR) + Cinemeta Filmes + Cinemeta Séries em paralelo
    const tmdbPromise = this.request(`/search/multi?query=${normalized}`, 5000, signal);
    const cineMoviePromise = this.searchCinemeta(`${CINEMETA_BASE_URL}/catalog/movie/top/search=${normalized}.json`, signal);
    const cineSeriesPromise = this.searchCinemeta(`${CINEMETA_BASE_URL}/catalog/series/top/search=${normalized}.json`, signal);

    // Emissão rápida de resultados parciais assim que o TMDB responder (geralmente < 200ms)
    if (onPartialResults) {
      tmdbPromise.then(res => {
        if (res?.results && Array.isArray(res.results)) {
          const partial = res.results
            .filter((r: any) => r.media_type === 'movie' || r.media_type === 'tv')
            .map((r: any) => formatContentItem(r));
          if (partial.length > 0) {
            onPartialResults(partial);
          }
        }
      }).catch(() => {});
    }

    const [tmdbRes, cineMovieRes, cineSeriesRes] = await Promise.allSettled([
      tmdbPromise,
      cineMoviePromise,
      cineSeriesPromise
    ]);

    const results: ContentItem[] = [];
    const seenIds = new Set<string>();

    // Adiciona resultados do TMDB (prioridade para títulos e sinopses em PT-BR)
    if (tmdbRes.status === 'fulfilled' && tmdbRes.value?.results) {
      const valid = tmdbRes.value.results.filter((r: any) => r.media_type === 'movie' || r.media_type === 'tv');
      for (const r of valid) {
        const item = formatContentItem(r);
        results.push(item);
        seenIds.add(item.id);
        if (item.tmdbId) seenIds.add(item.tmdbId);
      }
    }

    // Adiciona filmes do Cinemeta Stremio Oficial não encontrados no TMDB
    if (cineMovieRes.status === 'fulfilled' && cineMovieRes.value?.metas) {
      for (const m of cineMovieRes.value.metas) {
        const cineItem = formatCinemetaItem(m);
        const normTitle = cineItem.title.toLowerCase().trim();
        const hasImdb = cineItem.imdbId && seenIds.has(cineItem.imdbId);
        const existing = results.find(it => sameCatalogWork(it, cineItem));
        const hasTmdb = Boolean(existing && cineItem.tmdbId && existing.tmdbId === cineItem.tmdbId);
        const hasTitle = Boolean(existing && existing.title.toLowerCase().trim() === normTitle);

        if (!hasImdb && !hasTmdb && !hasTitle) {
          results.push(cineItem);
          seenIds.add(cineItem.id);
          if (cineItem.imdbId) seenIds.add(cineItem.imdbId);
        } else if (cineItem.imdbId) {
          if (existing && !existing.imdbId) {
            existing.imdbId = cineItem.imdbId;
          }
        }
      }
    }

    // Adiciona séries do Cinemeta Stremio Oficial não encontradas no TMDB
    if (cineSeriesRes.status === 'fulfilled' && cineSeriesRes.value?.metas) {
      for (const m of cineSeriesRes.value.metas) {
        const cineItem = formatCinemetaItem(m);
        const normTitle = cineItem.title.toLowerCase().trim();
        const hasImdb = cineItem.imdbId && seenIds.has(cineItem.imdbId);
        const existing = results.find(it => sameCatalogWork(it, cineItem));
        const hasTmdb = Boolean(existing && cineItem.tmdbId && existing.tmdbId === cineItem.tmdbId);
        const hasTitle = Boolean(existing && existing.title.toLowerCase().trim() === normTitle);

        if (!hasImdb && !hasTmdb && !hasTitle) {
          results.push(cineItem);
          seenIds.add(cineItem.id);
          if (cineItem.imdbId) seenIds.add(cineItem.imdbId);
        } else if (cineItem.imdbId) {
          if (existing && !existing.imdbId) {
            existing.imdbId = cineItem.imdbId;
          }
        }
      }
    }

    return results;
  }

  public async searchMovies(
    query: string, 
    signal?: AbortSignal,
    onPartialResults?: (items: ContentItem[]) => void
  ): Promise<ContentItem[]> {
    if (!query || !query.trim()) return [];
    const trimmed = query.trim();
    if (/^tt\d+$/i.test(trimmed)) {
      const fromTmdb = await this.findByImdb(trimmed);
      if (fromTmdb && fromTmdb.type === ContentType.MOVIE && !fromTmdb.genres?.includes('Anime')) return [fromTmdb];
      const cine = await this.getCinemetaMeta('movie', trimmed);
      if (cine) {
        const item = formatCinemetaItem(cine);
        if (item.type === ContentType.MOVIE && !item.genres?.includes('Anime')) return [item];
      }
      return [];
    }

    const normalized = encodeURIComponent(trimmed);
    const tmdbPromise = this.request(`/search/movie?query=${normalized}`, 5000, signal);
    const cinePromise = this.searchCinemeta(`${CINEMETA_BASE_URL}/catalog/movie/top/search=${normalized}.json`, signal);

    if (onPartialResults) {
      tmdbPromise.then(res => {
        if (res?.results && Array.isArray(res.results)) {
          const partial = res.results.map((r: any) => {
            const isAnime = r.original_language === 'ja' && (r.genre_ids?.includes(16) || r.genres?.some((g: any) => g.id === 16));
            const item = formatContentItem(r, isAnime ? ContentType.ANIME : ContentType.MOVIE);
            item.mediaFormat = 'movie';
            return item;
          });
          if (partial.length > 0) onPartialResults(partial);
        }
      }).catch(() => {});
    }

    const [tmdbRes, cineMovieRes] = await Promise.allSettled([
      tmdbPromise,
      cinePromise
    ]);

    const results: ContentItem[] = [];
    const seenIds = new Set<string>();
    const seenTitles = new Set<string>();

    if (tmdbRes.status === 'fulfilled' && tmdbRes.value?.results) {
      for (const r of tmdbRes.value.results) {
        const isAnime = r.original_language === 'ja' && (r.genre_ids?.includes(16) || r.genres?.some((g: any) => g.id === 16));
        const item = formatContentItem(r, isAnime ? ContentType.ANIME : ContentType.MOVIE);
        item.mediaFormat = 'movie';

        const normTitle = item.title.toLowerCase().trim();
        results.push(item);
        seenIds.add(item.id);
        if (item.tmdbId) seenIds.add(item.tmdbId);
        seenTitles.add(normTitle);
      }
    }

    if (cineMovieRes.status === 'fulfilled' && cineMovieRes.value?.metas) {
      for (const m of cineMovieRes.value.metas) {
        const cineItem = formatCinemetaItem(m);
        cineItem.mediaFormat = 'movie';
        const normTitle = cineItem.title.toLowerCase().trim();
        const existing = results.find(item => sameCatalogWork(item, cineItem));
        const hasImdb = Boolean(existing && cineItem.imdbId && seenIds.has(cineItem.imdbId));
        const hasTmdb = Boolean(existing && cineItem.tmdbId && seenIds.has(cineItem.tmdbId));
        const hasTitle = Boolean(existing);

        if (!hasImdb && !hasTmdb && !hasTitle) {
          results.push(cineItem);
          seenIds.add(cineItem.id);
          if (cineItem.imdbId) seenIds.add(cineItem.imdbId);
          seenTitles.add(normTitle);
        }
      }
    }

    return results;
  }

  public async searchSeries(
    query: string, 
    signal?: AbortSignal,
    onPartialResults?: (items: ContentItem[]) => void
  ): Promise<ContentItem[]> {
    if (!query || !query.trim()) return [];
    const trimmed = query.trim();
    if (/^tt\d+$/i.test(trimmed)) {
      const fromTmdb = await this.findByImdb(trimmed);
      if (fromTmdb && fromTmdb.type === ContentType.SERIES && !fromTmdb.genres?.includes('Anime')) return [fromTmdb];
      const cine = await this.getCinemetaMeta('series', trimmed);
      if (cine) {
        const item = formatCinemetaItem(cine);
        if (item.type === ContentType.SERIES && !item.genres?.includes('Anime')) return [item];
      }
      return [];
    }

    const normalized = encodeURIComponent(trimmed);
    const tmdbPromise = this.request(`/search/tv?query=${normalized}`, 5000, signal);
    const cinePromise = this.searchCinemeta(`${CINEMETA_BASE_URL}/catalog/series/top/search=${normalized}.json`, signal);

    if (onPartialResults) {
      tmdbPromise.then(res => {
        if (res?.results && Array.isArray(res.results)) {
          const partial = res.results
            .filter((r: any) => !(r.original_language === 'ja' && (r.genre_ids?.includes(16) || r.genres?.some((g: any) => g.id === 16))))
            .map((r: any) => {
              const item = formatContentItem(r, ContentType.SERIES);
              item.type = ContentType.SERIES;
              return item;
            })
            .filter((item: ContentItem) => item.type !== ContentType.ANIME && !item.genres?.includes('Anime'));
          if (partial.length > 0) onPartialResults(partial);
        }
      }).catch(() => {});
    }

    const [tmdbRes, cineSeriesRes] = await Promise.allSettled([
      tmdbPromise,
      cinePromise
    ]);

    const results: ContentItem[] = [];
    const seenIds = new Set<string>();
    const seenTitles = new Set<string>();

    if (tmdbRes.status === 'fulfilled' && tmdbRes.value?.results) {
      for (const r of tmdbRes.value.results) {
        const isAnime = r.original_language === 'ja' && (r.genre_ids?.includes(16) || r.genres?.some((g: any) => g.id === 16));
        if (isAnime) continue;

        const item = formatContentItem(r, ContentType.SERIES);
        if (item.type === ContentType.ANIME || item.genres?.includes('Anime')) continue;

        item.type = ContentType.SERIES;
        const normTitle = item.title.toLowerCase().trim();
        results.push(item);
        seenIds.add(item.id);
        if (item.tmdbId) seenIds.add(item.tmdbId);
        seenTitles.add(normTitle);
      }
    }

    if (cineSeriesRes.status === 'fulfilled' && cineSeriesRes.value?.metas) {
      for (const m of cineSeriesRes.value.metas) {
        const cineItem = formatCinemetaItem(m);
        if (cineItem.type === ContentType.ANIME || cineItem.genres?.includes('Anime')) continue;
        cineItem.type = ContentType.SERIES;
        const normTitle = cineItem.title.toLowerCase().trim();
        const existing = results.find(item => sameCatalogWork(item, cineItem));
        const hasImdb = Boolean(existing && cineItem.imdbId && seenIds.has(cineItem.imdbId));
        const hasTmdb = Boolean(existing && cineItem.tmdbId && seenIds.has(cineItem.tmdbId));
        const hasTitle = Boolean(existing);

        if (!hasImdb && !hasTmdb && !hasTitle) {
          results.push(cineItem);
          seenIds.add(cineItem.id);
          if (cineItem.imdbId) seenIds.add(cineItem.imdbId);
          seenTitles.add(normTitle);
        }
      }
    }

    return results;
  }

  public async searchAnimes(
    query: string, 
    signal?: AbortSignal,
    onPartialResults?: (items: ContentItem[]) => void
  ): Promise<ContentItem[]> {
    if (!query || !query.trim()) return [];
    const trimmed = query.trim();
    if (/^tt\d+$/i.test(trimmed)) {
      const fromTmdb = await this.findByImdb(trimmed);
      if (fromTmdb && (fromTmdb.type === ContentType.ANIME || fromTmdb.genres?.includes('Anime'))) return [fromTmdb];
      return [];
    }

    const normalized = encodeURIComponent(trimmed);
    const tmdbTvPromise = this.request(`/search/tv?query=${normalized}`, 5000, signal);
    const tmdbMoviePromise = this.request(`/search/movie?query=${normalized}`, 5000, signal);
    const cinePromise = this.searchCinemeta(`${CINEMETA_BASE_URL}/catalog/series/top/search=${normalized}.json`, signal);

    if (onPartialResults) {
      Promise.race([tmdbTvPromise, tmdbMoviePromise]).then(res => {
        if (res?.results && Array.isArray(res.results)) {
          const partial = res.results.map((r: any) => formatContentItem(r, ContentType.ANIME));
          if (partial.length > 0) onPartialResults(partial);
        }
      }).catch(() => {});
    }

    const [tmdbTvRes, tmdbMovieRes, cineSeriesRes] = await Promise.allSettled([
      tmdbTvPromise,
      tmdbMoviePromise,
      cinePromise
    ]);

    const results: ContentItem[] = [];
    const seenIds = new Set<string>();
    const seenTitles = new Set<string>();

    const checkAndAdd = (item: ContentItem, raw?: any) => {
      const isJa = raw?.original_language === 'ja';
      const hasAnimationGenre = raw?.genre_ids?.includes(16) || raw?.genres?.some((g: any) => g.id === 16) || item.genres?.includes('Animação') || item.genres?.includes('Animation');
      const isExplicitAnime = item.type === ContentType.ANIME || item.genres?.includes('Anime');

      const isAnime = isExplicitAnime || (isJa && hasAnimationGenre);
      if (!isAnime) return;

      const normTitle = item.title.toLowerCase().trim();
      if (seenIds.has(item.id) || (item.tmdbId && seenIds.has(item.tmdbId)) || seenTitles.has(normTitle)) {
        return;
      }

      item.type = ContentType.ANIME;
      if (!item.genres?.includes('Anime')) {
        item.genres = ['Anime', ...(item.genres || [])];
      }

      results.push(item);
      seenIds.add(item.id);
      if (item.tmdbId) seenIds.add(item.tmdbId);
      if (item.imdbId) seenIds.add(item.imdbId);
      seenTitles.add(normTitle);
    };

    if (tmdbTvRes.status === 'fulfilled' && tmdbTvRes.value?.results) {
      for (const r of tmdbTvRes.value.results) {
        checkAndAdd(formatContentItem(r, ContentType.ANIME), r);
      }
    }

    if (tmdbMovieRes.status === 'fulfilled' && tmdbMovieRes.value?.results) {
      for (const r of tmdbMovieRes.value.results) {
        checkAndAdd(formatContentItem(r, ContentType.ANIME), r);
      }
    }

    if (cineSeriesRes.status === 'fulfilled' && cineSeriesRes.value?.metas) {
      for (const m of cineSeriesRes.value.metas) {
        const item = formatCinemetaItem(m);
        if (item.type === ContentType.ANIME || item.genres?.includes('Anime')) {
          checkAndAdd(item);
        }
      }
    }

    return results;
  }

  public async getDetails(id: string | number, type: ContentType, mediaFormat?: 'movie' | 'series'): Promise<{
    item: ContentItem;
    imdbId?: string;
    seasonsCount?: number;
    seasons?: Array<{ season_number: number; air_date?: string; episode_count?: number }>;
    cast?: string[];
    director?: string;
    similar?: ContentItem[];
  }> {
    const isMovie = mediaFormat === 'movie' || (mediaFormat !== 'series' && type === ContentType.MOVIE);
    const path = isMovie ? `/movie/${id}` : `/tv/${id}`;
    const appendFields = isMovie
      ? 'credits,external_ids,recommendations,similar,alternative_titles,translations'
      : 'credits,external_ids,recommendations,similar,alternative_titles,translations,episode_groups';
    const data = await this.request(`${path}?append_to_response=${appendFields}`);

    const altTitles: string[] = [];
    if (data.alternative_titles) {
      const list = isMovie ? data.alternative_titles.titles : data.alternative_titles.results;
      if (Array.isArray(list)) {
        list.forEach((entry: any) => {
          if (entry && typeof entry.title === 'string' && entry.title.trim().length >= 2) {
            altTitles.push(entry.title.trim());
          }
        });
      }
    }
    if (data.translations?.translations && Array.isArray(data.translations.translations)) {
      data.translations.translations.forEach((tr: any) => {
        const trTitle = tr?.data?.name || tr?.data?.title;
        if (typeof trTitle === 'string' && trTitle.trim().length >= 2) {
          altTitles.push(trTitle.trim());
        }
      });
    }

    const cleanIdForEra = String(id).trim().replace(/^tmdb-?/i, '');
    const canonicalAnime = !isMovie
      ? resolveCanonicalAnimeEntry({
          tmdbId: cleanIdForEra,
          imdbId: data.external_ids?.imdb_id,
          title: data.name || data.title,
          originalTitle: data.original_name || data.original_title,
          type,
          mediaFormat
        })
      : null;

    if (canonicalAnime?.aliases) {
      canonicalAnime.aliases.forEach(a => altTitles.push(a));
    }

    const uniqueAltTitles = Array.from(new Set(altTitles));
    data.alternateTitles = uniqueAltTitles;
    data.knownAliases = uniqueAltTitles;
    if (data.homepage) data.homepage = data.homepage;
    if (Array.isArray(data.networks)) data.networks = data.networks;

    const formatted = formatContentItem(data, type);
    const imdbId = data.external_ids?.imdb_id || canonicalAnime?.imdbId;
    if (imdbId) {
      formatted.imdbId = imdbId;
      this.imdbCache.set(String(id), imdbId);
      this.imdbCache.set(cleanIdForEra, imdbId);
    }
    if (canonicalAnime?.kitsuId) {
      formatted.kitsuId = canonicalAnime.kitsuId;
    }

    const cast = (data.credits?.cast || []).slice(0, 5).map((c: any) => c.name);
    formatted.cast = cast;

    if (isMovie) {
      const dir = (data.credits?.crew || []).find((c: any) => c.job === 'Director');
      if (dir) formatted.director = dir.name;
    } else {
      const creators = (data.created_by || []).map((c: any) => c.name).join(', ');
      if (creators) formatted.director = creators;
    }

    let seasonsCount = data.number_of_seasons || data.seasons?.length || 1;
    let seasons = Array.isArray(data.seasons) ? [...data.seasons] : undefined;

    // Normalização sistêmica de temporadas achatadas no TMDB (ex: animes com Episode Group tipo 6 "Seasons",
    // como Diários de uma Apotecária TMDB 220542, Solo Leveling 127532, Frieren 209867, Dandadan 240411)
    let usedFlattenedNormalization = false;
    if (!isMovie && (shouldUseTmdbEpisodeGroupSplitting(data) || isKnownFlattenedTmdbShow(cleanIdForEra))) {
      const normalizedSeasons = await this.resolveNormalizedTvSeasons(cleanIdForEra, data);
      if (normalizedSeasons && normalizedSeasons.seasons.length > 0) {
        seasons = normalizedSeasons.seasons;
        seasonsCount = normalizedSeasons.seasons.length;
        formatted.seasonsCount = seasonsCount;
        usedFlattenedNormalization = true;
      }
    }

    // Registra dinamicamente os limites reais de episódios por temporada para TODAS as séries/animes multi-temporadas,
    // permitindo que a continuidade (ex: S01E07 concluído -> S02E01) funcione sistemicamente sem hardcoding.
    if (!isMovie && !usedFlattenedNormalization && Array.isArray(seasons) && seasons.length > 0 && /^\d+$/.test(cleanIdForEra)) {
      const regularRanges = seasons
        .filter((s: any) => Number.isInteger(Number(s?.season_number)) && Number(s.season_number) > 0 && Number(s?.episode_count) > 0)
        .map((s: any) => ({
          seasonNumber: Number(s.season_number),
          episodeCount: Number(s.episode_count),
          airDate: typeof s.air_date === 'string' ? s.air_date : undefined
        }));
      if (regularRanges.length > 0) {
        recordDynamicSeasonStructure(cleanIdForEra, regularRanges, imdbId);
      }
    }

    // Resolução Canônica para Séries de Múltiplas Eras (Doctor Who Moderno)
    if (cleanIdForEra === DOCTOR_WHO_CANONICAL.MODERN_2005.tmdbId || formatted.imdbId === DOCTOR_WHO_CANONICAL.MODERN_2005.imdbId) {
      seasonsCount = Math.max(seasonsCount, DOCTOR_WHO_CANONICAL.MODERN_2005.presentationSeasonsCount);
      formatted.seasonsCount = seasonsCount;
      if (seasons) {
        if (!seasons.some((s: any) => s.season_number === 14)) {
          seasons.push({ season_number: 14, episode_count: 8, name: 'Temporada 14 (2024)', air_date: '2024-05-11' } as any);
        }
        if (!seasons.some((s: any) => s.season_number === 15)) {
          seasons.push({ season_number: 15, episode_count: 8, name: 'Temporada 15 (2025)', air_date: '2025-05-01' } as any);
        }
      } else {
        seasons = Array.from({ length: seasonsCount }, (_, i) => ({ season_number: i + 1, episode_count: 8 }));
      }
    }
    const similarRaw = data.recommendations?.results || data.similar?.results || [];
    const similar = similarRaw.slice(0, 9).map((r: TMDBRawItem) => formatContentItem(r, type));

    return {
      item: formatted,
      imdbId,
      seasonsCount,
      seasons,
      cast,
      director: formatted.director,
      similar
    };
  }

  public async getAlternativeTitles(
    id: string | number,
    type: 'movie' | 'series' | 'anime' = 'series',
    signal?: AbortSignal
  ): Promise<string[]> {
    const rawStr = String(id || '').trim();
    if (!rawStr) return [];

    let cleanId = rawStr.replace(/^tmdb-?/i, '');
    if (cleanId.startsWith('tt')) {
      const found = await this.findByImdb(cleanId, type);
      if (found?.tmdbId) {
        cleanId = String(found.tmdbId).replace(/^tmdb-?/i, '');
      } else {
        return [];
      }
    }

    if (!/^\d+$/.test(cleanId)) return [];

    const cacheKey = `${type}:${cleanId}`;
    if (this.alternativeTitlesCache.has(cacheKey)) {
      return this.alternativeTitlesCache.get(cacheKey)!;
    }

    try {
      const isMovie = type === 'movie';
      const path = isMovie ? `/movie/${cleanId}` : `/tv/${cleanId}`;
      const data = await this.request(`${path}?append_to_response=alternative_titles,translations`, 4500, signal);
      const titles: string[] = [];
      if (data.alternative_titles) {
        const list = isMovie ? data.alternative_titles.titles : data.alternative_titles.results;
        if (Array.isArray(list)) {
          list.forEach((entry: any) => {
            if (entry && typeof entry.title === 'string' && entry.title.trim().length >= 2) {
              titles.push(entry.title.trim());
            }
          });
        }
      }
      if (data.translations?.translations && Array.isArray(data.translations.translations)) {
        data.translations.translations.forEach((tr: any) => {
          const trTitle = tr?.data?.name || tr?.data?.title;
          if (typeof trTitle === 'string' && trTitle.trim().length >= 2) {
            titles.push(trTitle.trim());
          }
        });
      }
      const unique = Array.from(new Set(titles));
      this.alternativeTitlesCache.set(cacheKey, unique);
      return unique;
    } catch {
      return [];
    }
  }

  public async getDetailsByImdb(imdbId: string, type: ContentType, mediaFormat?: 'movie' | 'series'): Promise<{
    item: ContentItem;
    imdbId?: string;
    seasonsCount?: number;
    seasons?: Array<{ season_number: number; air_date?: string; episode_count?: number }>;
    cast?: string[];
    director?: string;
    similar?: ContentItem[];
  }> {
    // 1. Tentar encontrar no TMDB para obter metadados em português
    const fromTmdb = await this.findByImdb(imdbId);
    if (fromTmdb?.tmdbId) {
      return this.getDetails(fromTmdb.tmdbId, type, mediaFormat || fromTmdb.mediaFormat);
    }

    // 2. Fallback completo para o Cinemeta Stremio Oficial (normalizado: exclui Season 0, preserva air_date e evita lacunas artificiais)
    const stremioType = mediaFormat === 'movie' || (mediaFormat !== 'series' && type === ContentType.MOVIE) ? 'movie' : 'series';
    const cineMeta = await this.getCinemetaMeta(stremioType, imdbId);
    if (cineMeta) {
      const formatted = formatCinemetaItem(cineMeta);
      const cast = Array.isArray(cineMeta.cast) ? cineMeta.cast : (cineMeta.cast ? [cineMeta.cast] : []);
      const director = Array.isArray(cineMeta.director) ? cineMeta.director.join(', ') : cineMeta.director;
      const normalizedCine = Array.isArray(cineMeta.videos) && cineMeta.videos.length > 0
        ? normalizeCinemetaVideosToSeasons(imdbId, cineMeta.videos, { imdbId })
        : null;
      const seasons = normalizedCine?.seasons && normalizedCine.seasons.length > 0
        ? normalizedCine.seasons
        : [{ season_number: 1, episode_count: 1 }];
      const seasonsCount = seasons.length;
      return {
        item: formatted,
        imdbId,
        seasonsCount,
        seasons,
        cast,
        director,
        similar: []
      };
    }

    return {
      item: {
        id: imdbId,
        imdbId,
        title: imdbId,
        type,
        rating: 8.0,
        year: 2024,
        image: '',
        backdrop: '',
        description: 'Detalhes sincronizados com o catálogo oficial do Stremio.',
        genres: ['Geral']
      },
      imdbId,
      seasonsCount: 1,
      seasons: [{ season_number: 1, episode_count: 1 }],
      cast: [],
      similar: []
    };
  }

  public async getSeasonEpisodes(tvId: string | number, seasonNumber: number): Promise<{
    id: string;
    season?: number;
    number: number;
    absoluteNumber?: number;
    title: string;
    description: string;
    image: string;
    stillPath?: string;
    airDate?: string;
    releaseDate?: string;
  }[]> {
    const cleanId = String(tvId).trim().replace(/^tmdb-?/i, '');
    const cacheKey = `${cleanId}_s${seasonNumber}`;

    // 1. Consulta em cache (TTL adaptativo: 30min para temporadas em exibição, 24h para concluídas)
    const cached = this.seasonEpisodesCache.get(cacheKey);
    const now = Date.now();
    const cachedTtl = cached?.ttlMs ?? TMDBClientService.COMPLETED_SEASON_CACHE_TTL_MS;
    if (cached && (now - cached.timestamp < cachedTtl) && cached.eps.length > 0) {
      return cached.eps;
    }

    // 2. Reutilização de requisição em andamento
    if (this.inFlightSeasonEpisodes.has(cacheKey)) {
      return this.inFlightSeasonEpisodes.get(cacheKey)!;
    }

    const fetchPromise = (async () => {
      try {
        // Interceptação sistêmica para séries/animes com temporadas achatadas no TMDB (Episode Group type 6 "Seasons")
        if (this.normalizedSeasonsCache.has(cleanId) || isKnownFlattenedTmdbShow(cleanId)) {
          const normalized = await this.resolveNormalizedTvSeasons(cleanId);
          if (normalized) {
            const seasonEps = normalized.episodesBySeason[seasonNumber] || [];
            if (seasonEps.length > 0) {
              const ttlMs = normalized.hasOngoingOrFutureEpisodes
                ? TMDBClientService.ONGOING_SEASON_CACHE_TTL_MS
                : TMDBClientService.COMPLETED_SEASON_CACHE_TTL_MS;
              this.seasonEpisodesCache.set(cacheKey, { eps: seasonEps, timestamp: Date.now(), ttlMs });
              return seasonEps;
            }
            // Temporada não existe na estrutura normalizada — nunca cair na Season 1 achatada!
            return [];
          }
        }

        // Interceptação canônica para Doctor Who: Modern Continuity Temporadas 14 e 15 (TMDB 239770)
        if (cleanId === DOCTOR_WHO_CANONICAL.MODERN_2005.tmdbId && seasonNumber >= 14) {
          const prodMapping = seriesSeasonMappingService.mapPresentationToProductionSeason(seasonNumber);
          try {
            const prodData = await this.request(`/tv/${prodMapping.targetTmdbId}/season/${prodMapping.targetSeason}`, 9000);
            if (prodData && Array.isArray(prodData.episodes) && prodData.episodes.length > 0) {
              const mapped = prodData.episodes.map((ep: any) => ({
                id: `ep-${cleanId}-${seasonNumber}-${ep.episode_number}`,
                season: seasonNumber,
                number: ep.episode_number,
                title: ep.name || `Episódio ${ep.episode_number}`,
                description: ep.overview || 'Sinopse oficial deste episódio não informada.',
                image: ep.still_path ? `${TMDB_IMAGE_BASE}${ep.still_path}` : '',
                stillPath: ep.still_path,
                airDate: ep.air_date,
                releaseDate: ep.air_date
              }));
              this.seasonEpisodesCache.set(cacheKey, { eps: mapped, timestamp: Date.now() });
              return mapped;
            }
          } catch (e) {
            console.warn(`[TMDB] Erro ao carregar temporada ${seasonNumber} mapeada de Doctor Who:`, e);
          }

          const fallbackEps = seriesSeasonMappingService.getVerifiedSeasonEpisodes(seasonNumber);
          if (fallbackEps.length > 0) {
            const mapped = fallbackEps.map(ep => ({
              id: ep.id,
              season: seasonNumber,
              number: ep.number,
              title: ep.title,
              description: ep.description,
              image: ep.image,
              airDate: ep.airDate,
              releaseDate: ep.releaseDate
            }));
            this.seasonEpisodesCache.set(cacheKey, { eps: mapped, timestamp: Date.now() });
            return mapped;
          }
        }

        const data = await this.request(`/tv/${cleanId}/season/${seasonNumber}`, 9000);
        const dedupedRawMap = new Map<number, any>();
        for (const ep of (data.episodes || [])) {
          const epNum = Number(ep?.episode_number);
          if (!Number.isInteger(epNum) || epNum <= 0) continue;
          const prev = dedupedRawMap.get(epNum);
          if (!prev) {
            dedupedRawMap.set(epNum, ep);
          } else {
            const scoreEp = (candidate: any) =>
              (candidate?.still_path ? 3 : 0) +
              (candidate?.overview && String(candidate.overview).trim().length > 10 ? 2 : 0) +
              (candidate?.name && String(candidate.name).trim().length > 0 ? 1 : 0) +
              (candidate?.air_date ? 1 : 0);
            if (scoreEp(ep) > scoreEp(prev)) {
              dedupedRawMap.set(epNum, ep);
            }
          }
        }
        const mapped = Array.from(dedupedRawMap.values())
          .sort((a: any, b: any) => Number(a.episode_number) - Number(b.episode_number))
          .map((ep: any) => ({
            id: `ep-${cleanId}-${seasonNumber}-${ep.episode_number}`,
            season: seasonNumber,
            number: Number(ep.episode_number),
            title: ep.name || `Episódio ${ep.episode_number}`,
            description: ep.overview || 'Sinopse oficial deste episódio não informada.',
            image: ep.still_path ? `${TMDB_IMAGE_BASE}${ep.still_path}` : '',
            stillPath: ep.still_path,
            airDate: ep.air_date,
            releaseDate: ep.air_date
          }));

        // Proteção sistêmica para qualquer anime não mapeado cuja Season 1 no TMDB venha achatada (> 24 eps)
        if (seasonNumber === 1 && mapped.length >= 25 && !this.nonFlattenedShows.has(cleanId)) {
          const normalized = await this.resolveNormalizedTvSeasons(cleanId);
          if (normalized && normalized.episodesBySeason[1]?.length) {
            return normalized.episodesBySeason[1];
          }
        }

        if (mapped.length > 0) {
          const todayStr = new Date().toISOString().slice(0, 10);
          const hasFuture = mapped.some((e: any) => !e.airDate || e.airDate > todayStr);
          const ttlMs = hasFuture
            ? TMDBClientService.ONGOING_SEASON_CACHE_TTL_MS
            : TMDBClientService.COMPLETED_SEASON_CACHE_TTL_MS;
          this.seasonEpisodesCache.set(cacheKey, { eps: mapped, timestamp: Date.now(), ttlMs });
          return mapped;
        }
        return [];
      } catch (err) {
        console.warn(`Erro ao carregar episódios da T${seasonNumber} (TMDB ID ${cleanId}):`, err);
        // Se Season >= 2 retornou 404 no TMDB, verifica se a obra possui Episode Group de temporadas
        if (seasonNumber >= 2 && !this.nonFlattenedShows.has(cleanId)) {
          const normalized = await this.resolveNormalizedTvSeasons(cleanId);
          if (normalized?.episodesBySeason[seasonNumber]?.length) {
            return normalized.episodesBySeason[seasonNumber];
          }
        }
        if (cleanId === DOCTOR_WHO_CANONICAL.MODERN_2005.tmdbId && seasonNumber >= 14) {
          const fallbackEps = seriesSeasonMappingService.getVerifiedSeasonEpisodes(seasonNumber);
          if (fallbackEps.length > 0) {
            const mapped = fallbackEps.map(ep => ({
              id: ep.id,
              season: seasonNumber,
              number: ep.number,
              title: ep.title,
              description: ep.description,
              image: ep.image,
              airDate: ep.airDate,
              releaseDate: ep.releaseDate
            }));
            this.seasonEpisodesCache.set(cacheKey, { eps: mapped, timestamp: Date.now() });
            return mapped;
          }
        }
        // Se houver cache prévio (mesmo antigo), preserva para não deixar o usuário sem episódios
        if (cached && cached.eps.length > 0) {
          return cached.eps;
        }
        // Fallback: tenta recuperar via Cinemeta normalizado se houver IMDb ID associado
        try {
          const imdbId = await this.getImdbId(cleanId, 'series');
          if (imdbId) {
            const cineMeta = await this.getCinemetaMeta('series', imdbId);
            if (cineMeta?.videos) {
              const normalizedCine = normalizeCinemetaVideosToSeasons(imdbId, cineMeta.videos, {
                tmdbId: cleanId,
                imdbId
              });
              const cineSeasonEps = normalizedCine?.episodesBySeason[seasonNumber];
              if (cineSeasonEps && cineSeasonEps.length > 0) {
                const ttlMs = normalizedCine?.hasOngoingOrFutureEpisodes
                  ? TMDBClientService.ONGOING_SEASON_CACHE_TTL_MS
                  : TMDBClientService.COMPLETED_SEASON_CACHE_TTL_MS;
                this.seasonEpisodesCache.set(cacheKey, { eps: cineSeasonEps, timestamp: Date.now(), ttlMs });
                return cineSeasonEps;
              }
            }
          }
        } catch {}
        return [];
      } finally {
        this.inFlightSeasonEpisodes.delete(cacheKey);
      }
    })();

    this.inFlightSeasonEpisodes.set(cacheKey, fetchPromise);
    return fetchPromise;
  }

  public async getSeasonEpisodesByImdb(imdbId: string, seasonNumber: number): Promise<{
    id: string;
    season?: number;
    number: number;
    absoluteNumber?: number;
    title: string;
    description: string;
    image: string;
    stillPath?: string;
    airDate?: string;
    releaseDate?: string;
  }[]> {
    // 1. Tenta achar ID TMDB correspondente
    const fromTmdb = await this.findByImdb(imdbId);
    if (fromTmdb?.tmdbId) {
      const eps = await this.getSeasonEpisodes(fromTmdb.tmdbId, seasonNumber);
      if (eps && eps.length > 0) return eps;
    }

    // 2. Fallback direto normalizado para o Cinemeta Stremio
    const cineMeta = await this.getCinemetaMeta('series', imdbId);
    if (cineMeta?.videos) {
      const normalizedCine = normalizeCinemetaVideosToSeasons(imdbId, cineMeta.videos, { imdbId });
      const seasonEps = normalizedCine?.episodesBySeason[seasonNumber];
      if (seasonEps && seasonEps.length > 0) {
        return seasonEps;
      }
    }

    return [];
  }

  /**
   * Pesquisa atores e atrizes pelo nome no TMDB (search/person)
   */
  public async searchPersons(query: string, signal?: AbortSignal): Promise<ActorPerson[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];

    try {
      const data = await this.request(`/search/person?query=${encodeURIComponent(trimmed)}&include_adult=false`, 8000, signal);
      const results: any[] = data?.results || [];

      return results
        .map((r: any): ActorPerson => {
          const profileImg = r.profile_path
            ? `${TMDB_IMAGE_BASE}${r.profile_path}`
            : 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=300';

          const knownForTitles = (r.known_for || [])
            .map((k: any) => k.title || k.name)
            .filter(Boolean);

          return {
            id: r.id,
            name: r.name,
            originalName: r.original_name,
            image: profileImg,
            profilePath: r.profile_path,
            knownForDepartment: r.known_for_department === 'Acting' ? 'Atuação' : (r.known_for_department || 'Atuação'),
            popularity: r.popularity || 0,
            knownForTitles
          };
        })
        .sort((a, b) => (b.popularity || 0) - (a.popularity || 0));
    } catch (err: any) {
      if (err?.name === 'AbortError' || signal?.aborted) return [];
      console.warn('[TMDBClient] Erro na busca de atores:', err);
      return [];
    }
  }

  /**
   * Obtém detalhes completos de um artista/ator pelo seu ID oficial do TMDB (person/{id})
   */
  public async getPersonDetails(personId: string | number, signal?: AbortSignal): Promise<ActorPerson | null> {
    const cleanId = String(personId).replace(/^tmdb-actor-?/i, '').trim();
    if (!cleanId) return null;

    try {
      const data = await this.request(`/person/${cleanId}`, 8000, signal);
      if (!data || !data.id) return null;

      const profileImg = data.profile_path
        ? `${TMDB_IMAGE_BASE}${data.profile_path}`
        : 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=300';

      return {
        id: data.id,
        name: data.name,
        originalName: data.also_known_as?.[0] || data.name,
        image: profileImg,
        profilePath: data.profile_path,
        knownForDepartment: data.known_for_department === 'Acting' ? 'Atuação' : (data.known_for_department || 'Atuação'),
        popularity: data.popularity || 0,
        biography: data.biography || '',
        birthday: data.birthday,
        deathday: data.deathday,
        placeOfBirth: data.place_of_birth
      };
    } catch (err) {
      console.warn(`[TMDBClient] Erro ao obter detalhes do artista ${personId}:`, err);
      return null;
    }
  }

  /**
   * Obtém os créditos completos de filmes e séries em que o artista atuou (person/{id}/combined_credits)
   */
  public async getPersonCombinedCredits(personId: string | number, signal?: AbortSignal): Promise<{ movies: ContentItem[]; series: ContentItem[]; all: ContentItem[] }> {
    const cleanId = String(personId).replace(/^tmdb-actor-?/i, '').trim();
    if (!cleanId) return { movies: [], series: [], all: [] };

    try {
      const data = await this.request(`/person/${cleanId}/combined_credits`, 10000, signal);
      const castRaw: any[] = data?.cast || [];

      const seenIds = new Set<string>();
      const all: ContentItem[] = [];
      const movies: ContentItem[] = [];
      const series: ContentItem[] = [];

      for (const r of castRaw) {
        if (!r.id || (!r.title && !r.name)) continue;
        const item = formatContentItem(r);
        
        // Evita duplicações dentro da filmografia
        if (seenIds.has(item.id)) continue;
        seenIds.add(item.id);

        all.push(item);
        if (item.mediaFormat === 'movie' || item.type === ContentType.MOVIE) {
          movies.push(item);
        } else {
          series.push(item);
        }
      }

      // Ordenação padrão inicial por relevância (vote_count / popularidade)
      const sortByRelevance = (arr: ContentItem[]) =>
        [...arr].sort((a, b) => ((b.rating || 0) * 10 + (b.year || 0) * 0.01) - ((a.rating || 0) * 10 + (a.year || 0) * 0.01));

      return {
        all: sortByRelevance(all),
        movies: sortByRelevance(movies),
        series: sortByRelevance(series)
      };
    } catch (err: any) {
      if (err?.name === 'AbortError' || signal?.aborted) return { movies: [], series: [], all: [] };
      console.warn(`[TMDBClient] Erro ao obter filmografia do artista ${personId}:`, err);
      return { movies: [], series: [], all: [] };
    }
  }

  /**
   * Obtém imagens oficiais completas (pôsteres e backdrops) em múltiplos idiomas
   */
  public async getImages(id: string | number, isMovie = true): Promise<{ posters: string[]; backdrops: string[] }> {
    try {
      const endpoint = isMovie ? `/movie/${id}/images` : `/tv/${id}/images`;
      const data = await this.request(`${endpoint}?include_image_language=pt,en,null,es,fr,it,de,ja`);
      const posters = (data?.posters || []).map((p: any) => `${TMDB_IMAGE_BASE}${p.file_path}`);
      const backdrops = (data?.backdrops || []).map((b: any) => `${TMDB_BACKDROP_BASE}${b.file_path}`);
      return { posters, backdrops };
    } catch {
      return { posters: [], backdrops: [] };
    }
  }
}

export const tmdbService = new TMDBClientService();
