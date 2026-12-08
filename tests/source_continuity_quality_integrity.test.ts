import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ContentItem, ContentType } from '../types';
import { StremioStream } from '../src/core/stremio/stremioTypes';
import {
  computeEffectiveResolutionHeight,
  evaluateRuntimeMediaIntegrity,
  evaluateSourceQualityEligibility,
  sanitizeDiagnosticString,
} from '../src/core/quality/mediaQualityPolicy';
import { CamBlockerEngine } from '../src/core/catalog/CamBlockerEngine';
import { theatricalFilterService } from '../src/core/catalog/theatricalFilterService';
import { streamValidator } from '../src/core/providers/streamValidator';
import { sourceSelectionService } from '../src/core/selection/sourceSelectionService';
import { smartSourceRanker } from '../src/core/stream-engine/smartSourceRanker';
import { progressiveSourceValidator } from '../src/core/stream-engine/progressiveSourceValidator';
import { smartStreamOrchestrator } from '../src/core/stream-engine/smartStreamOrchestrator';
import { sourceQualityMemory } from '../src/core/stream-engine/sourceQualityMemory';
import { providerScheduler } from '../src/core/stream-engine/providerScheduler';
import { classifyFailureCategory } from '../src/core/stream-engine/sourceStateMachine';
import {
  buildStableSourceIdentity,
  isSameUnderlyingMediaRoute,
  sourceContinuityStore,
} from '../src/core/providers/sourceIdentity';
import {
  prioritizeRememberedSources,
  sourceReference,
  type RememberedSource,
} from '../src/core/providers/sourceMemory';
import {
  clearProblematicSources,
  isSourcePlayableHere,
  isSourceTemporarilyProblematic,
  markSourceTemporarilyProblematic,
} from '../src/core/providers/sourceReadiness';
import { mediaSourceValidationService } from '../src/core/providers/mediaSourceValidationService';
import { audioPreferenceService } from '../src/core/audio/audioPreferenceService';
import { playbackOptimizerService } from '../src/core/playback/PlaybackOptimizerService';
import { diagnosticService } from '../src/core/catalog/DiagnosticService';
import { canonicalIdentityService } from '../src/core/identity/canonicalIdentity';
import { checkEmbedMoviesAuthorization } from '../src/core/fallback/embedMoviesFallbackService';
import { inspectEmbedUpstreamHtml } from '../src/server/fallback/embedMoviesPolicy';
import { createDatabase } from '../src/server/database/client';
import { migrateDatabase } from '../src/server/database/migrations';
import {
  issueSourceTicket,
  listRememberedSources,
  recordSourceEvidence,
  validSourceDescriptor,
} from '../src/server/database/sourceMemory';
import { trustedTimeService } from '../src/core/time/trustedTimeService';

const odysseyItem: ContentItem = {
  id: 'movie-a-odisseia-2026',
  tmdbId: '1368337',
  imdbId: 'tt33764258',
  title: 'A Odisseia',
  originalTitle: 'The Odyssey',
  type: ContentType.MOVIE,
  mediaFormat: 'movie',
  year: 2026,
  releaseDate: '2026-07-16',
  catalogVisibleFrom: '2026-11-20T00:00:00-03:00',
  image: 'https://image.tmdb.org/t/p/w500/odyssey.jpg',
  rating: 8.6,
};

const odysseyIdentity = canonicalIdentityService.buildIdentity(odysseyItem);

async function runSuite() {
  console.log('=== ZapiTV | Suíte Definitiva de Continuidade, Identidade, Qualidade e Disponibilidade ===\n');
  trustedTimeService.setMockTime('2026-12-03T12:00:00-03:00');

  try {
    // -------------------------------------------------------------------------
    // 1. Regressão Real de "A Odisseia": FenixFlix CAM vs 1080p/4K Digital em TODOS os portões
    // -------------------------------------------------------------------------
    console.log('1. Validando bloqueio categórico de FenixFlix CAM e variações CAM/TS/TC/SCR/Workprint/1xBet...');
    const realFenixCam: StremioStream = {
      name: 'FenixFlix CAM',
      title: '🐦‍🔥 A Odisseia\n🇧🇷 Dublado\n⚡ Zeus',
      url: 'https://fenixflix.example.test/r/hf_cam_token_1',
      providerId: 'fenixflix-animes',
      sourceType: 'mp4',
      behaviorHints: { bingeGroup: 'fenixflix-zeus' }
    };
    const realFenixFhd: StremioStream = {
      name: 'FenixFlix 1080p',
      title: '🐦‍🔥 A Odisseia\n🇧🇷 Dublado\n⚡ Zeus',
      url: 'https://fenixflix.example.test/r/hf_fhd_token_1',
      providerId: 'fenixflix-animes',
      sourceType: 'mp4',
      quality: '1080p',
      behaviorHints: { bingeGroup: 'fenixflix-zeus' }
    };
    const sneakyCamVariants: StremioStream[] = [
      realFenixCam,
      { name: 'AddonA', title: 'The_Odyssey_2026_1080p_HDCAM_WEB-DL_Dublado', url: 'https://cdn.test/a.mp4', providerId: 'fenixflix-animes' },
      { name: 'AddonB', title: 'A Odisseia 2026 TS Dublado 1080p', url: 'https://cdn.test/b.mp4', providerId: 'fenixflix-animes' },
      { name: 'AddonC', title: 'A Odisseia (2026) HD-TC 4K Dublado', url: 'https://cdn.test/c.mp4', providerId: 'fenixflix-animes' },
      { name: 'AddonD', title: 'A Odisseia (2026) [SCR] 1080p', url: 'https://cdn.test/d.mp4', providerId: 'fenixflix-animes' },
      { name: 'AddonE', title: 'A Odisseia Workprint 1080p Dublado', url: 'https://cdn.test/e.mp4', providerId: 'fenixflix-animes' },
      { name: 'AddonF', title: 'A Odisseia PreDVD R5 Line Audio', url: 'https://cdn.test/f.mp4', providerId: 'fenixflix-animes' },
      { name: 'AddonG', title: 'A Odisseia 1080p 1xBet PromoCode', url: 'https://cdn.test/g.mp4', providerId: 'fenixflix-animes' },
      { name: 'AddonH', title: 'A Odisseia 1080p 1win BetNacional', url: 'https://cdn.test/h.mp4', providerId: 'fenixflix-animes' },
      { name: 'AddonI', title: 'A Odisseia 2026 Gravado no Cinema Full HD', url: 'https://cdn.test/i.mp4', providerId: 'fenixflix-animes' },
      { name: 'AddonJ', title: 'A Odisseia (2026) 1080p', description: 'CAMRip áudio de cinema', url: 'https://cdn.test/j.mp4', providerId: 'fenixflix-animes' },
      { name: 'AddonK', title: 'A Odisseia (2026) 1080p', url: 'https://cdn.test/odyssey-hdcam.mp4', providerId: 'fenixflix-animes' },
      { name: 'AddonL', title: 'A Odisseia (2026)', behaviorHints: { filename: 'The_Odyssey_2026_HD-CAM_1080p.mkv' }, url: 'https://cdn.test/l.mp4', providerId: 'fenixflix-animes' },
    ];

    for (const bad of sneakyCamVariants) {
      const qEval = evaluateSourceQualityEligibility(bad, { targetTitle: odysseyItem.title, originalTitle: odysseyItem.originalTitle, mediaType: 'movie' });
      assert.equal(qEval.eligible, false, `Deveria bloquear fonte proibida: ${bad.name} | ${bad.title}`);
      assert.equal(CamBlockerEngine.isCamStream(bad, odysseyItem), true, `CamBlockerEngine deveria bloquear: ${bad.name} | ${bad.title}`);
      assert.equal(isSourcePlayableHere(bad), false, `sourceReadiness deveria bloquear: ${bad.name} | ${bad.title}`);
      const selEval = sourceSelectionService.evaluateStream(bad, { hasExternalPtSub: true, identity: odysseyIdentity });
      assert.ok(selEval.score < 0, `sourceSelectionService deveria eliminar antes do score: ${bad.name} | ${bad.title}`);
    }

    // Stream legítimo Full HD deve passar em todos os portões
    const fhdEval = evaluateSourceQualityEligibility(realFenixFhd, { targetTitle: odysseyItem.title, originalTitle: odysseyItem.originalTitle, mediaType: 'movie' });
    assert.equal(fhdEval.eligible, true);
    assert.equal(fhdEval.releaseTier, 'fhd_digital');
    assert.equal(CamBlockerEngine.isCamStream(realFenixFhd, odysseyItem), false);

    // filterCleanStreams elimina todos os CAMs mantendo apenas FHD
    const filteredClean = streamValidator.filterCleanStreams([...sneakyCamVariants, realFenixFhd], odysseyItem.title, odysseyItem.originalTitle);
    assert.equal(filteredClean.length, 1);
    assert.equal(filteredClean[0].url, realFenixFhd.url);

    // SmartSourceRanker elimina CAMs antes da pontuação (mesmo com dublagem PT-BR)
    const session = smartStreamOrchestrator.createSession(odysseyItem);
    const l1Cam = progressiveSourceValidator.validateLayer1(realFenixCam, session.context, odysseyIdentity);
    assert.equal(l1Cam.candidate.state, 'REJECTED');
    const l1Fhd = progressiveSourceValidator.validateLayer1(realFenixFhd, session.context, odysseyIdentity);
    assert.equal(l1Fhd.candidate.state, 'IDENTITY_VERIFIED');
    const rankedSmart = smartSourceRanker.rank([l1Cam.candidate, l1Fhd.candidate], { mediaFormat: 'movie', preferDubbed: true });
    assert.equal(rankedSmart[0].stream.url, realFenixFhd.url);
    assert.equal(rankedSmart[1].scoreBreakdown.eliminated, true);
    smartStreamOrchestrator.disposeSession(session.context.requestId);

    // -------------------------------------------------------------------------
    // 2. Proteção contra falsos positivos: filme "Cam (2018)", HLS .ts, ultrawide 2.39:1
    // -------------------------------------------------------------------------
    console.log('2. Validando ausência de falsos positivos (título "Cam", segmento HLS .ts, cinema 2.39:1)...');
    const camMovieStream: StremioStream = {
      name: 'Provider 1080p',
      title: 'Cam (2018) 1080p WEB-DL x264',
      url: 'https://cdn.test/movies/cam-2018-1080p.mp4',
      providerId: 'froststream-http'
    };
    assert.equal(evaluateSourceQualityEligibility(camMovieStream, { targetTitle: 'Cam', mediaType: 'movie' }).eligible, true);
    assert.equal(
      evaluateSourceQualityEligibility({ name: 'Provider', title: 'Cam 2018 HDCAM', url: 'https://cdn.test/x.mp4' }, { targetTitle: 'Cam', mediaType: 'movie' }).eligible,
      false
    );
    assert.equal(
      evaluateSourceQualityEligibility({ name: 'HLS 1080p', title: 'A Odisseia 1080p WEB-DL', url: 'https://cdn.test/hls/seg001.ts' }, { targetTitle: 'A Odisseia', mediaType: 'movie' }).eligible,
      true
    );
    const ultrawide = computeEffectiveResolutionHeight(1920, 800);
    assert.equal(ultrawide.height, 1080);
    assert.equal(ultrawide.label, '1080p');

    // -------------------------------------------------------------------------
    // 3. Requisito 54: Identidade distinta para 2 arquivos diferentes com MESMO título, nome, resolução e provedor
    //    E mesma identidade para token assinado renovado (?token=OLD -> ?token=NEW)
    // -------------------------------------------------------------------------
    console.log('3. Validando distinção de arquivos idênticos em metadados (Req 54) e renovação de token assinado...');
    const fileA_oldToken: StremioStream = {
      name: 'FenixFlix 1080p',
      title: 'A Odisseia (2026) Dublado 1080p',
      quality: '1080p',
      providerId: 'fenixflix-animes',
      sourceType: 'mp4',
      url: 'https://cdn.example.test/assets/odyssey_master_a.mp4?token=EXPIRED_111&expires=1000'
    };
    const fileA_newToken: StremioStream = {
      ...fileA_oldToken,
      url: 'https://cdn.example.test/assets/odyssey_master_a.mp4?token=FRESH_222&expires=9999'
    };
    const fileB_sameMeta: StremioStream = {
      ...fileA_oldToken,
      url: 'https://cdn.example.test/assets/odyssey_alt_b.mp4?token=FRESH_333&expires=9999'
    };

    const idA1 = buildStableSourceIdentity(fileA_oldToken);
    const idA2 = buildStableSourceIdentity(fileA_newToken);
    const idB = buildStableSourceIdentity(fileB_sameMeta);

    assert.equal(idA1.sourceFingerprint, idA2.sourceFingerprint, 'Token renovado do mesmo arquivo deve gerar o MESMO sourceFingerprint');
    assert.equal(idA1.providerFileId, idA2.providerFileId, 'Token renovado do mesmo arquivo deve gerar o MESMO providerFileId');
    assert.notEqual(idA1.sourceFingerprint, idB.sourceFingerprint, 'Arquivos distintos com mesmo título/nome/resolução/provedor DEVEM ter sourceFingerprint distinto');
    assert.notEqual(idA1.providerFileId, idB.providerFileId, 'Arquivos distintos DEVEM ter providerFileId distinto');
    assert.equal(isSameUnderlyingMediaRoute(fileA_oldToken.url, fileA_newToken.url), true);
    assert.equal(isSameUnderlyingMediaRoute(fileA_oldToken.url, fileB_sameMeta.url), false);
    assert.ok(!idA1.sourceFingerprint.includes('EXPIRED_111') && !idA1.sourceRef.includes('http'), 'Identidade nunca pode conter URL ou token');

    // -------------------------------------------------------------------------
    // 4. Token expirado (?token=OLD) NÃO pode bloquear token renovado (?token=NEW) em sourceReadiness!
    // -------------------------------------------------------------------------
    console.log('4. Validando que token expirado (?token=OLD) NÃO bloqueia token renovado (?token=NEW)...');
    clearProblematicSources();
    markSourceTemporarilyProblematic(fileA_oldToken.url!, 'Erro HTTP 403 token expirado');
    assert.equal(isSourceTemporarilyProblematic(fileA_oldToken.url!), true, 'URL com token antigo expirado deve ficar em cooldown');
    assert.equal(isSourceTemporarilyProblematic(fileA_newToken.url!), false, 'URL com token renovado NÃO pode ser bloqueada pelo token antigo!');
    assert.equal(isSourcePlayableHere(fileA_newToken), true);

    // Cancelamento voluntário JAMAIS marca fonte como problemática
    markSourceTemporarilyProblematic(fileB_sameMeta.url!, 'USER_CANCELLED pelo usuário');
    assert.equal(isSourceTemporarilyProblematic(fileB_sameMeta.url!), false);
    clearProblematicSources();

    // -------------------------------------------------------------------------
    // 5. Continuidade da versão confirmada: fechar e reabrir recupera exatamente o Arquivo A (mesmo após token renovado)
    // -------------------------------------------------------------------------
    console.log('5. Validando continuidade exata da versão confirmada após fechar/reabrir e seleção sem downgrade...');
    sourceContinuityStore.clearAllForTest();
    const recorded = sourceContinuityStore.recordConfirmedVersion(
      { canonicalId: odysseyIdentity.canonicalId!, mediaType: 'movie', season: 0, episode: 0 },
      fileA_oldToken,
      { observedWidth: 1920, observedHeight: 1080, observedDurationSec: 10320, observedAudioLanguage: 'pt-BR', targetTitle: odysseyItem.title }
    );
    assert.ok(recorded, 'Versão FHD válida deve ser gravada na memória de continuidade');
    assert.equal(recorded!.releaseTier, 'fhd_digital');
    assert.equal(recorded!.observedDurationSec, 10320);

    // Tentar gravar CAM na continuidade deve ser rejeitado
    const camRecordAttempt = sourceContinuityStore.recordConfirmedVersion(
      { canonicalId: odysseyIdentity.canonicalId!, mediaType: 'movie', season: 0, episode: 0 },
      realFenixCam,
      { observedWidth: 1920, observedHeight: 1080, observedDurationSec: 10000 }
    );
    assert.equal(camRecordAttempt, null, 'CAM jamais pode sobrescrever a memória de continuidade!');

    // Ao reabrir com [fileB, realFenixCam, fileA_newToken], fileA_newToken vence em 1º lugar e CAM é removido!
    const confirmedOnReopen = sourceContinuityStore.getConfirmedVersion({
      canonicalId: odysseyIdentity.canonicalId!,
      mediaType: 'movie',
      season: 0,
      episode: 0
    });
    assert.ok(confirmedOnReopen);
    const prioritized = prioritizeRememberedSources([fileB_sameMeta, realFenixCam, fileA_newToken], [], confirmedOnReopen);
    assert.equal(prioritized.length, 2, 'CAM deve ser eliminado durante priorização por memória');
    assert.equal(prioritized[0].url, fileA_newToken.url, 'Versão exatamente confirmada anteriormente (com token renovado) deve assumir o 1º lugar!');

    // -------------------------------------------------------------------------
    // 6. Requisito 55: Registros legados de CAM em memória coletiva não passam após atualização
    // -------------------------------------------------------------------------
    console.log('6. Validando bloqueio de registros legados de CAM (Req 55)...');
    const legacyCamRemembered: RememberedSource = {
      providerId: 'fenixflix-animes',
      sourceRef: sourceReference(realFenixCam),
      score: 999,
      audioLanguage: 'pt-BR',
      quality: '1080p',
      trusted: true
    };
    const afterLegacyMem = prioritizeRememberedSources([realFenixCam, fileA_newToken], [legacyCamRemembered]);
    assert.equal(afterLegacyMem.length, 1);
    assert.equal(afterLegacyMem[0].url, fileA_newToken.url);

    // -------------------------------------------------------------------------
    // 7. Cache bypass no sourceSelectionService (corrige bug de selectionCache descartando URLs frescas)
    // -------------------------------------------------------------------------
    console.log('7. Validando que bypassCache no sourceSelectionService não devolve URLs antigas...');
    sourceSelectionService.clearRankingCache();
    const firstRanked = sourceSelectionService.rankStreams([fileA_oldToken], {
      hasExternalPtSub: true,
      identity: odysseyIdentity,
      cacheKey: 'odyssey_test_cache'
    });
    assert.equal(firstRanked[0].url, fileA_oldToken.url);
    const refreshedRanked = sourceSelectionService.rankStreams([fileA_newToken], {
      hasExternalPtSub: true,
      identity: odysseyIdentity,
      cacheKey: 'odyssey_test_cache',
      bypassCache: true
    });
    assert.equal(refreshedRanked[0].url, fileA_newToken.url, 'bypassCache deve retornar o token fresco, nunca a URL antiga em cache!');

    // -------------------------------------------------------------------------
    // 8. Falso positivo de dublagem PT-BR eliminado ("Torrentio Brazuca" sem dublagem explícita)
    // -------------------------------------------------------------------------
    console.log('8. Validando eliminação de falso positivo de dublagem PT-BR...');
    const brazucaEnglishStream: StremioStream = {
      name: 'Torrentio Brazuca 1080p',
      title: 'The Odyssey 2026 1080p WEB-DL English',
      url: 'https://cdn.test/en-webdl.mp4',
      providerId: 'torrentio-brazuca'
    };
    const audioEvalEn = audioPreferenceService.analyzeAudio(brazucaEnglishStream);
    assert.equal(audioEvalEn.isDubbed, false, '"Torrentio Brazuca" sem indicador explícito de dublagem NÃO pode ser marcado como dublado');
    assert.equal(audioEvalEn.isPtBr, false);

    // -------------------------------------------------------------------------
    // 9. SourceQualityMemory sem dupla contagem + USER_CANCELLED/HTTP_AUTH não penalizam
    // -------------------------------------------------------------------------
    console.log('9. Validando SourceQualityMemory (sem double-count) e neutralidade de USER_CANCELLED/HTTP_AUTH...');
    sourceQualityMemory.clearAllForTest();
    const memDim = {
      providerId: 'fenixflix-animes',
      deviceProfileKey: 'desktop:chrome:balanced',
      mediaFormat: 'movie' as const,
      protocol: 'http_direct' as const,
      compatProfile: 'mp4:h264:aac'
    };
    sourceQualityMemory.recordPlaybackConfirmed(memDim, { ttffMs: 650, watchDurationMs: 2000 });
    sourceQualityMemory.recordPlaybackStable(memDim, { watchDurationMs: 15000, bufferingMs: 0 });
    sourceQualityMemory.recordFailure(memDim, { phase: 'startup', category: 'USER_CANCELLED' });
    sourceQualityMemory.recordFailure(memDim, { phase: 'startup', category: 'HTTP_AUTH' });
    const memRec = sourceQualityMemory.getRecord(memDim);
    assert.ok(memRec);
    assert.equal(memRec!.confirmedPlaybacks, 1, 'confirmedPlaybacks não pode ser duplicado por reportPlaybackStable');
    assert.equal(memRec!.stablePlaybacks, 1);
    assert.equal(memRec!.startupFailures, 0, 'USER_CANCELLED e HTTP_AUTH não devem incrementar startupFailures');

    // MIME_INVALID não pode mais disparar quarentena permanente zero-TTL em localStorage
    const mimeClass = classifyFailureCategory({ isHtmlOn200: true, message: 'text/html' });
    assert.equal(mimeClass.category, 'MIME_INVALID');
    assert.equal(mimeClass.quarantineSource, false, 'MIME_INVALID por URL expirada não deve banir permanentemente em localStorage');

    // -------------------------------------------------------------------------
    // 10. Integridade em tempo de reprodução & preservação segura de progresso (Req 36)
    // -------------------------------------------------------------------------
    console.log('10. Validando detecção de divergência de duração/edição e proteção de progresso...');
    const mismatchCheck = evaluateRuntimeMediaIntegrity({
      mediaType: 'movie',
      videoWidth: 1920,
      videoHeight: 1080,
      durationSec: 7200, // 2h em vez de 2h52m
      previousConfirmed: { observedHeight: 1080, observedDurationSec: 10320 }
    });
    assert.equal(mismatchCheck.isEditionDurationMismatch, true);
    assert.equal(mismatchCheck.seekSafe, false, 'Edição com duração divergente não pode aplicar seek cego nem marcar 100% concluído');

    const trailerCheck = evaluateRuntimeMediaIntegrity({
      mediaType: 'movie',
      videoWidth: 1920,
      videoHeight: 1080,
      durationSec: 145,
      expectedRuntimeSec: 10320
    });
    assert.equal(trailerCheck.isTrailerOrSample, true);
    assert.equal(trailerCheck.seekSafe, false);

    // -------------------------------------------------------------------------
    // 11. EmbedMovies não dispara em falha transitória (INCONCLUSIVE) nem em HTML CAM/1xBet
    // -------------------------------------------------------------------------
    console.log('11. Validando política restritiva do fallback EmbedMovies...');
    const embedTransient = checkEmbedMoviesAuthorization(odysseyItem, null, { verificationState: 'INCONCLUSIVE' });
    assert.equal(embedTransient.authorized, false);
    assert.equal(embedTransient.reason, 'TRANSIENT_FAILURE_RETRY_CONVENTIONAL');

    const embedInTheatersCam = checkEmbedMoviesAuthorization(
      { ...odysseyItem, inTheaters: true },
      null,
      { verificationState: 'UNAVAILABLE', allConventionalBlockedAsCam: true }
    );
    assert.equal(embedInTheatersCam.authorized, false);
    assert.equal(embedInTheatersCam.reason, 'THEATRICAL_CAM_ONLY_BLOCKED');

    const embedCamOnlyNoFlag = checkEmbedMoviesAuthorization(
      { ...odysseyItem, inTheaters: undefined },
      null,
      { verificationState: 'UNAVAILABLE', allConventionalBlockedAsCam: true }
    );
    assert.equal(embedCamOnlyNoFlag.authorized, false, 'EmbedMovies não pode contornar bloqueio CAM-only mesmo sem flag inTheaters');
    assert.equal(embedCamOnlyNoFlag.reason, 'THEATRICAL_CAM_ONLY_BLOCKED');
    assert.equal(embedInTheatersCam.reason, 'THEATRICAL_CAM_ONLY_BLOCKED');

    assert.equal(inspectEmbedUpstreamHtml('<html><body><div id="video-player">HDCAM 1xBet</div><iframe src="x"></iframe></body></html>').compatible, false);

    // -------------------------------------------------------------------------
    // 12. Isolamento de episódios de séries e animes na continuidade (Apotecária S01E01 vs S02E01)
    // -------------------------------------------------------------------------
    console.log('12. Validando isolamento por temporada/episódio na continuidade de animes/séries...');
    const apoS1E1: StremioStream = { name: 'FenixFlix 1080p', title: 'Apothecary Diaries S01E01 Dublado', url: 'https://cdn.test/apo-s1e1.mp4', providerId: 'fenixflix-animes' };
    const apoS2E1: StremioStream = { name: 'FenixFlix 1080p', title: 'Apothecary Diaries S02E01 Dublado', url: 'https://cdn.test/apo-s2e1.mp4', providerId: 'fenixflix-animes' };
    sourceContinuityStore.recordConfirmedVersion({ canonicalId: 'anime:tmdb:210482', mediaType: 'anime', season: 1, episode: 1 }, apoS1E1, { observedHeight: 1080, observedDurationSec: 1440 });
    const s2Check = sourceContinuityStore.getConfirmedVersion({ canonicalId: 'anime:tmdb:210482', mediaType: 'anime', season: 2, episode: 1 });
    assert.equal(s2Check, null, 'Memória da T1E1 jamais pode vazar para T2E1');
    const s1Check = sourceContinuityStore.getConfirmedVersion({ canonicalId: 'anime:tmdb:210482', mediaType: 'anime', season: 1, episode: 1 });
    assert.ok(s1Check && s1Check.sourceFingerprint === buildStableSourceIdentity(apoS1E1).sourceFingerprint);
    assert.notEqual(buildStableSourceIdentity(apoS1E1).sourceFingerprint, buildStableSourceIdentity(apoS2E1).sourceFingerprint);

    // -------------------------------------------------------------------------
    // 13. Sanitização de diagnósticos e telemetria (ZERO vazamento de URL/token/cookie/email)
    // -------------------------------------------------------------------------
    console.log('13. Validando sanitização de telemetria e ausência de vazamento de URLs/tokens/PII...');
    diagnosticService.clearPlaybackDecisionsForTest();
    diagnosticService.recordPlaybackDecision({
      canonicalId: 'movie:imdb:tt33764258',
      providerId: 'fenixflix-animes',
      eventType: 'rejected',
      reason: 'Falha em https://secret.cdn.test/movie.mp4?token=SUPERSECRET123&cookie=abc user@example.com Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig'
    });
    const decisions = diagnosticService.getPlaybackDecisions('tt33764258');
    assert.equal(decisions.length, 1);
    assert.ok(!decisions[0].reason.includes('SUPERSECRET123'), 'Token vazou na telemetria!');
    assert.ok(!decisions[0].reason.includes('user@example.com'), 'Email vazou na telemetria!');
    assert.ok(!decisions[0].reason.includes('eyJhbGciOiJIUzI1NiJ9'), 'JWT vazou na telemetria!');
    assert.ok(!sanitizeDiagnosticString('https://a.com/x?sig=secret').includes('secret'));

    // -------------------------------------------------------------------------
    // 14. Migração incremental 0008 + Persistência v2 + Rejeição de CAM no SQLite real (Req 62)
    // -------------------------------------------------------------------------
    console.log('14. Validando migração incremental 0008, preservação de linhas legadas e API DB v2...');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zapitv-mig-0008-'));
    const dbPath = path.join(tmpDir, 'test.db');
    const conn = createDatabase(`file:${dbPath}`);
    try {
      const migrationsFolder = path.resolve(process.cwd(), 'drizzle');
      const migResult = await migrateDatabase(conn, { migrationsFolder });
      assert.ok(migResult.appliedNow >= 8, `Esperado >= 8 migrações aplicadas, obtido ${migResult.appliedNow}`);

      // Insere linha legada v1 de CAM diretamente no SQLite para validar bloqueio pós-atualização (Req 55)
      const now = Date.now();
      await conn.client.execute({
        sql: `INSERT INTO source_reliability (canonical_id, media_type, season, episode, provider_id, source_ref, format, audio_language, quality, successes, startup_failures, playback_failures, last_success_at, status, expires_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, 'healthy', ?, ?)`,
        args: ['movie:imdb:tt33764258', 'movie', 0, 0, 'fenixflix-animes', 'fenixflix cam|a odisseia dublado|mp4|1080p', 'mp4', 'pt-BR', '1080p', 5, now, now + 86_400_000, now],
      });

      const identityDb = { canonicalId: 'movie:imdb:tt33764258', mediaType: 'movie' as const, season: 0, episode: 0 };
      const afterLegacyCam = await listRememberedSources(conn, identityDb);
      assert.equal(afterLegacyCam.length, 0, 'Linha legada v1 de CAM deve ser bloqueada na leitura do banco!');

      // Descriptor com pipe "|" no título (antigo bug HTTP 400!) deve ser sanitizado e aceito!
      const pipedStream: StremioStream = {
        name: 'FenixFlix | 1080p',
        title: 'A Odisseia | Dublado | Zeus',
        quality: '1080p',
        sourceType: 'mp4',
        providerId: 'fenixflix-animes',
        url: 'https://cdn.example.test/movies/odyssey_fhd.mp4?token=abc'
      };
      const pipedId = buildStableSourceIdentity(pipedStream);
      const validDesc = {
        ...identityDb,
        providerId: 'fenixflix-animes',
        sourceRef: pipedId.sourceRef,
        format: pipedId.format,
        refVersion: 2,
        sourceFingerprint: pipedId.sourceFingerprint,
        releaseTier: pipedId.releaseTier,
        declaredQuality: '1080p',
      };
      assert.equal(validSourceDescriptor(validDesc), true, 'Título com pipe "|" sanitizado deve passar em validSourceDescriptor');

      // Descriptor de CAM deve ser rejeitado pelo servidor
      assert.equal(validSourceDescriptor({
        ...validDesc,
        sourceRef: sourceReference(realFenixCam),
        releaseTier: 'cam_blocked'
      }), false, 'Servidor deve rejeitar ticket de fonte CAM');

      // Emite ticket, simula 6 minutos depois (testa janela estendida de 15m > antigo limite de 2m!) e grava evidência v2
      const ticket = await issueSourceTicket(conn, validDesc);
      await conn.client.execute({
        sql: `UPDATE source_evidence_tickets SET issued_at = ? WHERE id = ?`,
        args: [Date.now() - 6 * 60 * 1000, ticket],
      });
      const recRes = await recordSourceEvidence(conn, ticket, 'success', {
        startupMs: 780,
        audioLanguage: 'pt-BR',
        quality: '1080p',
        observedHeight: 1080,
        observedDurationSec: 10320,
        observedCodec: 'h264:aac',
        releaseTier: 'fhd_digital',
      });
      assert.equal(recRes, 'recorded', 'Ticket com 6 minutos (dentro da janela de 15m) deve ser registrado com sucesso!');

      // Falha por token expirado (EXPIRED_REFERENCE) NÃO deve degradar confiabilidade nem zerar status
      const ticketExpired = await issueSourceTicket(conn, validDesc);
      const expRes = await recordSourceEvidence(conn, ticketExpired, 'startup_failure', {
        failureCategory: 'EXPIRED_REFERENCE',
      });
      assert.equal(expRes, 'recorded');

      const rememberedDb = await listRememberedSources(conn, identityDb);
      assert.equal(rememberedDb.length, 1);
      assert.equal(rememberedDb[0].sourceFingerprint, pipedId.sourceFingerprint);
      assert.equal(rememberedDb[0].observedHeight, 1080);
      assert.equal(rememberedDb[0].observedDurationSec, 10320);
      assert.equal(rememberedDb[0].qualityVerified, true);
      assert.equal(rememberedDb[0].refVersion, 2);
      assert.ok(rememberedDb[0].score > 20, `Score DB não deveria ser degradado por EXPIRED_REFERENCE (obtido: ${rememberedDb[0].score})`);
    } finally {
      try { conn.client.close(); } catch {}
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }

    // Limpeza pós-teste
    sourceContinuityStore.clearAllForTest();
    sourceQualityMemory.clearAllForTest();
    providerScheduler.resetAllForTest();
    clearProblematicSources();
    mediaSourceValidationService.invalidateSource('__noop__', '__noop__', 'cleanup');
    playbackOptimizerService.recordProviderResult('__noop__', 100, true);

    console.log('\n=== TODOS OS 14 BLOCOS DE REGRESSÃO DE CONTINUIDADE, IDENTIDADE, QUALIDADE E BANCO PASSARAM! ===\n');
  } finally {
    trustedTimeService.resetMockTime();
  }
}

runSuite().catch(err => {
  console.error('❌ Falha na suíte source_continuity_quality_integrity:', err);
  process.exit(1);
});
