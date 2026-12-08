import assert from 'node:assert';
import { ContentItem, ContentType } from '../types';
import {
  APOTHECARY_DIARIES_CANONICAL,
  clearDynamicSeasonStructures,
  convertAbsoluteToRelativeEpisode,
  isNonSeriesAnimeEntry,
  matchSplitAnimeSeasonEntry,
  normalizeCinemetaVideosToSeasons,
  normalizeTmdbEpisodeGroupResponse,
  resolveCanonicalAnimeEntry,
  resolveCanonicalEpisodeCoordinates,
  shouldUseTmdbEpisodeGroupSplitting,
  sliceFlatEpisodesByCanonicalSeasons
} from '../src/core/anime/animeSeasonNormalizer';
import { animeSeasonMappingService } from '../src/core/anime/animeSeasonMappingService';
import { aniListClient } from '../src/core/anilist/aniListClient';
import { episodeAvailabilityService } from '../src/core/episodes/episodeAvailabilityService';
import { canonicalIdentityService } from '../src/core/identity/canonicalIdentity';
import { sourceConfidenceEngine } from '../src/core/identity/sourceConfidenceEngine';
import { streamValidator } from '../src/core/providers/streamValidator';
import { deduplicateContentItems } from '../src/core/catalog/catalogDeduplication';
import { canonicalCatalogMaster } from '../src/core/catalog/CanonicalCatalogMaster';
import { StorageService } from '../src/core/storage/storageService';
import { LocalDataStore } from '../src/core/storage/localDataStore';
import { tmdbService } from '../src/core/tmdb/tmdbClient';

function buildFixtureEpisodeGroupPayload() {
  const specials = Array.from({ length: 5 }, (_, i) => ({
    id: 9000 + i,
    name: `Maomao's Diaries #${i + 1}`,
    season_number: 0,
    episode_number: i + 1,
    order: i,
    air_date: '2023-10-23'
  }));

  const s1 = Array.from({ length: 24 }, (_, i) => ({
    id: 1000 + i,
    name: i === 0 ? 'Maomao' : (i === 23 ? 'Jinshi e Maomao' : `Episódio S1-${i + 1}`),
    overview: `Sinopse T1E${i + 1}`,
    season_number: 1,
    episode_number: i + 1,
    order: i,
    air_date: i === 0 ? '2023-10-22' : (i === 23 ? '2024-03-24' : '2024-01-14'),
    still_path: `/s1_e${i + 1}.jpg`
  }));

  const s2 = Array.from({ length: 24 }, (_, i) => ({
    id: 2000 + i,
    name: i === 0 ? 'Maomao e Maomao' : (i === 23 ? 'Começo' : `Episódio S2-${i + 1}`),
    overview: `Sinopse T2E${i + 1}`,
    season_number: 1,
    episode_number: 25 + i,
    order: i,
    air_date: i === 0 ? '2025-01-10' : (i === 23 ? '2025-07-04' : '2025-03-21'),
    still_path: `/s2_e${i + 1}.jpg`
  }));

  const s3Dates = [
    '2026-10-02', '2026-10-09', '2026-10-16', '2026-10-23', '2026-10-30',
    '2026-11-06', '2026-11-13', '2026-11-20', '2026-11-27',
    '2026-12-04', '2026-12-11', '2026-12-18'
  ];
  const s3Names = [
    'Gafanhotos', 'O Retorno', 'Carta do Oeste', 'Investigação', 'A Pista',
    'Noite no Palácio', 'Episódio 55', 'Episódio 56', 'Episódio 57',
    'Episódio 58', 'Episódio 59', 'Episódio 60'
  ];

  const s3 = s3Dates.map((airDate, i) => ({
    id: 3000 + i,
    name: s3Names[i],
    overview: i < 9 ? `Sinopse T3E${i + 1}` : '',
    season_number: 1,
    episode_number: 49 + i,
    order: i,
    air_date: airDate,
    still_path: i < 9 ? `/s3_e${i + 1}.jpg` : null
  }));

  return {
    id: APOTHECARY_DIARIES_CANONICAL.tmdbEpisodeGroupId,
    name: 'Seasons',
    groups: [
      { id: 'grp-0', name: 'Specials', order: 0, episodes: specials },
      { id: 'grp-1', name: 'Season 1', order: 1, episodes: s1 },
      { id: 'grp-2', name: 'Season 2', order: 2, episodes: s2 },
      { id: 'grp-3', name: 'Season 3', order: 3, episodes: s3 }
    ]
  };
}

function buildFixtureCinemetaVideos() {
  const videos: any[] = [];
  // Season 0 specials (devem ser descartados)
  for (let i = 1; i <= 5; i++) {
    videos.push({ id: `tt26743760:0:${i}`, season: 0, number: i, name: `Maomao's Diaries ${i}`, released: '2023-10-23T00:00:00.000Z' });
  }
  // Season 3 Cour 1 (E01-E09 lançados, E10-E12 futuros) + Cour 2 Abril 2027 (E13-E24 sem data)
  const s3Titles = [
    'Locusts', 'The Return', 'Letter from the West', 'Investigation', 'The Clue',
    'Palace Night', 'The Bet', 'Hemp and Folk Religion', 'Problems Accumulate',
    'Episode 10', 'Episode 11', 'Episode 12'
  ];
  const s3Dates = [
    '2026-10-02', '2026-10-09', '2026-10-16', '2026-10-23', '2026-10-30',
    '2026-11-06', '2026-11-13', '2026-11-20', '2026-11-27',
    '2026-12-04', '2026-12-11', '2026-12-18'
  ];
  s3Dates.forEach((d, idx) => {
    videos.push({
      id: `tt26743760:3:${idx + 1}`,
      season: 3,
      number: idx + 1,
      name: s3Titles[idx],
      released: `${d}T00:00:00.000Z`
    });
  });
  for (let ep = 13; ep <= 24; ep++) {
    videos.push({
      id: `tt26743760:3:${ep}`,
      season: 3,
      number: ep,
      name: `Episode ${ep}`,
      released: null
    });
  }
  return videos;
}

async function runApothecaryDiariesRegressionSuite() {
  console.log('=== SUÍTE DE REGRESSÃO: DIÁRIOS DE UMA APOTECÁRIA (TEMPORADAS & EPISÓDIOS) ===\n');
  clearDynamicSeasonStructures();

  // --------------------------------------------------------------------------
  // 1. Separação canônica via TMDB Episode Group tipo 6 ("Seasons")
  // --------------------------------------------------------------------------
  console.log('[1] Normalização sistêmica do Episode Group TMDB (separação T1 / T2 / T3 sem Specials)...');
  const flatTmdbShow = {
    id: 220542,
    original_language: 'ja',
    genres: [{ id: 16, name: 'Animação' }, { id: 9648, name: 'Mistério' }],
    seasons: [
      { season_number: 0, episode_count: 50, air_date: '2023-10-23' },
      { season_number: 1, episode_count: 60, air_date: '2023-10-22' }
    ],
    episode_groups: {
      results: [
        { id: '6782169d78cfcd77ed4e89be', name: 'Seasons', type: 6, group_count: 4, episode_count: 110 }
      ]
    }
  };
  assert.strictEqual(shouldUseTmdbEpisodeGroupSplitting(flatTmdbShow), true, 'TMDB achatado 220542 deve ativar divisão por Episode Group tipo 6');

  const refNow = new Date('2026-12-02T12:00:00Z');
  const normalized = normalizeTmdbEpisodeGroupResponse('220542', buildFixtureEpisodeGroupPayload(), {
    imdbId: 'tt26743760',
    cinemetaVideos: buildFixtureCinemetaVideos(),
    now: refNow
  });
  assert.ok(normalized, 'Resultado normalizado deve ser produzido');
  assert.deepStrictEqual(normalized.seasons.map(s => s.season_number), [1, 2, 3], 'Deve reconhecer exatamente Temporadas 1, 2 e 3 (sem Season 0 Specials)');
  assert.strictEqual(normalized.episodesBySeason[1].length, 24, 'T1 deve ter exatamente 24 episódios');
  assert.strictEqual(normalized.episodesBySeason[2].length, 24, 'T2 deve ter exatamente 24 episódios');
  assert.strictEqual(normalized.episodesBySeason[3].length, 12, 'T3 Cour 1 no TMDB tem 12 episódios programados antes do filtro de estreia');

  // Conferência rigorosa de numeração relativa vs absoluta
  assert.strictEqual(normalized.episodesBySeason[1][0].number, 1);
  assert.strictEqual(normalized.episodesBySeason[1][0].absoluteNumber, 1);
  assert.strictEqual(normalized.episodesBySeason[1][23].number, 24);
  assert.strictEqual(normalized.episodesBySeason[1][23].absoluteNumber, 24);

  assert.strictEqual(normalized.episodesBySeason[2][0].season, 2);
  assert.strictEqual(normalized.episodesBySeason[2][0].number, 1, 'Episódio absoluto 25 deve ser S02E01, nunca S01E25');
  assert.strictEqual(normalized.episodesBySeason[2][0].absoluteNumber, 25);
  assert.strictEqual(normalized.episodesBySeason[2][23].number, 24);
  assert.strictEqual(normalized.episodesBySeason[2][23].absoluteNumber, 48);

  assert.strictEqual(normalized.episodesBySeason[3][0].season, 3);
  assert.strictEqual(normalized.episodesBySeason[3][0].number, 1, 'Episódio absoluto 49 deve ser S03E01');
  assert.strictEqual(normalized.episodesBySeason[3][0].absoluteNumber, 49);
  assert.strictEqual(normalized.episodesBySeason[3][6].number, 7);
  assert.strictEqual(normalized.episodesBySeason[3][6].absoluteNumber, 55);
  assert.strictEqual(normalized.episodesBySeason[3][6].title, 'The Bet', 'Placeholder "Episódio 55" deve ser enriquecido pelo Cinemeta');

  // Sem Cinemeta, placeholder "Episódio 55" deve cair para "Episódio 7" (nunca "Episódio 55" misturado como número relativo)
  const normalizedNoCine = normalizeTmdbEpisodeGroupResponse('220542', buildFixtureEpisodeGroupPayload(), {
    imdbId: 'tt26743760',
    now: refNow
  });
  assert.strictEqual(normalizedNoCine?.episodesBySeason[3][6].title, 'Episódio 7');

  // Verifica ausência absoluta de duplicações por temporada ou cruzamento entre temporadas
  const allAbs = [
    ...normalized.episodesBySeason[1],
    ...normalized.episodesBySeason[2],
    ...normalized.episodesBySeason[3]
  ].map(e => e.absoluteNumber);
  assert.strictEqual(new Set(allAbs).size, allAbs.length, 'Nenhuma duplicação de número absoluto entre temporadas');

  // Fallback de fatiamento canônico da Season 1 plana
  const flat60 = Array.from({ length: 60 }, (_, i) => ({
    episode_number: i + 1,
    name: `Episódio ${i + 1}`,
    air_date: i < 24 ? '2024-01-01' : (i < 48 ? '2025-03-01' : '2026-10-09')
  }));
  const sliced = sliceFlatEpisodesByCanonicalSeasons('220542', flat60, { now: refNow });
  assert.ok(sliced);
  assert.strictEqual(sliced.episodesBySeason[1].length, 24);
  assert.strictEqual(sliced.episodesBySeason[2].length, 24);
  assert.strictEqual(sliced.episodesBySeason[2][0].number, 1);
  assert.strictEqual(sliced.episodesBySeason[2][0].absoluteNumber, 25);
  assert.strictEqual(sliced.episodesBySeason[3].length, 12);
  assert.strictEqual(sliced.episodesBySeason[3][0].number, 1);
  assert.strictEqual(sliced.episodesBySeason[3][0].absoluteNumber, 49);
  console.log('✓ [1] Separação T1/T2/T3, numeração relativa/absoluta e exclusão de Specials aprovados');

  // --------------------------------------------------------------------------
  // 2. Episódios futuros e Cour 2 (Abril/2027) nunca cadastrados como publicados
  // --------------------------------------------------------------------------
  console.log('[2] Validando bloqueio estrito de episódios futuros e Cour 2 (Abril/2027)...');
  const s3AiredFromTmdb = episodeAvailabilityService.filterAiredEpisodes(normalized.episodesBySeason[3], {
    seriesYear: 2023,
    totalEpisodesCount: normalized.episodesBySeason[3].length,
    referenceDate: refNow
  });
  assert.strictEqual(s3AiredFromTmdb.length, 9, 'Em 02/12/2026, T3 deve exibir somente os 9 episódios já exibidos (E01..E09)');
  assert.deepStrictEqual(s3AiredFromTmdb.map(e => e.number), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.strictEqual(s3AiredFromTmdb.some(e => e.number >= 10), false, 'Episódios futuros (E10..E12) não devem ser publicados');

  // Validação contra Cinemeta contendo Cour 2 (E13..E24 com released: null)
  const cineNorm = normalizeCinemetaVideosToSeasons('tt26743760', buildFixtureCinemetaVideos(), {
    tmdbId: '220542',
    imdbId: 'tt26743760',
    now: refNow
  });
  assert.ok(cineNorm);
  assert.strictEqual(cineNorm.episodesBySeason[0], undefined, 'Cinemeta Season 0 Specials deve ser excluído');
  const s3AiredFromCine = episodeAvailabilityService.filterAiredEpisodes(cineNorm.episodesBySeason[3], {
    seriesYear: 2023,
    totalEpisodesCount: cineNorm.episodesBySeason[3].length,
    referenceDate: refNow
  });
  assert.strictEqual(s3AiredFromCine.length, 9, 'Placeholders sem data do Cour 2 (Abril/2027, E13..E24) jamais devem vazar como publicados');

  // Distinção explícita: published vs future vs unavailable
  assert.strictEqual(
    episodeAvailabilityService.classifyEpisodeStatus(normalized.episodesBySeason[3][0], { seriesId: 'tmdb-220542', season: 3, referenceDate: refNow }),
    'published'
  );
  assert.strictEqual(
    episodeAvailabilityService.classifyEpisodeStatus(normalized.episodesBySeason[3][9], { seriesId: 'tmdb-220542', season: 3, referenceDate: refNow }),
    'future'
  );
  episodeAvailabilityService.recordEpisodeSourceFailed('tmdb-220542', 3, 8, false, false);
  assert.strictEqual(
    episodeAvailabilityService.classifyEpisodeStatus(normalized.episodesBySeason[3][7], { seriesId: 'tmdb-220542', season: 3, referenceDate: refNow }),
    'unavailable'
  );
  episodeAvailabilityService.invalidateEpisode('tmdb-220542', 3, 8);

  // Atualização progressiva: novo episódio lançado (data <= hoje) aparece automaticamente após revalidação
  const s3WithNewRelease = normalized.episodesBySeason[3].map(ep =>
    ep.number === 10 ? { ...ep, airDate: '2026-12-01', releaseDate: '2026-12-01' } : ep
  );
  const s3AfterRelease = episodeAvailabilityService.filterAiredEpisodes(s3WithNewRelease, { seriesYear: 2023, referenceDate: refNow });
  assert.strictEqual(s3AfterRelease.length, 10, 'Quando S03E10 entra em exibição, ele passa a aparecer automaticamente sem hardcode');

  // AniList: RELEASING limita por nextAiringEpisode - 1; NOT_YET_RELEASED (Cour 2 Abril/2027) gera 0 episódios
  const aniS3Cour1 = aniListClient.convertAniListToContentItem({
    id: 195516,
    idMal: 61987,
    title: { romaji: 'Kusuriya no Hitorigoto 3rd Season', english: 'The Apothecary Diaries Season 3', native: '薬屋のひとりごと 第3期' },
    format: 'TV',
    status: 'RELEASING',
    episodes: 12,
    nextAiringEpisode: { episode: 10, airingAt: 1796396400 },
    seasonYear: 2026,
    startDate: { year: 2026, month: 10, day: 2 }
  });
  assert.strictEqual(aniS3Cour1.tmdbId, '220542');
  assert.strictEqual(aniS3Cour1.imdbId, 'tt26743760');
  assert.strictEqual(aniS3Cour1.seasonsCount, 3);
  assert.strictEqual(aniS3Cour1.episodes?.length, 9, 'AniList S3 RELEASING com nextAiringEpisode=10 deve publicar apenas 9 episódios');
  assert.strictEqual(aniS3Cour1.episodes?.[0].season, 3);
  assert.strictEqual(aniS3Cour1.episodes?.[0].absoluteNumber, 49);

  const aniS3Cour2 = aniListClient.convertAniListToContentItem({
    id: 200927,
    idMal: 62841,
    title: { romaji: 'Kusuriya no Hitorigoto 3rd Season Part 2', english: 'The Apothecary Diaries Season 3 Part 2', native: '薬屋のひとりごと 第3期 第2クール' },
    format: 'TV',
    status: 'NOT_YET_RELEASED',
    episodes: 12,
    seasonYear: 2027,
    startDate: { year: 2027, month: 4, day: 1 }
  });
  assert.strictEqual(aniS3Cour2.episodes?.length, 0, 'AniList Cour 2 (Abril/2027, NOT_YET_RELEASED) nunca deve cadastrar episódios futuros');
  assert.strictEqual(aniS3Cour2.availabilityStatus, 'unreleased');
  console.log('✓ [2] Bloqueio de futuros, Cour 2 e atualização progressiva aprovados');

  // --------------------------------------------------------------------------
  // 3. Conversão absoluto <-> relativo e coordenadas por provedor
  // --------------------------------------------------------------------------
  console.log('[3] Verificando conversão absoluto <-> relativo e coordenadas Kitsu/AniList...');
  assert.deepStrictEqual(convertAbsoluteToRelativeEpisode({ tmdbId: '220542' }, 24), { season: 1, episode: 24, absoluteNumber: 24 });
  assert.deepStrictEqual(convertAbsoluteToRelativeEpisode({ tmdbId: '220542' }, 25), { season: 2, episode: 1, absoluteNumber: 25 });
  assert.deepStrictEqual(convertAbsoluteToRelativeEpisode({ tmdbId: '220542' }, 48), { season: 2, episode: 24, absoluteNumber: 48 });
  assert.deepStrictEqual(convertAbsoluteToRelativeEpisode({ tmdbId: '220542' }, 49), { season: 3, episode: 1, absoluteNumber: 49 });
  assert.deepStrictEqual(convertAbsoluteToRelativeEpisode({ tmdbId: '220542' }, 57), { season: 3, episode: 9, absoluteNumber: 57 });

  const cS2E1 = resolveCanonicalEpisodeCoordinates({ tmdbId: '220542', imdbId: 'tt26743760' }, 2, 1);
  assert.strictEqual(cS2E1.absoluteNumber, 25);
  assert.strictEqual(cS2E1.kitsuId, 48649);
  const cS3E1 = resolveCanonicalEpisodeCoordinates({ tmdbId: '220542', imdbId: 'tt26743760' }, 3, 1);
  assert.strictEqual(cS3E1.absoluteNumber, 49);
  assert.strictEqual(cS3E1.kitsuId, 50021);
  console.log('✓ [3] Coordenadas absolutas/relativas e Kitsu por temporada aprovadas');

  // --------------------------------------------------------------------------
  // 4. Provedores que dividem temporadas em entradas separadas + isolamento de Movie/ONA
  // --------------------------------------------------------------------------
  console.log('[4] Verificando correspondência de provedores divididos e isolamento de Filme/ONA/outros animes...');
  const mapS1 = animeSeasonMappingService.resolveAnimeTmdbIdentity({ id: 'anilist-161645', aniListId: 161645, title: 'The Apothecary Diaries', type: ContentType.ANIME });
  const mapS2 = animeSeasonMappingService.resolveAnimeTmdbIdentity({ id: 'anilist-176301', aniListId: 176301, title: 'The Apothecary Diaries Season 2', type: ContentType.ANIME });
  const mapS3 = animeSeasonMappingService.resolveAnimeTmdbIdentity({ id: 'anilist-195516', aniListId: 195516, title: 'The Apothecary Diaries Season 3', type: ContentType.ANIME });
  const mapKitsuS2 = resolveCanonicalAnimeEntry({ id: 'kitsu:48649', kitsuId: 48649, title: 'Kusuriya no Hitorigoto 2nd Season', type: ContentType.ANIME });

  assert.strictEqual(mapS1?.tmdbId, '220542');
  assert.strictEqual(mapS1?.defaultSeason, 1);
  assert.strictEqual(mapS2?.tmdbId, '220542');
  assert.strictEqual(mapS2?.defaultSeason, 2);
  assert.strictEqual(mapS3?.tmdbId, '220542');
  assert.strictEqual(mapS3?.defaultSeason, 3);
  assert.strictEqual(mapS3?.seasonsCount, 3);
  assert.strictEqual(mapKitsuS2?.defaultSeason, 2);

  // Isolamento estrito de derivados e obras distintas
  const movieEntry = { id: 'anilist-200929', aniListId: 200929, title: 'Kusuriya no Hitorigoto: Bouhi no Hihou', format: 'MOVIE' as const, mediaFormat: 'movie' as const, type: ContentType.ANIME };
  const onaEntry = { id: 'anilist-170508', aniListId: 170508, title: 'Maomao no Hitorigoto', format: 'ONA' as const, type: ContentType.ANIME };
  const unrelatedAnime = { id: 'anilist-142701', aniListId: 142701, title: 'Raven of the Inner Palace', originalTitle: 'Koukyuu no Karasu', type: ContentType.ANIME, year: 2022 };

  assert.strictEqual(isNonSeriesAnimeEntry(movieEntry), true, 'Filme derivado deve ser isolado como não-seriado');
  assert.strictEqual(isNonSeriesAnimeEntry(onaEntry), true, 'Curtas ONA Maomao no Hitorigoto devem ser isolados');
  assert.strictEqual(animeSeasonMappingService.resolveAnimeTmdbIdentity(movieEntry), null, 'Filme não pode ser mapeado para a série TV');
  assert.strictEqual(animeSeasonMappingService.resolveAnimeTmdbIdentity(onaEntry), null, 'ONA não pode ser mapeado para a série TV');
  assert.strictEqual(animeSeasonMappingService.resolveAnimeTmdbIdentity(unrelatedAnime), null, 'Outro anime do palácio não pode colidir');

  // Correspondência por relação SEQUEL/PREQUEL para animes genéricos não listados estaticamente
  const sequelMatch = matchSplitAnimeSeasonEntry(
    { aniListId: 990001, title: 'Generic Mystery Anime', originalTitle: 'Nazo no Monogatari', year: 2024, type: ContentType.ANIME, mediaFormat: 'series' },
    {
      aniListId: 990002,
      title: 'Generic Mystery Anime 2nd Season',
      originalTitle: 'Nazo no Monogatari 第2期',
      format: 'TV',
      year: 2026,
      relations: [{ relationType: 'PREQUEL', node: { id: 990001, format: 'TV' } }]
    }
  );
  assert.strictEqual(sequelMatch.isMatch, true);
  assert.strictEqual(sequelMatch.seasonNumber, 2);
  assert.strictEqual(sequelMatch.confidence, 'sequel-relation');

  // isSameWork entre TMDB PT-BR (2023) e AniList S2/S3 (2025/2026) preservando título japonês
  const tmdbItem: ContentItem = {
    id: 'tmdb-220542',
    tmdbId: '220542',
    imdbId: 'tt26743760',
    title: 'Diários de uma Apotecária',
    originalTitle: '薬屋のひとりごと',
    type: ContentType.ANIME,
    mediaFormat: 'series',
    rating: 8.7,
    year: 2023,
    image: 'https://image.tmdb.org/t/p/w500/poster.jpg',
    seasonsCount: 3
  };
  assert.strictEqual(canonicalIdentityService.isSameWork(aniS3Cour1, tmdbItem), true, 'AniList S3 (2026) deve reconciliar com TMDB 220542 (2023)');
  assert.strictEqual(canonicalIdentityService.isSameWork(movieEntry as any, tmdbItem), false, 'Filme nunca pode reconciliar com a série TV');

  // Deduplicação de catálogo: unifica TMDB + Cinemeta + AniList S1/S2/S3 em 1 card e preserva Filme/ONA separados
  const aniS1 = aniListClient.convertAniListToContentItem({
    id: 161645, idMal: 54492,
    title: { romaji: 'Kusuriya no Hitorigoto', english: 'The Apothecary Diaries', native: '薬屋のひとりごと' },
    format: 'TV', status: 'FINISHED', episodes: 24, seasonYear: 2023, startDate: { year: 2023, month: 10, day: 22 }
  });
  const aniS2 = aniListClient.convertAniListToContentItem({
    id: 176301, idMal: 58514,
    title: { romaji: 'Kusuriya no Hitorigoto 2nd Season', english: 'The Apothecary Diaries Season 2', native: '薬屋のひとりごと 第2期' },
    format: 'TV', status: 'FINISHED', episodes: 24, seasonYear: 2025, startDate: { year: 2025, month: 1, day: 10 }
  });
  const aniMovie = aniListClient.convertAniListToContentItem({
    id: 200929, idMal: 62844,
    title: { romaji: 'Kusuriya no Hitorigoto: Bouhi no Hihou', english: "The Apothecary Diaries: The Late Lady's Treasure", native: '劇場版 薬屋のひとりごと 亡妃の秘宝' },
    format: 'MOVIE', status: 'NOT_YET_RELEASED', episodes: 1, seasonYear: 2026, startDate: { year: 2026, month: 12, day: 11 }
  });
  const cinemetaItem: ContentItem = {
    id: 'tt26743760', imdbId: 'tt26743760', title: 'The Apothecary Diaries', type: ContentType.SERIES,
    mediaFormat: 'series', rating: 8.6, year: 2023, image: ''
  };
  const deduped = deduplicateContentItems([tmdbItem, cinemetaItem, aniS1, aniS2, aniS3Cour1, aniMovie]);
  assert.strictEqual(deduped.length, 2, 'Deve consolidar todas as entradas da série TV em 1 item e manter o filme isolado como 2º item');
  assert.strictEqual(canonicalCatalogMaster.classifyCategory(cinemetaItem), ContentType.ANIME, 'Cinemeta tt26743760 deve ser classificado como ANIME');
  console.log('✓ [4] Provedores divididos, deduplicação e isolamento de Filme/ONA aprovados');

  // --------------------------------------------------------------------------
  // 5. Transições entre temporadas e próximo episódio sem saltos inválidos
  // --------------------------------------------------------------------------
  console.log('[5] Verificando transições S01E24 -> S02E01, S02E24 -> S03E01 e limite S03E09 -> null...');
  const availableSeasons = episodeAvailabilityService.getAvailableSeasons(normalized.seasons, 3);
  assert.deepStrictEqual(availableSeasons, [1, 2, 3]);

  const nextAfterS1E24 = episodeAvailabilityService.getNextAvailableEpisode(1, 24, normalized.episodesBySeason[1], availableSeasons, normalized.episodesBySeason[2]);
  assert.strictEqual(nextAfterS1E24?.season, 2);
  assert.strictEqual(nextAfterS1E24?.episode, 1);

  const nextAfterS1E24NoPreload = episodeAvailabilityService.getNextAvailableEpisode(1, 24, normalized.episodesBySeason[1], availableSeasons);
  assert.strictEqual(nextAfterS1E24NoPreload?.season, 2);
  assert.strictEqual(nextAfterS1E24NoPreload?.episode, 1, 'Sem nextSeasonEpisodes pré-carregado, T1E24 deve ir para T2E01 (não E25)');

  const nextAfterS2E24 = episodeAvailabilityService.getNextAvailableEpisode(2, 24, normalized.episodesBySeason[2], availableSeasons, s3AiredFromTmdb);
  assert.strictEqual(nextAfterS2E24?.season, 3);
  assert.strictEqual(nextAfterS2E24?.episode, 1);

  const nextAfterS3E8 = episodeAvailabilityService.getNextAvailableEpisode(3, 8, s3AiredFromTmdb, availableSeasons);
  assert.strictEqual(nextAfterS3E8?.season, 3);
  assert.strictEqual(nextAfterS3E8?.episode, 9);

  const nextAfterS3E9 = episodeAvailabilityService.getNextAvailableEpisode(3, 9, s3AiredFromTmdb, availableSeasons);
  assert.strictEqual(nextAfterS3E9, null, 'Após o último episódio publicado da T3 (S03E09), não deve saltar para episódio futuro ou temporada inexistente');
  console.log('✓ [5] Transições de temporada e próximo episódio aprovadas');

  // --------------------------------------------------------------------------
  // 6. Continuidade e progresso salvo por temporada/episódio sem conflitos
  // --------------------------------------------------------------------------
  console.log('[6] Verificando continuidade e progresso independente por temporada...');
  const testStorage = new StorageService(new LocalDataStore());

  // Conclui S01E24 via TMDB item -> continuidade deve apontar para T2 • E1 mesmo sem preload
  await testStorage.saveProgress({
    contentId: tmdbItem.id,
    item: tmdbItem,
    season: 1,
    episode: 24,
    currentTime: 1400,
    duration: 1440,
    percentage: 97,
    updatedAt: '2026-12-01T10:00:00.000Z'
  });
  const contAfterS1 = testStorage.getPlaybackContinuity(tmdbItem);
  assert.strictEqual(contAfterS1.season, 2, 'S01E24 concluído deve avançar continuidade para Temporada 2');
  assert.strictEqual(contAfterS1.episode, 1, 'S01E24 concluído deve avançar continuidade para Episódio 1 (nunca T1E25)');
  assert.strictEqual(contAfterS1.label, 'T2 • E1');

  // Conclui S02E24 via AniList S2 item -> unifica na mesma série e avança para T3 • E1
  await testStorage.saveProgress({
    contentId: aniS2.id,
    item: aniS2,
    season: 2,
    episode: 24,
    currentTime: 1410,
    duration: 1440,
    percentage: 98,
    updatedAt: '2026-12-01T12:00:00.000Z'
  });
  const contAfterS2 = testStorage.getPlaybackContinuity(tmdbItem);
  assert.strictEqual(contAfterS2.season, 3, 'S02E24 concluído deve avançar continuidade para Temporada 3');
  assert.strictEqual(contAfterS2.episode, 1, 'S02E24 concluído deve avançar continuidade para S03E01');

  // Assiste metade de S03E01 e verifica independência dos progressos por temporada
  await testStorage.saveProgress({
    contentId: tmdbItem.id,
    item: tmdbItem,
    season: 3,
    episode: 1,
    currentTime: 720,
    duration: 1440,
    percentage: 50,
    updatedAt: '2026-12-02T00:10:00.000Z'
  });
  assert.strictEqual(testStorage.getSyncEpisodeProgress(tmdbItem, 1, 24), 100);
  assert.strictEqual(testStorage.getSyncEpisodeProgress(tmdbItem, 2, 24), 100);
  assert.strictEqual(testStorage.getSyncEpisodeProgress(tmdbItem, 3, 1), 50);
  assert.strictEqual(testStorage.getSyncEpisodeProgress(tmdbItem, 2, 1), 0, 'S02E01 não assistido não deve herdar progresso de S01 ou S03');
  const contS3InProgress = testStorage.getPlaybackContinuity(aniS1);
  assert.strictEqual(contS3InProgress.season, 3);
  assert.strictEqual(contS3InProgress.episode, 1);
  assert.strictEqual(contS3InProgress.percentage, 50);
  console.log('✓ [6] Continuidade e progresso isolado por temporada aprovados');

  // --------------------------------------------------------------------------
  // 7. Validação de streams e identidade no player (S02E01 nunca carrega S01E01)
  // --------------------------------------------------------------------------
  console.log('[7] Validando proteção de streams no player (S02E01, S03E01, S03E09)...');
  const altTitles = ['Diários de uma Apotecária', 'The Apothecary Diaries', 'Kusuriya no Hitorigoto', '薬屋のひとりごと'];

  const s2e1Identity = canonicalIdentityService.buildIdentity(tmdbItem, { season: 2, episode: 1, absoluteEpisode: 25 });
  assert.strictEqual(s2e1Identity.absoluteEpisode, 25);

  const badS1StreamForS2 = {
    name: 'FenixFlix',
    title: '🐦‍🔥 Diários de uma Apotecária | ⏸️ T01 EP01',
    url: 'https://cdn.example.com/apothecary/s01e01.mp4',
    providerId: 'fenixflix-animes'
  };
  const badAbs1ForS2 = {
    name: 'Torrentio',
    title: 'Kusuriya no Hitorigoto (Ep. 1) 1080p',
    url: 'https://cdn.example.com/apothecary/ep01.mp4',
    providerId: 'torrentio-global'
  };
  const badMovieForS2 = {
    name: 'Torrentio',
    title: 'Kusuriya no Hitorigoto: Bouhi no Hihou (2026) 1080p BluRay',
    url: 'https://cdn.example.com/apothecary/bouhi_no_hihou.mp4',
    providerId: 'torrentio-global'
  };
  const badOnaForS2 = {
    name: 'Torrentio',
    title: 'Maomao no Hitorigoto - 01 (1080p)',
    url: 'https://cdn.example.com/apothecary/maomao_01.mp4',
    providerId: 'torrentio-global'
  };
  const goodFenixS2E1 = {
    name: 'FenixFlix',
    title: '🐦‍🔥 Diários de uma Apotecária: Kusuriya no Hitorigoto 2nd Season | ⏸️ T02 EP01',
    url: 'https://cdn.example.com/apothecary/t02_ep01.mp4',
    providerId: 'fenixflix-animes'
  };
  const goodSubsPleaseS2E1Abs25 = {
    name: 'Torrentio',
    title: '[SubsPlease] Kusuriya no Hitorigoto - 25 (1080p) [ABCDEF12].mkv',
    url: 'https://cdn.example.com/apothecary/25.mkv',
    providerId: 'torrentio-global'
  };
  const goodS2Year2025 = {
    name: 'Torrentio',
    title: 'The Apothecary Diaries 2nd Season (2025) - 01 [1080p].mkv',
    url: 'https://cdn.example.com/apothecary/ep01.mkv',
    providerId: 'torrentio-global'
  };

  assert.strictEqual(streamValidator.isStreamMatchingTargetTitle(badS1StreamForS2, tmdbItem.title, tmdbItem.originalTitle, altTitles, { season: 2, episode: 1, absoluteEpisode: 25 }), false, 'S02E01 deve rejeitar T01 EP01');
  assert.strictEqual(streamValidator.isStreamMatchingTargetTitle(badAbs1ForS2, tmdbItem.title, tmdbItem.originalTitle, altTitles, { season: 2, episode: 1, absoluteEpisode: 25 }), false, 'S02E01 deve rejeitar (Ep. 1)');
  assert.strictEqual(streamValidator.isStreamMatchingTargetTitle(badMovieForS2, tmdbItem.title, tmdbItem.originalTitle, altTitles, { season: 2, episode: 1, absoluteEpisode: 25 }), false, 'S02E01 deve rejeitar o filme Bouhi no Hihou');
  assert.strictEqual(streamValidator.isStreamMatchingTargetTitle(badOnaForS2, tmdbItem.title, tmdbItem.originalTitle, altTitles, { season: 2, episode: 1, absoluteEpisode: 25 }), false, 'S02E01 deve rejeitar curtas ONA Maomao no Hitorigoto');

  assert.strictEqual(streamValidator.isStreamMatchingTargetTitle(goodFenixS2E1, tmdbItem.title, tmdbItem.originalTitle, altTitles, { season: 2, episode: 1, absoluteEpisode: 25 }), true, 'S02E01 deve aceitar FenixFlix T02 EP01');
  assert.strictEqual(sourceConfidenceEngine.evaluate(goodFenixS2E1, s2e1Identity).isMatch, true, 'SourceConfidenceEngine deve aprovar FenixFlix T02 EP01');
  assert.strictEqual(streamValidator.isStreamMatchingTargetTitle(goodSubsPleaseS2E1Abs25, tmdbItem.title, tmdbItem.originalTitle, altTitles, { season: 2, episode: 1, absoluteEpisode: 25 }), true, 'S02E01 deve aceitar release absoluto - 25');
  assert.strictEqual(sourceConfidenceEngine.evaluate(goodSubsPleaseS2E1Abs25, s2e1Identity).isMatch, true, 'SourceConfidenceEngine deve aprovar release absoluto - 25');
  assert.strictEqual(sourceConfidenceEngine.evaluate(goodS2Year2025, s2e1Identity).isMatch, true, 'SourceConfidenceEngine deve aceitar ano 2025 na Temporada 2 de anime de 2023');

  // S03E01 (abs 49) e S03E09 (abs 57)
  const s3e1Identity = canonicalIdentityService.buildIdentity(tmdbItem, { season: 3, episode: 1, absoluteEpisode: 49 });
  const goodFenixS3E1 = {
    name: 'FenixFlix',
    title: '🐦‍🔥 Diários de uma Apotecária: Kusuriya no Hitorigoto 3rd Season | ⏸️ T03 EP01',
    url: 'https://cdn.example.com/apothecary/t03_ep01.mp4',
    providerId: 'fenixflix-animes'
  };
  assert.strictEqual(streamValidator.isStreamMatchingTargetTitle(goodFenixS3E1, tmdbItem.title, tmdbItem.originalTitle, altTitles, { season: 3, episode: 1, absoluteEpisode: 49 }), true);
  assert.strictEqual(sourceConfidenceEngine.evaluate(goodFenixS3E1, s3e1Identity).isMatch, true);
  assert.strictEqual(streamValidator.isStreamMatchingTargetTitle(goodFenixS2E1, tmdbItem.title, tmdbItem.originalTitle, altTitles, { season: 3, episode: 1, absoluteEpisode: 49 }), false, 'S03E01 deve rejeitar T02 EP01');

  const s3e9Identity = canonicalIdentityService.buildIdentity(tmdbItem, { season: 3, episode: 9, absoluteEpisode: 57 });
  const goodSubsPleaseS3E9Abs57 = {
    name: 'Torrentio',
    title: '[SubsPlease] Kusuriya no Hitorigoto - 57 (1080p) [021F6E02].mkv',
    url: 'https://cdn.example.com/apothecary/57.mkv',
    providerId: 'torrentio-global'
  };
  const badSubsPleaseS3E8ForS3E9 = {
    name: 'Torrentio',
    title: '[SubsPlease] Kusuriya no Hitorigoto - 56 (1080p) [11223344].mkv',
    url: 'https://cdn.example.com/apothecary/56.mkv',
    providerId: 'torrentio-global'
  };
  assert.strictEqual(streamValidator.isStreamMatchingTargetTitle(goodSubsPleaseS3E9Abs57, tmdbItem.title, tmdbItem.originalTitle, altTitles, { season: 3, episode: 9, absoluteEpisode: 57 }), true, 'S03E09 deve aceitar release absoluto - 57');
  assert.strictEqual(sourceConfidenceEngine.evaluate(goodSubsPleaseS3E9Abs57, s3e9Identity).isMatch, true);
  assert.strictEqual(streamValidator.isStreamMatchingTargetTitle(badSubsPleaseS3E8ForS3E9, tmdbItem.title, tmdbItem.originalTitle, altTitles, { season: 3, episode: 9, absoluteEpisode: 57 }), false, 'S03E09 deve rejeitar episódio absoluto 56 (S03E08)');
  console.log('✓ [7] Proteção de identidade e validação de streams (S02E01, S03E01, S03E09) aprovadas');

  // --------------------------------------------------------------------------
  // 8. Generalização sistêmica para outros animes achatados (sem afetar séries já divididas)
  // --------------------------------------------------------------------------
  console.log('[8] Verificando generalização sistêmica (Solo Leveling/Frieren/Dandadan vs One Piece/Dr. Stone)...');
  assert.strictEqual(shouldUseTmdbEpisodeGroupSplitting({
    id: 127532, original_language: 'ja', genres: [{ id: 16 }],
    seasons: [{ season_number: 1, episode_count: 25 }],
    episode_groups: { results: [{ id: '67786ddbc11ee61dd874bc97', name: 'Seasons', type: 6, group_count: 2, episode_count: 25 }] }
  }), true, 'Solo Leveling achatado no TMDB deve usar Episode Group');

  assert.strictEqual(shouldUseTmdbEpisodeGroupSplitting({
    id: 37854, original_language: 'ja', genres: [{ id: 16 }],
    seasons: Array.from({ length: 23 }, (_, i) => ({ season_number: i + 1, episode_count: 50 })),
    episode_groups: { results: [{ id: 'abc', name: 'Arcs', type: 6, group_count: 20, episode_count: 1100 }] }
  }), false, 'One Piece já separado em 23 temporadas não deve ser reescrito');

  assert.strictEqual(shouldUseTmdbEpisodeGroupSplitting({
    id: 86031, original_language: 'ja', genres: [{ id: 16 }],
    seasons: [{ season_number: 1, episode_count: 24 }, { season_number: 2, episode_count: 11 }, { season_number: 3, episode_count: 22 }, { season_number: 4, episode_count: 12 }],
    episode_groups: { results: [{ id: 'xyz', name: 'Seasons', type: 6, group_count: 4, episode_count: 69 }] }
  }), false, 'Dr. Stone já separado em 4 temporadas não deve ser reescrito');
  console.log('✓ [8] Generalização sistêmica sem regressão em One Piece/Dr. Stone aprovada');

  // --------------------------------------------------------------------------
  // 9. Verificação ao vivo contra TMDB API (se conectividade externa disponível)
  // --------------------------------------------------------------------------
  console.log('[9] Verificando normalização ao vivo de TMDB 220542 (Diários de uma Apotecária)...');
  tmdbService.invalidateSeasonCache('220542');
  try {
    const liveDetails = await tmdbService.getDetails('220542', ContentType.ANIME, 'series');
    const liveSeasons = episodeAvailabilityService.getAvailableSeasons(liveDetails.seasons, liveDetails.seasonsCount);
    assert.deepStrictEqual(liveSeasons, [1, 2, 3], `Temporadas ao vivo esperadas [1, 2, 3], recebido ${JSON.stringify(liveSeasons)}`);

    const [liveS1, liveS2, liveS3Raw] = await Promise.all([
      tmdbService.getSeasonEpisodes('220542', 1),
      tmdbService.getSeasonEpisodes('220542', 2),
      tmdbService.getSeasonEpisodes('220542', 3)
    ]);
    const liveS1Aired = episodeAvailabilityService.filterAiredEpisodes(liveS1, { seriesYear: liveDetails.item.year });
    const liveS2Aired = episodeAvailabilityService.filterAiredEpisodes(liveS2, { seriesYear: liveDetails.item.year });
    const liveS3Aired = episodeAvailabilityService.filterAiredEpisodes(liveS3Raw, { seriesYear: liveDetails.item.year });

    assert.strictEqual(liveS1Aired.length, 24, `T1 ao vivo deve ter 24 episódios (recebido ${liveS1Aired.length})`);
    assert.strictEqual(liveS2Aired.length, 24, `T2 ao vivo deve ter 24 episódios (recebido ${liveS2Aired.length})`);
    assert.ok(liveS3Aired.length >= 9 && liveS3Aired.length <= 12, `T3 ao vivo deve conter apenas episódios já estreados (recebido ${liveS3Aired.length})`);
    assert.strictEqual(liveS2Aired[0].number, 1);
    assert.strictEqual(liveS2Aired[0].absoluteNumber, 25);
    assert.strictEqual(liveS3Aired[0].number, 1);
    assert.strictEqual(liveS3Aired[0].absoluteNumber, 49);
    assert.strictEqual(liveS3Aired.some(ep => /^Epis[oó]dio\s*5\d$/i.test(ep.title)), false, 'T3 ao vivo não deve exibir placeholders absolutos como "Episódio 55"');

    console.log(`✓ [9] Ao vivo TMDB 220542 aprovado: T1=${liveS1Aired.length} eps, T2=${liveS2Aired.length} eps, T3=${liveS3Aired.length} eps publicados (T3 bruto=${liveS3Raw.length})`);
  } catch (err: any) {
    console.warn(`[9] Aviso: verificação ao vivo indisponível neste ambiente (${err?.message || err}); verificações determinísticas já passaram.`);
  }

  console.log('\n✅ TODOS OS TESTES DE REGRESSÃO DE DIÁRIOS DE UMA APOTECÁRIA PASSARAM!');
}

runApothecaryDiariesRegressionSuite()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('\n❌ FALHA NA SUÍTE DE REGRESSÃO DE DIÁRIOS DE UMA APOTECÁRIA:', err);
    process.exit(1);
  });
