import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ContentItem, ContentType } from '../types';
import {
  clearDynamicSeasonStructures,
  getKnownSeasonEpisodeCount,
  isKnownFlattenedTmdbShow,
  normalizeCinemetaVideosToSeasons,
  normalizeTmdbEpisodeGroupResponse,
  recordDynamicSeasonStructure,
  resolveCanonicalAnimeEntry,
  resolveCanonicalEpisodeCoordinates,
  selectCanonicalSeasonEpisodeGroup,
  shouldUseTmdbEpisodeGroupSplitting
} from '../src/core/anime/animeSeasonNormalizer';
import { animeSeasonMappingService } from '../src/core/anime/animeSeasonMappingService';
import { seriesSeasonMappingService } from '../src/core/series/seriesSeasonMappingService';
import { episodeAvailabilityService } from '../src/core/episodes/episodeAvailabilityService';
import { deduplicateContentItems } from '../src/core/catalog/catalogDeduplication';
import { streamValidator } from '../src/core/providers/streamValidator';
import { canonicalIdentityService } from '../src/core/identity/canonicalIdentity';
import { sourceConfidenceEngine } from '../src/core/identity/sourceConfidenceEngine';
import { tmdbService } from '../src/core/tmdb/tmdbClient';
import { storageService } from '../src/core/storage/storageService';
import { TvPlayerControls } from '../src/components/player/TvPlayerControls';

interface ScenarioResult {
  id: number;
  name: string;
  passed: boolean;
  error?: string;
}

const results: ScenarioResult[] = [];

async function runScenario(id: number, name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    results.push({ id, name, passed: true });
    console.log(`  [PASS] #${String(id).padStart(2, '0')} — ${name}`);
  } catch (err: any) {
    const message = err?.message || String(err);
    results.push({ id, name, passed: false, error: message });
    console.error(`  [FAIL] #${String(id).padStart(2, '0')} — ${name}\n         -> ${message}`);
  }
}

async function runSystemicMatrix() {
  console.log('================================================================================');
  console.log('  ZAPITV — MATRIZ SISTÊMICA DE REGRESSÃO DE TEMPORADAS E EPISÓDIOS (20 CENÁRIOS)');
  console.log('================================================================================\n');

  const refDate = new Date('2026-12-02T12:00:00Z');

  // ---------------------------------------------------------------------------
  // 1. Anime com uma temporada
  // ---------------------------------------------------------------------------
  await runScenario(1, 'Anime com uma temporada (sem divisão artificial)', () => {
    const singleSeasonTmdb = {
      id: 900001,
      original_language: 'ja',
      genres: [{ id: 16, name: 'Animation' }],
      seasons: [
        { season_number: 0, episode_count: 2, air_date: '2024-06-01' },
        { season_number: 1, episode_count: 12, air_date: '2024-01-10' }
      ],
      episode_groups: { results: [] }
    };

    assert.strictEqual(
      shouldUseTmdbEpisodeGroupSplitting(singleSeasonTmdb),
      false,
      'Anime de 1 temporada (12 eps) não deve acionar split por Episode Group'
    );

    const seasons = episodeAvailabilityService.getAvailableSeasons(singleSeasonTmdb.seasons, 1);
    assert.deepStrictEqual(seasons, [1], 'Deve retornar estritamente [1] excluindo Season 0');

    const coords = resolveCanonicalEpisodeCoordinates(
      { id: 'tmdb-900001', tmdbId: '900001', title: 'Single Season Anime', type: ContentType.ANIME },
      1,
      7
    );
    assert.strictEqual(coords.season, 1);
    assert.strictEqual(coords.episode, 7);
    assert.strictEqual(coords.canonicalEpisodeKey, 'tmdb:900001:s1:e7');
  });

  // ---------------------------------------------------------------------------
  // 2. Anime com duas temporadas
  // ---------------------------------------------------------------------------
  await runScenario(2, 'Anime com duas temporadas (separação limpa T1/T2)', () => {
    const twoSeasonTmdb = {
      id: 95479,
      original_language: 'ja',
      genres: [{ id: 16, name: 'Animation' }],
      seasons: [
        { season_number: 0, episode_count: 4, air_date: '2020-10-01' },
        { season_number: 1, episode_count: 24, air_date: '2020-10-03' },
        { season_number: 2, episode_count: 23, air_date: '2023-07-06' }
      ]
    };

    assert.strictEqual(
      shouldUseTmdbEpisodeGroupSplitting(twoSeasonTmdb),
      false,
      'Anime já separado em 2 temporadas no TMDB não deve ser re-achatado'
    );

    const avail = episodeAvailabilityService.getAvailableSeasons(twoSeasonTmdb.seasons, 2);
    assert.deepStrictEqual(avail, [1, 2], 'Deve listar exatamente [1, 2]');
  });

  // ---------------------------------------------------------------------------
  // 3. Anime com três ou mais temporadas (incluindo regressão de proteção Apotecária)
  // ---------------------------------------------------------------------------
  await runScenario(3, 'Anime com três ou mais temporadas (incl. proteção Diários de uma Apotecária)', () => {
    const apothecary = resolveCanonicalAnimeEntry({ tmdbId: '220542', title: 'Diários de uma Apotecária' });
    assert.ok(apothecary, 'Mapeamento canônico de Diários de uma Apotecária deve permanecer intacto');
    assert.strictEqual(apothecary!.tmdbId, '220542');
    assert.strictEqual(apothecary!.seasonsCount, 3);

    const s2e1 = resolveCanonicalEpisodeCoordinates({ tmdbId: '220542', title: 'Diários de uma Apotecária' }, 2, 1);
    const s3e1 = resolveCanonicalEpisodeCoordinates({ tmdbId: '220542', title: 'Diários de uma Apotecária' }, 3, 1);
    assert.strictEqual(s2e1.absoluteNumber, 25, 'Apotecária S02E01 deve continuar com abs=25');
    assert.strictEqual(s3e1.absoluteNumber, 49, 'Apotecária S03E01 deve continuar com abs=49');

    const threeSeasonShow = [
      { season_number: 1, episode_count: 12, air_date: '2022-04-01' },
      { season_number: 2, episode_count: 12, air_date: '2023-04-01' },
      { season_number: 3, episode_count: 12, air_date: '2025-04-01' }
    ];
    assert.deepStrictEqual(
      episodeAvailabilityService.getAvailableSeasons(threeSeasonShow, 3),
      [1, 2, 3],
      'Anime com 3 temporadas lançadas deve listar [1, 2, 3]'
    );
  });

  // ---------------------------------------------------------------------------
  // 4. Anime com temporadas registradas separadamente no AniList
  // ---------------------------------------------------------------------------
  await runScenario(4, 'Anime com temporadas separadas no AniList (identidade canônica e verificação de fonte)', () => {
    // 4.1 Mapeamento direto de sequência AniList -> série canônica TMDB + temporada correta
    const splitS2 = animeSeasonMappingService.resolveAnimeTmdbIdentity({
      id: 'anilist-176301',
      aniListId: 176301,
      title: 'Kusuriya no Hitorigoto 2nd Season',
      year: 2025,
      type: ContentType.ANIME
    });
    assert.ok(splitS2, 'Entrada AniList da 2ª temporada deve resolver identidade TMDB canônica');
    assert.strictEqual(splitS2!.tmdbId, '220542');
    assert.strictEqual(splitS2!.defaultSeason, 2);

    // 4.2 Auditoria de sourceVerificationService.ts: Phase 1 deve resolver animeSeasonMappingService
    //     e passar absoluteEpisode para canonicalIdentity; Phase 2 não pode rejeitar sequências pelo ano da T2 vs T1!
    const svsSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/core/providers/sourceVerificationService.ts'),
      'utf-8'
    );
    assert.ok(
      svsSource.includes('animeSeasonMappingService.resolveAnimeTmdbIdentity'),
      'sourceVerificationService deve resolver identidade canônica de anime (animeSeasonMappingService) antes da Etapa 1'
    );
    assert.ok(
      svsSource.includes('resolveCanonicalEpisodeCoordinates') || svsSource.includes('absoluteEpisode'),
      'sourceVerificationService deve propagar coordenadas canônicas / absoluteEpisode para canonicalIdentity'
    );
    assert.ok(
      svsSource.includes('stripSeasonSuffixFromTitle') || svsSource.includes('matchSplitAnimeSeasonEntry'),
      'sourceVerificationService Etapa 2 deve tolerar títulos de sequência (2nd Season / ano posterior) ao buscar TMDB'
    );
  });

  // ---------------------------------------------------------------------------
  // 5. Anime com temporadas achatadas no TMDB (prioridade "Seasons" vs "TV (Cours)")
  // ---------------------------------------------------------------------------
  await runScenario(5, 'Anime com temporadas achatadas no TMDB (evita colisão "TV (Cours)" antes de "Seasons")', () => {
    const groupsWithCoursFirst = [
      { id: 'grp-cours', name: 'TV (Cours)', type: 6, group_count: 6, episode_count: 55 },
      { id: 'grp-parts', name: 'TV Parts', type: 6, group_count: 5, episode_count: 55 },
      { id: 'grp-seasons', name: 'Seasons', type: 6, group_count: 3, episode_count: 55 }
    ];

    const chosen = selectCanonicalSeasonEpisodeGroup(groupsWithCoursFirst, '999505');
    assert.ok(chosen, 'Deve selecionar um Episode Group tipo 6 válido');
    assert.strictEqual(
      chosen!.id,
      'grp-seasons',
      `selectCanonicalSeasonEpisodeGroup deve preferir "Seasons" em vez de "${chosen!.name}" (${chosen!.id})`
    );
  });

  // ---------------------------------------------------------------------------
  // 6. Anime com numeração absoluta (rejeita fansub bare "- 01" em T2E1 com abs=25)
  // ---------------------------------------------------------------------------
  await runScenario(6, 'Anime com numeração absoluta (aceita "- 25" e "2nd Season - 01", rejeita bare "- 01" em T2E1)', () => {
    const absStream = {
      name: 'Torrentio 1080p',
      title: '[SubsPlease] Kusuriya no Hitorigoto - 25 (1080p) [ABCD1234].mkv',
      url: 'https://cdn.example.com/kusuriya-25.mkv'
    };
    const seasonQualifiedRelStream = {
      name: 'Torrentio 1080p',
      title: '[SubsPlease] Kusuriya no Hitorigoto 2nd Season - 01 (1080p) [EFGH5678].mkv',
      url: 'https://cdn.example.com/kusuriya-s2-01.mkv'
    };
    const bareS1E1Stream = {
      name: 'Torrentio 1080p',
      title: '[SubsPlease] Kusuriya no Hitorigoto - 01 (1080p) [99990000].mkv',
      url: 'https://cdn.example.com/kusuriya-01.mkv'
    };

    const epParamsS2E1 = { season: 2, episode: 1, absoluteEpisode: 25 };

    assert.strictEqual(
      streamValidator.isStreamMatchingTargetTitle(
        absStream,
        'Diários de uma Apotecária',
        'Kusuriya no Hitorigoto',
        ['The Apothecary Diaries'],
        epParamsS2E1
      ),
      true,
      'Release fansub com número absoluto "- 25" DEVE ser aceito para S02E01 (abs=25)'
    );

    assert.strictEqual(
      streamValidator.isStreamMatchingTargetTitle(
        seasonQualifiedRelStream,
        'Diários de uma Apotecária',
        'Kusuriya no Hitorigoto',
        ['The Apothecary Diaries'],
        epParamsS2E1
      ),
      true,
      'Release com marcador explícito "2nd Season - 01" DEVE ser aceito para S02E01'
    );

    assert.strictEqual(
      streamValidator.isStreamMatchingTargetTitle(
        bareS1E1Stream,
        'Diários de uma Apotecária',
        'Kusuriya no Hitorigoto',
        ['The Apothecary Diaries'],
        epParamsS2E1
      ),
      false,
      'Release fansub sem marcador de temporada ("- 01") DEVE ser REJEITADO para S02E01 (abs=25) pois é S01E01!'
    );

    const s2Identity = canonicalIdentityService.buildIdentity(
      {
        id: 'tmdb-220542',
        tmdbId: '220542',
        imdbId: 'tt26743760',
        title: 'Diários de uma Apotecária',
        originalTitle: 'Kusuriya no Hitorigoto',
        alternateTitles: ['The Apothecary Diaries'],
        year: 2023,
        type: ContentType.ANIME,
        rating: 8.8
      },
      epParamsS2E1
    );

    const evalBareS1 = sourceConfidenceEngine.evaluate(bareS1E1Stream, s2Identity);
    assert.strictEqual(
      evalBareS1.isMatch,
      false,
      'SourceConfidenceEngine DEVE rejeitar "[SubsPlease] Kusuriya no Hitorigoto - 01" ao pedir S02E01 (abs=25)'
    );
  });

  // ---------------------------------------------------------------------------
  // 7. Anime dividido em partes ou cours (Season 3 Part 1 + Part 2 -> T3 unificada)
  // ---------------------------------------------------------------------------
  await runScenario(7, 'Anime dividido em partes/cours (unifica Season 3 Part 1 + Part 2 sem sobrescrever)', () => {
    clearDynamicSeasonStructures();
    const makeEps = (startAbs: number, count: number, year: number) =>
      Array.from({ length: count }, (_, idx) => ({
        id: 70000 + startAbs + idx,
        name: `Episódio Real ${startAbs + idx}`,
        overview: `Sinopse do episódio ${startAbs + idx}`,
        episode_number: startAbs + idx,
        season_number: 1,
        order: idx,
        air_date: `${year}-01-${String((idx % 28) + 1).padStart(2, '0')}`
      }));

    const payload = {
      id: 'eg-parts-test',
      name: 'Seasons',
      groups: [
        { id: 'g1', name: 'Season 1', order: 1, episodes: makeEps(1, 12, 2022) },
        { id: 'g2', name: 'Season 2', order: 2, episodes: makeEps(13, 12, 2023) },
        { id: 'g3a', name: 'Season 3 Part 1', order: 3, episodes: makeEps(25, 12, 2024) },
        { id: 'g3b', name: 'Season 3 Part 2', order: 4, episodes: makeEps(37, 12, 2025) },
        { id: 'g4', name: 'Final Arc', order: 5, episodes: makeEps(49, 6, 2026) }
      ]
    };

    const normalized = normalizeTmdbEpisodeGroupResponse('999707', payload, { now: refDate });
    assert.ok(normalized, 'Normalização de Episode Group com Part 1 e Part 2 deve retornar resultado válido');
    assert.deepStrictEqual(
      normalized!.seasons.map(s => s.season_number),
      [1, 2, 3, 4],
      `Não deve duplicar Temporada 3 nem pular Temporada 4; obtido: [${normalized!.seasons.map(s => s.season_number).join(', ')}]`
    );
    assert.strictEqual(
      normalized!.episodesBySeason[3]?.length,
      24,
      `Temporada 3 (Part 1 + Part 2) deve unificar todos os 24 episódios; obtido: ${normalized!.episodesBySeason[3]?.length}`
    );
    assert.strictEqual(normalized!.episodesBySeason[3][0].number, 1);
    assert.strictEqual(normalized!.episodesBySeason[3][0].absoluteNumber, 25);
    assert.strictEqual(normalized!.episodesBySeason[3][12].number, 13, 'Part 2 Ep 1 deve continuar como S03E13');
    assert.strictEqual(normalized!.episodesBySeason[3][12].absoluteNumber, 37);
    assert.strictEqual(normalized!.episodesBySeason[3][23].number, 24);
    assert.strictEqual(normalized!.episodesBySeason[3][23].absoluteNumber, 48);
  });

  // ---------------------------------------------------------------------------
  // 8. Anime com especiais e OVAs (isolamento no catálogo e rejeição no player)
  // ---------------------------------------------------------------------------
  await runScenario(8, 'Anime com especiais e OVAs (isolado na deduplicação e rejeitado em streams regulares)', () => {
    const mainTvSeries: ContentItem = {
      id: 'tmdb-1429',
      tmdbId: '1429',
      title: 'Attack on Titan',
      originalTitle: 'Shingeki no Kyojin',
      type: ContentType.ANIME,
      mediaFormat: 'series',
      year: 2013,
      rating: 8.9,
      image: 'https://img.example/aot.jpg',
      description: 'Main TV series'
    };
    const sameYearOva: ContentItem = {
      id: 'anilist-18397',
      aniListId: 18397,
      title: 'Attack on Titan: Ilse\'s Notebook OVA',
      originalTitle: 'Shingeki no Kyojin OVA',
      type: ContentType.ANIME,
      mediaFormat: 'series', // aniListClient mapeia OVA como mediaFormat: 'series'
      year: 2013,
      rating: 7.9,
      image: 'https://img.example/aot-ova.jpg',
      description: 'Original Video Animation special'
    };

    const deduped = deduplicateContentItems([mainTvSeries, sameYearOva]);
    assert.strictEqual(
      deduped.length,
      2,
      `OVA do mesmo ano com prefixo antes de ":" NÃO pode ser fundido na série TV principal (obtido ${deduped.length} item)`
    );

    const s00Stream = {
      name: 'Torrentio 1080p',
      title: 'Attack on Titan Season 0 Special 01 1080p BluRay.mkv',
      url: 'https://cdn.example.com/aot-s00e01.mkv'
    };
    const ovaStream = {
      name: 'Torrentio 1080p',
      title: 'Attack on Titan OVA 01 1080p BluRay.mkv',
      url: 'https://cdn.example.com/aot-ova01.mkv'
    };

    assert.strictEqual(
      streamValidator.isStreamMatchingTargetTitle(s00Stream, 'Attack on Titan', 'Shingeki no Kyojin', [], { season: 1, episode: 1 }),
      false,
      'Stream "Season 0" deve ser rejeitado ao solicitar episódio regular S01E01'
    );
    assert.strictEqual(
      streamValidator.isStreamMatchingTargetTitle(ovaStream, 'Attack on Titan', 'Shingeki no Kyojin', [], { season: 1, episode: 1 }),
      false,
      'Stream "OVA" deve ser rejeitado ao solicitar episódio regular S01E01'
    );

    // CDN brasileira com segmento /sp01/ na URL NÃO pode gerar falso positivo de "SP 01"
    const cdnSpStream = {
      name: 'Server SP1 1080p',
      title: '[SubsPlease] Attack on Titan - 01 (1080p).mkv',
      url: 'https://cdn.example.com/sp01/aot-01.mkv'
    };
    assert.strictEqual(
      streamValidator.isStreamMatchingTargetTitle(cdnSpStream, 'Attack on Titan', 'Shingeki no Kyojin', [], { season: 1, episode: 1 }),
      true,
      'Segmento CDN /sp01/ ou nome "Server SP1" não deve ser confundido com especial SP01'
    );
  });

  // ---------------------------------------------------------------------------
  // 9. Série convencional com múltiplas temporadas (sem vazamento Doctor Who / Space Babies)
  // ---------------------------------------------------------------------------
  await runScenario(9, 'Série convencional multi-temporadas (sem "Space Babies" nem falso-positivo ID "121")', () => {
    const supernaturalS13Eps = Array.from({ length: 23 }, (_, i) => ({
      id: `ep-1622-13-${i + 1}`,
      season: 13,
      number: i + 1,
      title: `Episódio ${i + 1}`,
      description: 'Supernatural S13',
      image: ''
    }));
    const seasons15 = Array.from({ length: 15 }, (_, i) => i + 1);
    const nextEp = episodeAvailabilityService.getNextAvailableEpisode(
      13,
      23,
      supernaturalS13Eps,
      seasons15
    );
    assert.ok(nextEp, 'Deve encontrar próximo episódio T14E01 para Supernatural');
    assert.strictEqual(nextEp!.season, 14);
    assert.strictEqual(nextEp!.episode, 1);
    assert.ok(
      !nextEp!.title.toLowerCase().includes('space babies'),
      `Série convencional de 15 temporadas NÃO pode receber título hardcoded "Space Babies" (recebido: "${nextEp!.title}")`
    );

    // Qualquer título cujo ID contenha a substring "121" NÃO é Doctor Who!
    const unrelatedWith121 = [
      { id: 'tmdb-1215', tmdbId: '1215', title: 'Série Policial Comum' },
      { id: 'anilist-12189', aniListId: 12189, title: 'Hyouka' },
      { id: 'tmdb-21210', tmdbId: '21210', title: 'Outro Anime' },
      { id: 'tt12109876', imdbId: 'tt12109876', title: 'Série Independente' }
    ];

    for (const candidate of unrelatedWith121) {
      assert.strictEqual(
        seriesSeasonMappingService.isDoctorWho(candidate),
        false,
        `isDoctorWho NÃO pode capturar "${candidate.title}" (${candidate.id}) por substring "121"!`
      );
      assert.strictEqual(
        seriesSeasonMappingService.getPresentationSeasonsCount({ ...candidate, seasonsCount: 2 }),
        2,
        `getPresentationSeasonsCount não pode inflar "${candidate.title}" para 15 temporadas de Doctor Who!`
      );
    }
  });

  // ---------------------------------------------------------------------------
  // 10. Série com reboot ou múltiplas eras (Doctor Who 1963 / 2005 / 2024 preservado)
  // ---------------------------------------------------------------------------
  await runScenario(10, 'Série com reboot ou múltiplas eras (Doctor Who 1963/2005/2024 isoladas)', () => {
    assert.strictEqual(
      seriesSeasonMappingService.identifyFranchiseVersion({ id: 'tmdb-121', tmdbId: '121', title: 'Doctor Who', year: 1963 }),
      'classic_1963'
    );
    assert.strictEqual(
      seriesSeasonMappingService.identifyFranchiseVersion({ id: 'tmdb-57243', tmdbId: '57243', title: 'Doctor Who', year: 2005 }),
      'modern_2005'
    );
    assert.strictEqual(
      seriesSeasonMappingService.identifyFranchiseVersion({ id: 'tmdb-239770', tmdbId: '239770', title: 'Doctor Who', year: 2024 }),
      'era_2024'
    );
    assert.strictEqual(
      seriesSeasonMappingService.getPresentationSeasonsCount({ id: 'tmdb-57243', tmdbId: '57243', title: 'Doctor Who', year: 2005, seasonsCount: 13 }),
      15,
      'Doctor Who Moderno (57243) preserva 15 temporadas de apresentação'
    );
    // Verifica que Doctor Who S13 Flux -> S14E01 continua preservando "Space Babies"
    const dwFluxNext = episodeAvailabilityService.getNextAvailableEpisode(
      13,
      6,
      [
        { id: 'ep-1', number: 1, title: 'The Halloween Apocalypse', description: '', image: '' },
        { id: 'ep-6', number: 6, title: 'The Vanquishers', description: '', image: '' }
      ],
      Array.from({ length: 15 }, (_, i) => i + 1)
    );
    assert.ok(dwFluxNext?.title.includes('Space Babies'), 'Doctor Who S13->S14 deve preservar Space Babies');
  });

  // ---------------------------------------------------------------------------
  // 11. Temporada futura (não inventa temporada e classifica como 'announced')
  // ---------------------------------------------------------------------------
  await runScenario(11, 'Temporada futura (oculta do seletor publicado e classifica como announced)', () => {
    const onlyFutureSeasons = [
      { season_number: 1, air_date: '2027-07-15', episode_count: 12 }
    ];
    const available = episodeAvailabilityService.getAvailableSeasons(onlyFutureSeasons, 1);
    assert.deepStrictEqual(
      available,
      [],
      `Quando TODAS as temporadas fornecidas têm estreia futura, não deve inventar [1]; obtido: [${available.join(', ')}]`
    );

    // Também com episode_count: 0 + air_date futura (comum no TMDB antes do cadastro dos episódios)
    const futureZeroCount = [
      { season_number: 1, air_date: '2027-09-01', episode_count: 0 }
    ];
    assert.deepStrictEqual(
      episodeAvailabilityService.getAvailableSeasons(futureZeroCount, 1),
      [],
      'Temporada futura com episode_count: 0 também não pode fabricar [1]'
    );

    const svcAny = episodeAvailabilityService as any;
    assert.strictEqual(
      typeof svcAny.classifySeasonStatus,
      'function',
      'episodeAvailabilityService.classifySeasonStatus deve existir para distinguir ciclos de vida de temporada'
    );
    const futureStatus = svcAny.classifySeasonStatus({
      seasonNumber: 4,
      seasonMeta: { season_number: 4, air_date: '2027-04-01', episode_count: 12 },
      rawEpisodes: [],
      now: refDate
    });
    assert.strictEqual(futureStatus.status, 'announced');

    const nonexistentStatus = svcAny.classifySeasonStatus({
      seasonNumber: 9,
      seasonMeta: undefined,
      rawEpisodes: [],
      availableSeasons: [1, 2, 3],
      now: refDate
    });
    assert.strictEqual(nonexistentStatus.status, 'nonexistent');
  });

  // ---------------------------------------------------------------------------
  // 12. Temporada recém-lançada (airing: filtra futuros e classifica como 'airing')
  // ---------------------------------------------------------------------------
  await runScenario(12, 'Temporada recém-lançada (exibe apenas episódios já exibidos e classifica como airing)', () => {
    const ongoingEpisodes = [
      { id: 'ep-1', season: 3, number: 1, title: 'Estreia', description: 'OK', image: '', airDate: '2026-10-10' },
      { id: 'ep-2', season: 3, number: 2, title: 'Segundo', description: 'OK', image: '', airDate: '2026-10-17' },
      { id: 'ep-3', season: 3, number: 3, title: 'Terceiro', description: 'OK', image: '', airDate: '2026-11-28' },
      { id: 'ep-4', season: 3, number: 4, title: 'Futuro 1', description: 'Ainda não saiu', image: '', airDate: '2026-12-12' },
      { id: 'ep-5', season: 3, number: 5, title: 'Futuro 2', description: 'Ainda não saiu', image: '', airDate: '2026-12-19' }
    ];

    const aired = episodeAvailabilityService.filterAiredEpisodes(ongoingEpisodes, { seriesYear: 2026 });
    assert.deepStrictEqual(aired.map(e => e.number), [1, 2, 3], 'Deve exibir apenas episódios já lançados (1, 2, 3)');

    const svcAny = episodeAvailabilityService as any;
    assert.strictEqual(typeof svcAny.classifySeasonStatus, 'function', 'classifySeasonStatus deve existir');
    const airingStatus = svcAny.classifySeasonStatus({
      seasonNumber: 3,
      seasonMeta: { season_number: 3, air_date: '2026-10-10', episode_count: 12 },
      rawEpisodes: ongoingEpisodes,
      now: refDate
    });
    assert.strictEqual(airingStatus.status, 'airing');
    assert.strictEqual(airingStatus.airedEpisodesCount, 3);
    assert.strictEqual(airingStatus.upcomingEpisodesCount, 2);
  });

  // ---------------------------------------------------------------------------
  // 13. Metadados incompletos (Cinemeta fallback sem Season 0->1 nem lacunas artificiais)
  // ---------------------------------------------------------------------------
  await runScenario(13, 'Metadados incompletos (getDetailsByImdb Cinemeta não funde T0 em T1 nem inventa lacunas)', async () => {
    const originalFindByImdb = tmdbService.findByImdb.bind(tmdbService);
    const originalGetCinemetaMeta = tmdbService.getCinemetaMeta.bind(tmdbService);
    try {
      (tmdbService as any).findByImdb = async () => null;
      (tmdbService as any).getCinemetaMeta = async () => ({
        id: 'tt9991313',
        type: 'series',
        name: 'Incomplete Show',
        releaseInfo: '2022–2026',
        videos: [
          { id: 'tt9991313:0:1', season: 0, episode: 1, name: 'Special OVA', released: '2022-05-01T00:00:00Z' },
          { id: 'tt9991313:1:1', season: 1, episode: 1, name: 'Pilot', released: '2022-01-01T00:00:00Z' },
          { id: 'tt9991313:1:2', season: 1, episode: 2, name: 'Second', released: '2022-01-08T00:00:00Z' },
          { id: 'tt9991313:3:1', season: 3, episode: 1, name: 'Comeback', released: '2025-02-01T00:00:00Z' },
          { id: 'tt9991313:4:1', season: 4, episode: 1, name: 'Future Season', released: '2027-08-01T00:00:00Z' }
        ]
      });

      const details = await tmdbService.getDetailsByImdb('tt9991313', ContentType.SERIES, 'series');
      const s1 = details.seasons?.find(s => s.season_number === 1);
      assert.strictEqual(s1?.episode_count, 2, `Season 0 especial NÃO pode ser somado na Season 1 (obtido ${s1?.episode_count})`);
      assert.ok(!details.seasons?.some(s => s.season_number === 0), 'Season 0 não pode entrar na lista de temporadas regulares');
      assert.ok(!details.seasons?.some(s => s.season_number === 2), 'Temporada 2 ausente não pode ser inventada');
      assert.strictEqual(
        details.seasons?.find(s => s.season_number === 4)?.air_date?.startsWith('2027-08-01'),
        true,
        'air_date da temporada futura deve ser preservado para filtragem correta'
      );

      const avail = episodeAvailabilityService.getAvailableSeasons(details.seasons, details.seasonsCount);
      assert.deepStrictEqual(avail, [1, 3], 'Deve preservar [1, 3] sem especiais nem temporada futura 2027');
    } finally {
      (tmdbService as any).findByImdb = originalFindByImdb;
      (tmdbService as any).getCinemetaMeta = originalGetCinemetaMeta;
    }

    const svcAny = episodeAvailabilityService as any;
    assert.strictEqual(typeof svcAny.classifySeasonStatus, 'function', 'classifySeasonStatus deve existir');
    const incomplete = svcAny.classifySeasonStatus({
      seasonNumber: 2,
      seasonMeta: { season_number: 2, air_date: '2024-05-01', episode_count: 12 },
      rawEpisodes: [],
      now: refDate
    });
    assert.strictEqual(incomplete.status, 'incomplete_metadata');
  });

  // ---------------------------------------------------------------------------
  // 14. Provedor temporariamente indisponível vs episódio publicado sem fonte
  // ---------------------------------------------------------------------------
  await runScenario(14, 'Provedor temporariamente indisponível vs episódio publicado sem fontes (não oculta temporada)', () => {
    const svcAny = episodeAvailabilityService as any;
    assert.strictEqual(typeof svcAny.classifySeasonStatus, 'function', 'classifySeasonStatus deve existir');

    const providerErr = svcAny.classifySeasonStatus({
      seasonNumber: 2,
      seasonMeta: { season_number: 2, air_date: '2025-01-10', episode_count: 24 },
      rawEpisodes: [],
      providerError: true,
      now: refDate
    });
    assert.strictEqual(providerErr.status, 'provider_error');
    assert.strictEqual(providerErr.shouldHideSeason, false, 'Erro temporário do provedor NÃO pode ocultar temporada confirmada');

    const publishedNoSources = svcAny.classifySeasonStatus({
      seasonNumber: 3,
      seasonMeta: { season_number: 3, air_date: '2026-10-10', episode_count: 12 },
      rawEpisodes: [
        { id: 'ep-1', season: 3, number: 1, title: 'Ep 1', description: '', image: '', airDate: '2026-10-10' }
      ],
      hasPlayableSources: false,
      now: refDate
    });
    assert.strictEqual(publishedNoSources.status, 'published_no_sources');
    assert.strictEqual(publishedNoSources.shouldHideSeason, false, 'Temporada confirmada sem fonte de vídeo NÃO pode ser ocultada');
  });

  // ---------------------------------------------------------------------------
  // 15. Alternância rápida T1 -> T2 -> T3 -> T1
  // ---------------------------------------------------------------------------
  await runScenario(15, 'Alternância rápida T1 -> T2 -> T3 -> T1 (somente geração final confirma estado)', async () => {
    const modPath = '../src/core/episodes/episodeLoadingGuard';
    const { EpisodeLoadingGuard } = await import(modPath);
    const guard = new EpisodeLoadingGuard();

    const t1a = guard.beginRequest({ itemKey: 'tmdb-220542', season: 1 });
    const t2 = guard.beginRequest({ itemKey: 'tmdb-220542', season: 2 });
    const t3 = guard.beginRequest({ itemKey: 'tmdb-220542', season: 3 });
    const t1Final = guard.beginRequest({ itemKey: 'tmdb-220542', season: 1 });

    assert.strictEqual(guard.isCurrent(t1a), false, 'Primeira requisição T1 obsoleta deve ser descartada');
    assert.strictEqual(guard.isCurrent(t2), false, 'Requisição T2 intermediária deve ser descartada');
    assert.strictEqual(guard.isCurrent(t3), false, 'Requisição T3 intermediária deve ser descartada');
    assert.strictEqual(guard.isCurrent(t1Final), true, 'Requisição final T1 deve permanecer ativa');
    assert.strictEqual(guard.markLoaded(t2), false, 'markLoaded de requisição obsoleta não deve confirmar');
    assert.strictEqual(guard.markLoaded(t1Final), true, 'markLoaded da geração atual deve confirmar');
  });

  // ---------------------------------------------------------------------------
  // 16. Requisições assíncronas retornando fora de ordem (T1 lento após T3 rápido)
  // ---------------------------------------------------------------------------
  await runScenario(16, 'Requisições assíncronas fora de ordem (T1 lento não sobrescreve T3 já carregado)', async () => {
    const modPath = '../src/core/episodes/episodeLoadingGuard';
    const { EpisodeLoadingGuard } = await import(modPath);
    const guard = new EpisodeLoadingGuard();

    let committedSeason = 0;
    let committedEpisodes: string[] = [];

    const runMockFetch = (season: number, delayMs: number, payload: string[]) => {
      const token = guard.beginRequest({ itemKey: 'tmdb-220542', season });
      return new Promise<void>(resolve => {
        setTimeout(() => {
          if (guard.isCurrent(token)) {
            guard.markLoaded(token);
            committedSeason = season;
            committedEpisodes = payload;
          }
          resolve();
        }, delayMs);
      });
    };

    const slowT1 = runMockFetch(1, 60, ['S01E01', 'S01E02']);
    const fastT3 = runMockFetch(3, 10, ['S03E01', 'S03E02']);

    await Promise.all([slowT1, fastT3]);

    assert.strictEqual(committedSeason, 3, 'Estado final DEVE permanecer na Temporada 3');
    assert.deepStrictEqual(committedEpisodes, ['S03E01', 'S03E02'], 'Resposta atrasada da T1 NUNCA pode sobrescrever T3');
  });

  // ---------------------------------------------------------------------------
  // 17. Troca de título com modal aberto (Title A S1 -> Title B S1)
  // ---------------------------------------------------------------------------
  await runScenario(17, 'Troca de título com modal aberto (reseta posse de temporada e bloqueia vazamento entre obras)', async () => {
    const modPath = '../src/core/episodes/episodeLoadingGuard';
    const { EpisodeLoadingGuard } = await import(modPath);
    const guard = new EpisodeLoadingGuard();

    const tokenA = guard.beginRequest({ itemKey: 'tmdb-100', season: 1 });
    assert.strictEqual(guard.markLoaded(tokenA), true);
    assert.strictEqual(guard.hasLoaded({ itemKey: 'tmdb-100', season: 1 }), true);

    // Troca para Obra B na mesma Temporada 1
    assert.strictEqual(
      guard.hasLoaded({ itemKey: 'tmdb-200', season: 1 }),
      false,
      'Obra B na T1 NÃO pode herdar status "carregado" da Obra A na T1'
    );

    const tokenB = guard.beginRequest({ itemKey: 'tmdb-200', season: 1 });
    assert.strictEqual(guard.isCurrent(tokenA), false, 'Resposta tardia da Obra A deve ser descartada');
    assert.strictEqual(
      guard.shouldPreservePreviousOnError(tokenB),
      false,
      'Erro de rede na Obra B T1 NÃO pode preservar episódios da Obra A T1!'
    );

    // Verifica que ambos os modais (Desktop/Mobile e TV) utilizam o guard canônico por obra + temporada
    const tvModalSource = fs.readFileSync(path.resolve(process.cwd(), 'src/components/tv/TvDetailsModal.tsx'), 'utf-8');
    const desktopModalSource = fs.readFileSync(path.resolve(process.cwd(), 'components/ContentDetailModal.tsx'), 'utf-8');
    const tvAppSource = fs.readFileSync(path.resolve(process.cwd(), 'src/pages/tv/TvApp.tsx'), 'utf-8');

    assert.ok(
      tvModalSource.includes('EpisodeLoadingGuard'),
      'TvDetailsModal.tsx deve utilizar EpisodeLoadingGuard para proteção de geração + identidade da obra'
    );
    assert.ok(
      desktopModalSource.includes('EpisodeLoadingGuard'),
      'ContentDetailModal.tsx deve utilizar EpisodeLoadingGuard para proteção de geração + identidade da obra'
    );
    assert.ok(
      tvAppSource.includes('key={`tv-details-${selectedDetailItem.id}`}') || tvAppSource.includes('key={selectedDetailItem.id}'),
      'TvApp.tsx deve passar key estável por item.id para <TvDetailsModal>'
    );
  });

  // ---------------------------------------------------------------------------
  // 18. Episódios duplicados no provedor (TMDB raw duplicado + ep 0)
  // ---------------------------------------------------------------------------
  await runScenario(18, 'Episódios duplicados e inválidos (<= 0) deduplicados na entrada do provedor TMDB', async () => {
    const originalRequest = (tmdbService as any).request.bind(tmdbService);
    const testShowId = '999818';
    try {
      (tmdbService as any).seasonEpisodesCache?.delete(`${testShowId}_s1`);
      (tmdbService as any).request = async (endpoint: string) => {
        if (endpoint.includes(`/tv/${testShowId}/season/1`)) {
          return {
            episodes: [
              { episode_number: 0, name: 'Special Zero', overview: 'Invalid', air_date: '2024-01-01' },
              { episode_number: 2, name: 'Ep 2 Duplicado A', overview: '', air_date: '2024-01-08' },
              { episode_number: 1, name: 'Ep 1', overview: 'First', air_date: '2024-01-01' },
              { episode_number: 2, name: 'Ep 2 Completo', overview: 'Complete overview', air_date: '2024-01-08', still_path: '/ep2.jpg' },
              { episode_number: 3, name: 'Ep 3', overview: 'Third', air_date: '2024-01-15' }
            ]
          };
        }
        return {};
      };

      const eps = await tmdbService.getSeasonEpisodes(testShowId, 1);
      assert.deepStrictEqual(
        eps.map(e => e.number),
        [1, 2, 3],
        `Deve remover episode_number <= 0, deduplicar ep 2 e ordenar [1, 2, 3]; obtido: [${eps.map(e => e.number).join(', ')}]`
      );
      assert.strictEqual(eps[1].title, 'Ep 2 Completo', 'Deduplicação deve preservar versão mais completa do episódio');
    } finally {
      (tmdbService as any).request = originalRequest;
      (tmdbService as any).seasonEpisodesCache?.delete(`${testShowId}_s1`);
    }
  });

  // ---------------------------------------------------------------------------
  // 19. Continuidade entre temporadas (série convencional sem hardcode + progresso isolado)
  // ---------------------------------------------------------------------------
  await runScenario(19, 'Continuidade entre temporadas (registro dinâmico em getDetails avança S01E07 -> S02E01)', async () => {
    clearDynamicSeasonStructures();
    const originalRequest = (tmdbService as any).request.bind(tmdbService);
    const genericShowId = '999191';
    const genericItem: ContentItem = {
      id: `tmdb-${genericShowId}`,
      tmdbId: genericShowId,
      imdbId: 'tt9991910',
      title: 'Generic Multi-Season Drama',
      type: ContentType.SERIES,
      mediaFormat: 'series',
      year: 2022,
      rating: 9.1,
      image: '',
      description: '',
      seasonsCount: 3
    };

    try {
      (tmdbService as any).request = async (endpoint: string) => {
        if (endpoint.includes(`/tv/${genericShowId}`)) {
          return {
            id: Number(genericShowId),
            name: 'Generic Multi-Season Drama',
            original_name: 'Generic Multi-Season Drama',
            first_air_date: '2022-01-20',
            vote_average: 9.1,
            number_of_seasons: 3,
            external_ids: { imdb_id: 'tt9991910' },
            seasons: [
              { season_number: 0, episode_count: 3, air_date: '2022-01-01' },
              { season_number: 1, episode_count: 7, air_date: '2022-01-20' },
              { season_number: 2, episode_count: 13, air_date: '2023-03-08' },
              { season_number: 3, episode_count: 13, air_date: '2024-03-21' }
            ],
            genres: [{ id: 18, name: 'Drama' }]
          };
        }
        return {};
      };

      await tmdbService.getDetails(genericShowId, ContentType.SERIES, 'series');

      assert.strictEqual(
        isKnownFlattenedTmdbShow(genericShowId),
        false,
        'Regressão P0: getDetails() em série multi-temporadas convencional NÃO pode marcá-la como flattened!'
      );
      assert.strictEqual(
        getKnownSeasonEpisodeCount(genericItem, 1),
        7,
        'getDetails deve registrar dinamicamente os limites reais de episódios por temporada para séries convencionais'
      );

      // Salva progresso independente em S01E03 e S02E03 e conclui S01E07 (96%)
      await storageService.saveProgress({
        contentId: genericItem.id,
        item: genericItem,
        currentTime: 500,
        duration: 1000,
        percentage: 50,
        season: 1,
        episode: 3,
        lastWatched: Date.now()
      });
      await storageService.saveProgress({
        contentId: genericItem.id,
        item: genericItem,
        currentTime: 300,
        duration: 1000,
        percentage: 30,
        season: 2,
        episode: 3,
        lastWatched: Date.now() + 10
      });
      assert.strictEqual(
        storageService.getSyncEpisodeProgress(genericItem, 1, 3),
        50,
        'Progresso de S01E03 deve permanecer isolado de S02E03'
      );
      assert.strictEqual(
        storageService.getSyncEpisodeProgress(genericItem, 2, 3),
        30,
        'Progresso de S02E03 deve permanecer independente de S01E03'
      );

      await storageService.saveProgress({
        contentId: genericItem.id,
        item: genericItem,
        currentTime: 960,
        duration: 1000,
        percentage: 96,
        season: 1,
        episode: 7,
        lastWatched: Date.now() + 20
      });
      const continuity = storageService.getPlaybackContinuity(genericItem);
      assert.strictEqual(continuity.season, 2, `Ao concluir S01E07 (último da T1), continuidade deve avançar para T2 (obtido T${continuity.season})`);
      assert.strictEqual(continuity.episode, 1, `Ao avançar para T2, episódio deve ser E1 (obtido E${continuity.episode})`);

      // Verifica preservação de histórico quando a obra é consultada por identidade alternativa (IMDb -> TMDB)
      const legacyLookupItem: ContentItem = {
        ...genericItem,
        id: 'tt9991910',
        tmdbId: undefined
      };
      const migratedCont = storageService.getPlaybackContinuity(legacyLookupItem);
      assert.strictEqual(migratedCont.season, 2, 'Consulta por identidade IMDb legada deve preservar continuidade na T2');
      assert.strictEqual(migratedCont.episode, 1, 'Consulta por identidade IMDb legada deve preservar episódio E1');
    } finally {
      (tmdbService as any).request = originalRequest;
    }
  });

  // ---------------------------------------------------------------------------
  // 20. Retorno do player mantendo temporada/episódio atualizados e sem episódios fabricados
  // ---------------------------------------------------------------------------
  await runScenario(20, 'Retorno do player TV após avanço de temporada e drawer sem fabricação de 10 episódios falsos', () => {
    // 20.1 TvApp.tsx deve sincronizar playingItem quando a rota /tv/assistir/.../t/2/e/1 muda temporada/episódio
    const tvAppSource = fs.readFileSync(path.resolve(process.cwd(), 'src/pages/tv/TvApp.tsx'), 'utf-8');
    const syncBlockStart = tvAppSource.indexOf('1. Se playingItem já corresponde à rota');
    assert.ok(syncBlockStart > 0, 'Bloco de sincronização de playingItem em TvApp.tsx deve existir');
    const syncBlock = tvAppSource.slice(syncBlockStart, syncBlockStart + 900);
    assert.ok(
      syncBlock.includes('parsed.season') && syncBlock.includes('setPlayingItem'),
      'TvApp.tsx deve atualizar playingItem.season e playingItem.episode quando a rota avança de temporada durante a reprodução!'
    );

    // 20.2 TvPlayerControls não pode fabricar Math.max(props.episode, 10) episódios fictícios!
    const controlsSource = fs.readFileSync(path.resolve(process.cwd(), 'src/components/player/TvPlayerControls.tsx'), 'utf-8');
    assert.ok(
      !controlsSource.includes('Math.max(props.episode, 10)'),
      'TvPlayerControls.tsx NÃO pode fabricar 10 episódios fictícios quando props.episodes estiver vazio!'
    );

    // Renderização estática de sanidade preservando contrato do drawer
    const html = renderToStaticMarkup(
      React.createElement(TvPlayerControls, {
        title: 'Anime Em Lançamento',
        season: 3,
        episode: 2,
        episodeTitle: 'Segundo Episódio',
        episodes: [],
        visible: true,
        suspended: false,
        playing: true,
        intro: false,
        loading: false,
        currentTime: 100,
        duration: 1400,
        canPlayPause: true,
        canSeek: true,
        canNext: false,
        audioOptions: [],
        subtitleOptions: [],
        selectedSubtitleId: null,
        qualities: ['auto'],
        selectedQuality: 'auto',
        autoPlayEnabled: true,
        autoSkipEnabled: true,
        subtitleSize: 'md',
        subtitlePosition: 10,
        subtitleStyle: {
          fontSize: 'md',
          verticalPosition: 10,
          color: '#FFFFFF',
          bgColor: 'semi',
          outline: 'thin',
          shadow: 'strong',
          lineSpacing: 'normal'
        },
        skipOffset: 0,
        onTogglePlay: () => {},
        onSeek: () => {},
        onSkip: () => {},
        onClose: () => {},
        onShow: () => {},
        onInteraction: () => {},
        onInteractionModeChange: () => {},
        onAudio: () => {},
        onSubtitle: () => {},
        onQuality: () => {},
        onToggleAutoPlay: () => {},
        onToggleAutoSkip: () => {},
        onSubtitleSize: () => {},
        onSubtitlePosition: () => {},
        onSubtitleStyle: () => {},
        onAdjustSkipOffset: () => {},
        onResetSkipOffset: () => {},
        onNext: () => {},
        onSelectEpisode: () => {},
        onReport: () => {}
      })
    );
    assert.ok(html.includes('tv-player-episodes'), 'Botão de episódios deve continuar renderizado');
  });

  // Resumo Final
  const passed = results.filter(r => r.passed).length;
  const failed = results.filter(r => !r.passed).length;
  console.log('\n================================================================================');
  console.log(`  RESULTADO DA MATRIZ SISTÊMICA: ${passed}/${results.length} PASSARAM | ${failed} FALHARAM`);
  console.log('================================================================================');
  if (failed > 0) {
    process.exit(1);
  }
  process.exit(0);
}

runSystemicMatrix().catch(err => {
  console.error('Erro fatal na matriz sistêmica:', err);
  process.exit(1);
});
