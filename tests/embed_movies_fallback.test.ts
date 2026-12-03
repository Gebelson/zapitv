import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ContentItem, ContentType } from '../types';
import {
  assertStrictEmbedSandbox,
  buildEmbedMoviesCanonicalDescriptorSync,
  checkEmbedMoviesAuthorization,
  EMBED_MOVIES_ALLOW_ATTR,
  EMBED_MOVIES_CAPABILITIES,
  EMBED_MOVIES_FORBIDDEN_SANDBOX_TOKENS,
  EMBED_MOVIES_MODAL_COPY,
  EMBED_MOVIES_REFERRER_POLICY,
  EMBED_MOVIES_SANDBOX_ATTR,
  evaluateEmbedMoviesFallback,
  validateEmbedMoviesUrl,
} from '../src/core/fallback/embedMoviesFallbackService';
import {
  buildOfficialEmbedMoviesUrl,
  clearEmbedMoviesProbeCache,
  inspectEmbedUpstreamHtml,
  inspectFrameHeadersCompatibility,
  probeEmbedMoviesUpstream,
  validateEmbedMoviesProbeParams,
} from '../src/server/fallback/embedMoviesPolicy';
import { isSourcePlayableHere } from '../src/core/providers/sourceReadiness';
import { episodeAvailabilityService } from '../src/core/episodes/episodeAvailabilityService';

const ROOT = process.cwd();

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function makeMovie(overrides: Partial<ContentItem> = {}): ContentItem {
  return {
    id: 'tmdb-550',
    tmdbId: '550',
    imdbId: 'tt0137523',
    title: 'Clube da Luta',
    originalTitle: 'Fight Club',
    type: ContentType.MOVIE,
    mediaFormat: 'movie',
    year: 1999,
    releaseDate: '1999-10-15',
    image: 'https://image.tmdb.org/t/p/w500/test.jpg',
    backdrop: 'https://image.tmdb.org/t/p/w1280/test.jpg',
    description: 'Teste canônico.',
    genres: ['Drama'],
    rating: 8.8,
    ...overrides,
  };
}

function makeSeries(overrides: Partial<ContentItem> = {}): ContentItem {
  return {
    id: 'tmdb-1399',
    tmdbId: '1399',
    imdbId: 'tt0944947',
    title: 'Game of Thrones',
    originalTitle: 'Game of Thrones',
    type: ContentType.SERIES,
    mediaFormat: 'series',
    year: 2011,
    releaseDate: '2011-04-17',
    seasonsCount: 8,
    image: 'https://image.tmdb.org/t/p/w500/got.jpg',
    backdrop: 'https://image.tmdb.org/t/p/w1280/got.jpg',
    description: 'Série de teste.',
    genres: ['Drama'],
    rating: 9.2,
    ...overrides,
  };
}

async function runTests() {
  console.log('========================================================================');
  console.log('--- TESTE: EMBEDMOVIES SANDBOXED IFRAME FALLBACK (REGRAS 1 A 24) ---');
  console.log('========================================================================\n');

  // 1. Preservação integral do player original e pipeline convencional (Regras 1, 2, 3, 4)
  console.log('[1/9] Verificando preservação do ZapiPlayer, addons e disparo exclusivo no esgotamento...');
  const zapiPlayerSrc = readRepoFile('src/components/player/ZapiPlayer.tsx');
  assert(!zapiPlayerSrc.includes('<iframe'), 'ZapiPlayer.tsx NUNCA deve renderizar <iframe> diretamente');
  assert(!zapiPlayerSrc.includes('window.open('), 'ZapiPlayer.tsx NUNCA deve chamar window.open(');
  assert(
    zapiPlayerSrc.includes('onAllSourcesExhausted') &&
      zapiPlayerSrc.includes("verificationState === 'SEARCHING' || verificationState === 'RETRYING'"),
    'ZapiPlayer deve notificar esgotamento apenas após estado terminal (nunca prematuramente durante busca/retry)'
  );
  assert.equal(
    isSourcePlayableHere({ url: 'https://myembed.biz/filme/550', name: 'EmbedMovies' } as any),
    false,
    'Descoberta convencional de fontes (sourceReadiness) deve continuar rejeitando URLs de embed'
  );
  console.log('✓ Player original, addons e barreira anti-fallback prematuro preservados.');

  // 2. Correspondência oficial EmbedMovies e identidade canônica (Regras 5 e 16)
  console.log('[2/9] Verificando URLs oficiais EmbedMovies e mapeamento canônico (filmes, séries, Doctor Who, animes)...');
  const movieDesc = buildEmbedMoviesCanonicalDescriptorSync(makeMovie());
  assert(movieDesc, 'Filme autorizado com TMDB ID deve gerar descritor válido');
  assert.equal(movieDesc.embedUrl, 'https://myembed.biz/filme/550');
  assert.equal(movieDesc.idType, 'tmdb');

  const imdbOnlyMovie = buildEmbedMoviesCanonicalDescriptorSync(
    makeMovie({ id: 'imdb-tt0137523', tmdbId: undefined, imdbId: 'tt0137523' })
  );
  assert(imdbOnlyMovie, 'Filme com apenas IMDb ID válido deve gerar descritor oficial');
  assert.equal(imdbOnlyMovie.embedUrl, 'https://myembed.biz/filme/tt0137523');
  assert.equal(imdbOnlyMovie.idType, 'imdb');

  const seriesDesc = buildEmbedMoviesCanonicalDescriptorSync(makeSeries(), { season: 1, episode: 1 });
  assert(seriesDesc, 'Série autorizada deve gerar descritor oficial');
  assert.equal(seriesDesc.embedUrl, 'https://myembed.biz/serie/1399/1/1');

  // Doctor Who Moderno T14E1 -> TMDB 239770 T1E1 (Regra 16)
  const doctorWhoModern = makeSeries({
    id: 'tv-doctor-who-2005',
    tmdbId: '57243',
    imdbId: 'tt0436992',
    title: 'Doctor Who',
    year: 2005,
    seasonsCount: 15,
  });
  const dwS14 = buildEmbedMoviesCanonicalDescriptorSync(doctorWhoModern, { season: 14, episode: 1 });
  assert(dwS14, 'Doctor Who Moderno T14E1 deve resolver canonicamente');
  assert.equal(dwS14.embedUrl, 'https://myembed.biz/serie/239770/1/1', 'T14 de Doctor Who deve mapear para produção 2024 (239770/1/1)');
  assert.equal(dwS14.presentationSeason, 14);
  assert.equal(dwS14.season, 1);

  const dwClassic = makeSeries({
    id: 'tv-doctor-who-1963',
    tmdbId: '121',
    imdbId: 'tt0056751',
    title: 'Doctor Who (1963)',
    year: 1963,
    seasonsCount: 26,
  });
  const dwClassicS1 = buildEmbedMoviesCanonicalDescriptorSync(dwClassic, { season: 1, episode: 1 });
  assert(dwClassicS1);
  assert.equal(dwClassicS1.embedUrl, 'https://myembed.biz/serie/121/1/1', 'Doctor Who Clássico 1963 deve permanecer isolado em TMDB 121');

  // Diários de uma Apotecária via entrada dividida do AniList (176301 = T2) -> TMDB canônico 220542 (Regra 16)
  const apothecarySplit = makeSeries({
    id: 'anilist-176301',
    tmdbId: undefined,
    imdbId: undefined,
    aniListId: 176301,
    title: 'Kusuriya no Hitorigoto 2nd Season',
    originalTitle: '薬屋のひとりごと 第2期',
    type: ContentType.ANIME,
    mediaFormat: 'series',
    year: 2025,
    seasonsCount: 3,
  });
  const apothDesc = buildEmbedMoviesCanonicalDescriptorSync(apothecarySplit, { season: 2, episode: 1 });
  assert(apothDesc, 'Anime dividido no AniList deve resolver para TMDB canônico da série');
  assert.equal(apothDesc.embedUrl, 'https://myembed.biz/serie/220542/2/1', 'Nunca deve usar AniList ID 176301 na URL do EmbedMovies');

  // Coordenadas inválidas / título sem ID verificável
  assert.equal(buildEmbedMoviesCanonicalDescriptorSync(makeSeries(), { season: 0, episode: 1 }), null, 'Temporada 0/especial não pode gerar URL de episódio regular');
  assert.equal(buildEmbedMoviesCanonicalDescriptorSync(makeSeries(), { season: 1, episode: 0 }), null, 'Episódio 0 deve ser rejeitado');
  assert.equal(
    buildEmbedMoviesCanonicalDescriptorSync(makeMovie({ id: 'custom-homonym', tmdbId: undefined, imdbId: undefined })),
    null,
    'Título sem TMDB/IMDb verificado nunca pode ser resolvido por chute textual'
  );
  console.log('✓ Identidade canônica, eras de Doctor Who e temporadas de animes validadas.');

  // 3. Autorização de reprodução e elegibilidade (Regras 6 e 16)
  console.log('[3/9] Verificando bloqueios de autorização, lançamentos bloqueados, episódios futuros e controle parental...');
  assert.equal(checkEmbedMoviesAuthorization(makeMovie()).authorized, true);
  assert.equal(checkEmbedMoviesAuthorization(makeSeries(), { season: 1, episode: 1 }).authorized, true);

  const lockedResidentEvil = makeMovie({
    id: 'movie-resident-evil-2026',
    tmdbId: '1423191',
    imdbId: 'tt13000574',
    title: 'Resident Evil',
    originalTitle: 'Resident Evil',
    year: 2026,
    releaseDate: '2026-09-18',
    director: 'Zach Cregger',
  });
  const reCheck = checkEmbedMoviesAuthorization(lockedResidentEvil);
  assert.equal(reCheck.authorized, false, 'Título bloqueado temporariamente (Resident Evil 2026) não pode oferecer fallback');

  const scheduledFutureLock = makeMovie({
    id: 'movie-scheduled-lock-future',
    tmdbId: '1368337',
    imdbId: 'tt33764258',
    title: 'Estreia Agendada 2027',
    originalTitle: 'Scheduled Release 2027',
    year: 2027,
    releaseDate: '2027-07-17',
    catalogVisibleFrom: '2027-07-17T00:00:00Z',
  });
  assert.equal(checkEmbedMoviesAuthorization(scheduledFutureLock).authorized, false, 'Título com bloqueio agendado futuro deve ser negado');

  const unavailableStatusMovie = makeMovie({
    id: 'movie-marked-unavailable',
    tmdbId: '888881',
    title: 'Título Indisponível no Catálogo',
    availabilityStatus: 'unavailable',
  });
  assert.equal(checkEmbedMoviesAuthorization(unavailableStatusMovie).authorized, false, 'Título marcado como indisponível no catálogo deve ser negado');

  const bannedItem = makeMovie({ id: 'tt1285241', imdbId: 'tt1285241', tmdbId: '10378', title: 'Big Buck Bunny' });
  assert.equal(checkEmbedMoviesAuthorization(bannedItem).authorized, false, 'Conteúdo banido deve ser negado');

  const futureMovie = makeMovie({ id: 'tmdb-999999', tmdbId: '999999', title: 'Filme Futuro', year: 2029, releaseDate: '2029-05-01' });
  assert.equal(checkEmbedMoviesAuthorization(futureMovie).authorized, false, 'Lançamento futuro não pode oferecer fallback');

  const futureEpCheck = checkEmbedMoviesAuthorization(
    makeSeries(),
    { season: 3, episode: 10 },
    { episodeMetadata: { number: 10, airDate: '2028-04-15' } }
  );
  assert.equal(futureEpCheck.authorized, false);
  assert.equal(futureEpCheck.reason, 'FUTURE_OR_UNAVAILABLE_EPISODE');

  // Regressão crítica: episódio já lançado cujo cache convencional falhou (recordEpisodeSourceFailed)
  // DEVE permanecer autorizado para o fallback de último recurso.
  const airedSeries = makeSeries();
  episodeAvailabilityService.recordEpisodeSourceFailed(airedSeries.id, 1, 1, false);
  const airedAfterConventionalFailure = checkEmbedMoviesAuthorization(
    airedSeries,
    { season: 1, episode: 1 },
    { episodeMetadata: { number: 1, airDate: '2011-04-17', title: 'Winter Is Coming' } }
  );
  assert.equal(
    airedAfterConventionalFailure.authorized,
    true,
    'Episódio já exibido após esgotamento convencional deve continuar elegível ao fallback EmbedMovies'
  );
  episodeAvailabilityService.invalidateEpisode(airedSeries.id, 1, 1);

  const watchPartyCheck = checkEmbedMoviesAuthorization(makeMovie(), null, { isWatchParty: true });
  assert.equal(watchPartyCheck.authorized, false);
  assert.equal(watchPartyCheck.reason, 'WATCH_PARTY_UNSUPPORTED');

  const adultMovie = makeMovie({ id: 'tmdb-77777', tmdbId: '77777', title: 'Filme Adulto +18', isAdult: true, genres: ['Erótico', '+18'] });
  const childProfileCheck = checkEmbedMoviesAuthorization(adultMovie, null, { activeProfile: { id: 'kid-1', isChild: true } });
  assert.equal(childProfileCheck.authorized, false);
  assert.equal(childProfileCheck.reason, 'ADULT_CONTENT_RESTRICTED');
  console.log('✓ Todos os bloqueios de autorização, lançamentos futuros e controle parental aplicados.');

  // 4. Janela modal de consentimento com texto exato (Regras 7, 8 e 9)
  console.log('[4/9] Verificando texto literal da janela modal e comportamento de Voltar/Prosseguir...');
  assert.equal(EMBED_MOVIES_MODAL_COPY.title, 'Reprodução alternativa');
  assert.equal(EMBED_MOVIES_MODAL_COPY.bodyLine1, 'Infelizmente, não encontramos uma fonte compatível com o player do ZapiTV.');
  assert.equal(EMBED_MOVIES_MODAL_COPY.bodyLine2, 'Você ainda pode assistir utilizando um player alternativo, mas ele poderá conter anúncios.');
  assert.equal(EMBED_MOVIES_MODAL_COPY.bodyLine3, 'Deseja prosseguir?');
  assert.equal(EMBED_MOVIES_MODAL_COPY.backButton, 'Voltar');
  assert.equal(EMBED_MOVIES_MODAL_COPY.proceedButton, 'Prosseguir');

  const consentModalSrc = readRepoFile('src/components/player/EmbedFallbackConsentModal.tsx');
  assert(consentModalSrc.includes('EMBED_MOVIES_MODAL_COPY.title'), 'Modal deve exibir título literal');
  assert(consentModalSrc.includes('EMBED_MOVIES_MODAL_COPY.backButton'), 'Modal deve exibir botão Voltar');
  assert(consentModalSrc.includes('EMBED_MOVIES_MODAL_COPY.proceedButton'), 'Modal deve exibir botão Prosseguir');
  assert(consentModalSrc.includes("registerBackHandler('embed-fallback-consent-modal', 380"), 'Modal deve registrar Back handler TV acima da tela de erro (350)');

  const detailModalSrc = readRepoFile('components/ContentDetailModal.tsx');
  assert(detailModalSrc.includes("isPlaying && embedFallbackStage !== 'playing'"), 'ZapiPlayer deve ser desmontado quando player alternativo estiver ativo (Regra 13)');
  assert(detailModalSrc.includes("embedFallbackStage === 'consent' && embedDescriptor"), 'Iframe só deve montar após consentimento explícito em Prosseguir');
  console.log('✓ Modal literal e fluxo Voltar/Prosseguir validados.');

  // 5. Política imutável de sandbox, tela cheia e privacidade (Regras 10, 11, 12 e 20)
  console.log('[5/9] Verificando isolamento estrito do sandbox, allow fullscreen e proteção de URL/credenciais...');
  assert.equal(assertStrictEmbedSandbox(EMBED_MOVIES_SANDBOX_ATTR), true);
  for (const forbidden of EMBED_MOVIES_FORBIDDEN_SANDBOX_TOKENS) {
    assert.equal(
      assertStrictEmbedSandbox(`${EMBED_MOVIES_SANDBOX_ATTR} ${forbidden}`),
      false,
      `Token proibido '${forbidden}' jamais pode ser aceito pelo validador de sandbox`
    );
  }
  assert(EMBED_MOVIES_ALLOW_ATTR.includes('fullscreen'), 'Permissão fullscreen deve estar habilitada');
  assert(!/camera|microphone|geolocation|payment|clipboard/i.test(EMBED_MOVIES_ALLOW_ATTR), 'Permissões sensíveis não devem ser concedidas');
  assert.equal(EMBED_MOVIES_REFERRER_POLICY, 'no-referrer', 'Referrer policy deve ser no-referrer (Regra 20)');

  assert.equal(validateEmbedMoviesUrl('https://myembed.biz/filme/550'), true);
  assert.equal(validateEmbedMoviesUrl('https://myembed.biz/serie/1399/1/1'), true);
  assert.equal(validateEmbedMoviesUrl('https://myembed.biz/filme/550?token=secret'), false, 'URL com query/token deve ser bloqueada');
  assert.equal(validateEmbedMoviesUrl('https://myembed.biz/filme/550#session=abc'), false, 'URL com hash deve ser bloqueada');
  assert.equal(validateEmbedMoviesUrl('https://evil.example/filme/550'), false, 'Origem fora da allowlist deve ser bloqueada');
  assert.equal(validateEmbedMoviesUrl('https://user:pass@myembed.biz/filme/550'), false, 'Credenciais na URL devem ser bloqueadas');
  console.log('✓ Isolamento sandbox, fullscreen e sanitização de URL validados.');

  // 6. Verificação de disponibilidade no servidor, compatibilidade anti-sandbox e política admin (Regras 6, 11, 20 e 21)
  console.log('[6/9] Verificando probe de disponibilidade no backend, rejeições de segurança e toggle admin...');
  assert.equal(validateEmbedMoviesProbeParams({ type: 'movie', id: '550' })?.id, '550');
  assert.equal(validateEmbedMoviesProbeParams({ type: 'series', id: '1399', season: '1', episode: '1' })?.season, 1);
  assert.equal(validateEmbedMoviesProbeParams({ type: 'series', id: '1399', season: '0', episode: '1' }), null);
  assert.equal(validateEmbedMoviesProbeParams({ type: 'movie', id: '../etc/passwd' }), null);
  assert.equal(buildOfficialEmbedMoviesUrl({ mediaType: 'movie', id: '550' }), 'https://myembed.biz/filme/550');

  assert.equal(inspectFrameHeadersCompatibility({ xFrameOptions: 'SAMEORIGIN' }).compatible, false);
  assert.equal(inspectFrameHeadersCompatibility({ xFrameOptions: 'DENY' }).compatible, false);
  assert.equal(inspectFrameHeadersCompatibility({ contentSecurityPolicy: "frame-ancestors 'self'" }).compatible, false);
  assert.equal(inspectFrameHeadersCompatibility({ contentSecurityPolicy: 'frame-ancestors *' }).compatible, true);

  assert.equal(inspectEmbedUpstreamHtml('<html><body>Please disable sandbox to watch</body></html>').reason, 'SANDBOX_INCOMPATIBLE');
  assert.equal(inspectEmbedUpstreamHtml('<html><title>Investidor.blog</title><body>Artigo financeiro longo o suficiente para passar no tamanho mínimo</body></html>').reason, 'UPSTREAM_DECOY_OR_UNAVAILABLE');
  assert.equal(
    inspectEmbedUpstreamHtml('<!doctype html><html><head><title>Video Player</title></head><body><iframe id="video-player" src="https://playerflix.ink/filme/550"></iframe></body></html>').compatible,
    true
  );

  // Admin desabilitado globalmente -> 0 requisições externas (Regra 21)
  clearEmbedMoviesProbeCache();
  let fetchCalledWhenDisabled = false;
  const disabledProbe = await probeEmbedMoviesUpstream(
    { type: 'movie', id: '550' },
    {
      readPolicyImpl: async () => ({ configured: true, enabled: false, version: 2, updatedAt: null }),
      fetchImpl: (async () => {
        fetchCalledWhenDisabled = true;
        throw new Error('should not fetch');
      }) as any,
    }
  );
  assert.equal(disabledProbe.available, false);
  assert.equal(disabledProbe.reason, 'DISABLED_BY_ADMIN');
  assert.equal(fetchCalledWhenDisabled, false, 'Quando desativado no admin, nunca deve consultar o provedor externo');

  // Probe bem-sucedido sem vazar credenciais/cookies/referer (Regra 20)
  clearEmbedMoviesProbeCache();
  let capturedHeaders: Record<string, string> = {};
  const okProbe = await probeEmbedMoviesUpstream(
    { type: 'movie', id: '550' },
    {
      bypassCache: true,
      readPolicyImpl: async () => ({ configured: true, enabled: true, version: 1, updatedAt: null }),
      fetchImpl: (async (_url: any, init: any) => {
        capturedHeaders = init?.headers || {};
        return new Response(
          '<!doctype html><html><head><title>Video Player</title></head><body><iframe id="video-player" src="https://playerflix.ink/filme/550"></iframe></body></html>',
          { status: 200, headers: { 'content-type': 'text/html' } }
        );
      }) as any,
    }
  );
  assert.equal(okProbe.available, true);
  assert.equal(okProbe.sandboxCompatible, true);
  assert.equal(okProbe.embedUrl, 'https://myembed.biz/filme/550');
  const headerKeysLower = Object.keys(capturedHeaders).map((k) => k.toLowerCase());
  assert(!headerKeysLower.includes('authorization'), 'Probe nunca deve enviar Authorization');
  assert(!headerKeysLower.includes('cookie'), 'Probe nunca deve enviar Cookie');
  assert(!headerKeysLower.includes('referer'), 'Probe nunca deve enviar Referer do ZapiTV');

  // Probe bloqueado por X-Frame-Options (Regra 11)
  const blockedProbe = await probeEmbedMoviesUpstream(
    { type: 'movie', id: '551' },
    {
      bypassCache: true,
      readPolicyImpl: async () => ({ configured: true, enabled: true, version: 1, updatedAt: null }),
      fetchImpl: (async () =>
        new Response('<html><body><iframe src="https://playerflix.ink/filme/551"></iframe></body></html>', {
          status: 200,
          headers: { 'x-frame-options': 'SAMEORIGIN' },
        })) as any,
    }
  );
  assert.equal(blockedProbe.available, false);
  assert.equal(blockedProbe.reason, 'FRAME_BLOCKED_BY_XFO');

  // Fluxo completo cliente evaluateEmbedMoviesFallback com mock de backend
  const clientEvalOk = await evaluateEmbedMoviesFallback(makeMovie(), null, {
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          available: true,
          sandboxCompatible: true,
          embedUrl: 'https://myembed.biz/filme/550',
          reason: 'VERIFIED_REACHABLE',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )) as any,
  });
  assert.equal(clientEvalOk.eligible, true);
  assert.equal(clientEvalOk.available, true);
  assert.equal(clientEvalOk.audioClassification, 'unknown');
  assert.equal(clientEvalOk.isDubbedPtBr, false);
  assert.equal(clientEvalOk.supportsDocumentedProgressSync, false);

  const clientEvalDisabled = await evaluateEmbedMoviesFallback(makeMovie(), null, {
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({ available: false, sandboxCompatible: false, reason: 'DISABLED_BY_ADMIN' }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )) as any,
  });
  assert.equal(clientEvalDisabled.available, false);
  assert.equal(clientEvalDisabled.reason, 'DISABLED_BY_ADMIN');
  console.log('✓ Probe backend, isolamento de cabeçalhos e desativação global validados.');

  // 7. Regras 17, 18 e 23 — sem classificação PT-BR falsa, sem progresso simulado, sem confirmação falsa por onLoad
  console.log('[7/9] Verificando ausência de rótulo PT-BR falso, progresso simulado e confirmação falsa de reprodução...');
  assert.equal(EMBED_MOVIES_CAPABILITIES.audioClassification, 'unknown');
  assert.equal(EMBED_MOVIES_CAPABILITIES.isDubbedPtBr, false);
  assert.equal(EMBED_MOVIES_CAPABILITIES.supportsDocumentedProgressSync, false);
  assert.equal(EMBED_MOVIES_CAPABILITIES.treatsIframeLoadAsPlaybackConfirmed, false);

  const embedPlayerSrc = readRepoFile('src/components/player/EmbedFallbackPlayer.tsx');
  assert(!embedPlayerSrc.includes('saveProgress'), 'EmbedFallbackPlayer NUNCA pode simular/salvar progresso de retomada');
  assert(!embedPlayerSrc.includes('observePlayback'), 'EmbedFallbackPlayer NUNCA pode chamar observePlayback');
  assert(!embedPlayerSrc.includes('reportPlaybackConfirmed'), 'EmbedFallbackPlayer NUNCA pode confirmar reprodução via onLoad');
  assert(!embedPlayerSrc.includes('reportPlaybackStable'), 'EmbedFallbackPlayer NUNCA pode reportar reprodução estável');
  assert(!embedPlayerSrc.includes('reportSourceEvidence'), 'EmbedFallbackPlayer NUNCA pode gravar evidência positiva no sourceMemory');
  assert(!embedPlayerSrc.includes('PLAYBACK_CONFIRMED'), 'EmbedFallbackPlayer NUNCA pode emitir PLAYBACK_CONFIRMED');
  const embedPlayerWithoutComments = embedPlayerSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert(!/\b(?:Dublado|PT-BR)\b/i.test(embedPlayerWithoutComments), 'EmbedFallbackPlayer não pode rotular reprodução como Dublado/PT-BR sem evidência');
  assert(embedPlayerSrc.includes('data-playback-confirmed="false"'), 'Estado do iframe deve declarar explicitamente reprodução não confirmada');
  assert(embedPlayerSrc.includes("loaded_unconfirmed"), 'onLoad deve transitar apenas para loaded_unconfirmed');
  console.log('✓ Nenhuma simulação de progresso, rótulo PT-BR infundado ou confirmação falsa encontrada.');

  // 8. Regra 13, 14, 15 e 19 — sem controles sobrepostos, Voltar independente, Fire TV e teardown completo
  console.log('[8/9] Verificando botão Voltar independente, ausência de sobreposição, timeout e teardown completo...');
  assert(embedPlayerSrc.includes('data-testid="embed-fallback-header"'), 'Header dedicado do ZapiTV deve existir fora do iframe');
  assert(embedPlayerSrc.includes('data-testid="embed-fallback-exit-btn"'), 'Botão Voltar do ZapiTV deve ser independente');
  assert(embedPlayerSrc.includes('sandbox={EMBED_MOVIES_SANDBOX_ATTR}'), 'Iframe deve usar estritamente EMBED_MOVIES_SANDBOX_ATTR');
  assert(embedPlayerSrc.includes('referrerPolicy={EMBED_MOVIES_REFERRER_POLICY}'), 'Iframe deve usar referrerPolicy no-referrer');
  assert(embedPlayerSrc.includes("frame.src = 'about:blank'"), 'Desmontagem do iframe deve limpar src para about:blank');
  assert(embedPlayerSrc.includes("registerBackHandler('embed-fallback-player', 390"), 'Player alternativo deve registrar Back handler de alta prioridade (390) para TV/Fire TV');
  assert(
    embedPlayerSrc.includes('setIsSlowLoad(true)') || embedPlayerSrc.includes("setLifecycleState('timeout')"),
    'Player alternativo deve tratar timeout/lentidão de carregamento'
  );
  console.log('✓ UI dedicada sem sobreposição, navegação TV e desmontagem completa validados.');

  // 9. Regra 21 — Opção administrativa global no AdminView e rotas protegidas no servidor
  console.log('[9/9] Verificando controle global no AdminView e proteção administrativa nas rotas...');
  const adminViewSrc = readRepoFile('components/AdminView.tsx');
  assert(adminViewSrc.includes('data-testid="admin-embed-movies-toggle"'), 'AdminView deve conter controle para ativar/desativar fallback');
  assert(adminViewSrc.includes('saveEmbedMoviesFallbackSetting'), 'AdminView deve persistir opção global via API administrativa');

  const dbRoutesSrc = readRepoFile('src/server/database/routes.ts');
  assert(dbRoutesSrc.includes("'/global-settings/embed-movies-fallback'"), 'Rotas globais do fallback devem existir em databaseRouter');
  assert(
    dbRoutesSrc.includes("databaseRouter.put('/global-settings/embed-movies-fallback'") &&
      dbRoutesSrc.includes('authenticateAdmin(req.header(\'authorization\'), req)'),
    'Escrita da flag global deve exigir authenticateAdmin'
  );

  const serverSrc = readRepoFile('server.ts');
  assert(serverSrc.includes("'/api/fallback/embedmovies/check'") || serverSrc.includes('"/api/fallback/embedmovies/check"'), 'Endpoint de checagem deve estar montado em server.ts');
  console.log('✓ Painel administrativo e segurança de rotas validados.');

  console.log('\n========================================================================');
  console.log('  TODOS OS 9 BLOCOS DE TESTES DO FALLBACK EMBEDMOVIES PASSARAM!        ');
  console.log('========================================================================');
}

runTests().catch((err) => {
  console.error('❌ Falha no teste EmbedMovies fallback:', err);
  process.exit(1);
});
