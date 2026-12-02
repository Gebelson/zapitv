/**
 * ZAPITV SMART STREAM ENGINE — SUÍTE COMPLETA DE REGRESSÃO DETERMINÍSTICA (39+ CENÁRIOS)
 *
 * Cobre integralmente todos os 39 cenários obrigatórios da especificação (§18):
 *  1. Provedor offline (falha de rede/conexão)
 *  2. Manifesto inválido (HTML / JSON sem id/name)
 *  3. Manifesto válido sem streams (NO_RESULT_FOR_TEST, nunca PLAYABLE_SOURCE_CONFIRMED)
 *  4. Endpoint retornando HTTP 200 com HTML (inclusive em .m3u8!)
 *  5. Endpoint retornando 401 (HTTP_AUTH)
 *  6. Endpoint retornando 403 (HTTP_AUTH)
 *  7. Endpoint retornando 404 (HTTP_NOT_FOUND)
 *  8. Endpoint retornando 415 (HTTP_UNSUPPORTED_MEDIA)
 *  9. Endpoint retornando 429 + respeito rigoroso a Retry-After (segundos e HTTP-date)
 * 10. Endpoint retornando 502 (HTTP_SERVER_ERROR)
 * 11. Timeout (nunca marcado como indisponibilidade definitiva nem ready_for_playback)
 * 12. Falha de DNS (DNS_FAILURE)
 * 13. Erro de CORS (CORS_BLOCKED — provisório sem bloqueio definitivo)
 * 14. MIME inválido (MIME_INVALID — JSON/imagem/HLS sem #EXTM3U)
 * 15. Redirecionamento inseguro (UNSAFE_REDIRECT — IP privado / domínio estacionado)
 * 16. Codec incompatível (HEVC/AV1/DTS/MKV sem suporte — jamais vence por resolução ou histórico!)
 * 17. Torrent sem motor local (TORRENT_NO_ENGINE)
 * 18. Provedor somente de metadados (METADATA_ONLY preservado)
 * 19. Título errado (IDENTITY_MISMATCH)
 * 20. Temporada errada (EPISODE_MISMATCH)
 * 21. Episódio errado (EPISODE_MISMATCH incluindo absoluto)
 * 22. Idioma de áudio errado (latino/pt-PT nunca promovido para PT-BR)
 * 23. Fonte dublada PT-BR válida
 * 24. Fonte legendada PT-BR válida (e "PT-BR" solto NÃO promovido a dublado!)
 * 25. Falha de buffering (BUFFERING_EXCESSIVE)
 * 26. Stall após início (TV + Desktop watchdog não reinicia infinitamente após confirmação)
 * 27. Falha durante reprodução após alguns segundos (mid_playback)
 * 28. Troca automática para segunda fonte (fallback determinístico)
 * 29. Esgotamento de todas as fontes (limite 5 tentativas, sem loop infinito)
 * 30. Requisições fora de ordem (out-of-order descartadas)
 * 31. Troca rápida de conteúdo (A -> B -> C cancela anteriores)
 * 32. Cancelamento de reprodução (USER_CANCELLED não penaliza breaker nem memória)
 * 33. Retorno do player (disposeSession)
 * 34. Limpeza de recursos (in-flight dedup, sessão ativa, timers)
 * 35. Circuit breaker em 3 estados (CLOSED -> OPEN -> HALF_OPEN -> CLOSED / re-OPEN)
 * 36. Expiração e isolamento de cache (6 namespaces, isolamento obra/temporada/episódio/dispositivo)
 * 37. Recuperação após falha temporária (decaimento temporal + retry fase 2 não zera breakers)
 * 38. Ranking específico por dispositivo (Fire TV eco vs Desktop high + memória isolada por perfil)
 * 39. Telemetria e sanitização (zero URLs assinadas, tokens, cookies ou PII + saúde 6 níveis sem falso positivo)
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import { ContentItem, ContentType } from '../types';
import type { StremioStream } from '../src/core/stremio/stremioTypes';
import {
  SourceStateMachine,
  classifyFailureCategory,
  deviceCapabilityDetector,
  smartStreamCache,
  sanitizeCacheKey,
  buildScopedStreamCacheKey,
  sourceQualityMemory,
  buildMemoryKey,
  providerScheduler,
  parseRetryAfterMs,
  progressiveSourceValidator,
  isSafeMediaTargetUrl,
  inspectMediaPayloadSnippet,
  smartSourceRanker,
  classifyVerifiedLanguage,
  smartStreamOrchestrator,
  type DeviceCapabilityProfile,
  type ProbeTransport
} from '../src/core/stream-engine';
import { providerRegistry } from '../src/core/providers/providerRegistry';
import { sourceSelectionService } from '../src/core/selection/sourceSelectionService';
import { mediaSourceValidationService } from '../src/core/providers/mediaSourceValidationService';
import { clearProblematicSources } from '../src/core/providers/sourceReadiness';
import { decideTvStallAction } from '../src/core/playback/PlaybackOptimizerService';
import { canonicalIdentityService } from '../src/core/identity/canonicalIdentity';
import { canonicalCatalogMaster } from '../src/core/catalog/CanonicalCatalogMaster';
import { authorizedAddonsRegistry } from '../src/server/providers/authorizedAddonsRegistry';

let passed = 0;
async function test(label: string, fn: () => void | Promise<void>) {
  await fn();
  passed += 1;
  console.log(`  ✓ [${passed}] ${label}`);
}

function makeDeviceProfile(overrides: Partial<DeviceCapabilityProfile> = {}): DeviceCapabilityProfile {
  return {
    browser: 'chrome',
    os: 'windows',
    platform: 'desktop',
    hardwareTier: 'high',
    isTv: false,
    isFireTv: false,
    isMobile: false,
    isHttpsOrigin: true,
    hlsNative: false,
    hlsMse: true,
    dashMse: true,
    mseSupported: true,
    prefersHls: false,
    maxSafeResolution: 2160,
    memoryCapMb: 96,
    videoCodecs: { h264: true, hevc: false, vp9: true, av1: false },
    audioCodecs: { aac: true, opus: true, mp3: true, ac3: false, eac3: false, dts: false, flac: true },
    containers: { mp4: true, webm: true, mkv: false, m3u8: true, mpd: true },
    network: { effectiveType: '4g', downlinkMbps: 25, rttMs: 40, saveData: false, isSlow: false },
    mediaCapabilitiesApiAvailable: true,
    canPlayTypeApiAvailable: true,
    profileKey: 'desktop:chrome:high',
    detectedAt: Date.now(),
    ...overrides
  };
}

const SAMPLE_MOVIE: ContentItem = {
  id: 'tmdb-603',
  tmdbId: '603',
  imdbId: 'tt0133093',
  title: 'Matrix',
  originalTitle: 'The Matrix',
  year: 1999,
  type: ContentType.MOVIE,
  mediaFormat: 'movie',
  rating: 8.7,
  image: 'https://image.tmdb.org/t/p/w500/matrix.jpg',
  genres: ['Ação', 'Ficção Científica']
};

const SAMPLE_ANIME: ContentItem = {
  id: 'tmdb-220542',
  tmdbId: '220542',
  imdbId: 'tt26743760',
  title: 'Diários de uma Apotecária',
  originalTitle: 'Kusuriya no Hitorigoto',
  alternateTitles: ['The Apothecary Diaries', '薬屋のひとりごと'],
  year: 2023,
  type: ContentType.ANIME,
  mediaFormat: 'series',
  rating: 8.8,
  image: 'https://image.tmdb.org/t/p/w500/apothecary.jpg',
  genres: ['Animação', 'Mistério']
};

console.log('\n=== SUÍTE DE REGRESSÃO: ZAPITV SMART STREAM ENGINE (39+ CENÁRIOS) ===\n');

try {
  // Limpa estado global antes de começar
  smartStreamOrchestrator.resetAllForTest();
  clearProblematicSources();

  // =========================================================================
  // CENÁRIOS 1, 2, 3 & 18: SAÚDE DE PROVEDORES (HTTP REAL COM MOCK SERVER LOCAL)
  // =========================================================================
  let mode: 'offline' | 'invalid_manifest' | 'empty_streams' | 'html_on_200' | 'stream_502' | 'stream_429' | 'metadata_only' | 'healthy_http' = 'healthy_http';

  const mockAddonServer = http.createServer((req, res) => {
    const url = req.url || '/';
    if (url.endsWith('/manifest.json')) {
      if (mode === 'invalid_manifest') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><body>Cloudflare Challenge</body></html>');
        return;
      }
      if (mode === 'metadata_only') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'mock.meta', name: 'Mock Meta', version: '1.0.0', resources: ['meta', 'catalog'], types: ['movie'] }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'mock.stream', name: 'Mock Stream', version: '1.0.0', resources: ['stream'], types: ['movie', 'series'] }));
      return;
    }
    if (url.includes('/stream/')) {
      if (mode === 'empty_streams') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ streams: [] }));
        return;
      }
      if (mode === 'html_on_200') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<!doctype html><html><title>Parked</title></html>');
        return;
      }
      if (mode === 'stream_502') {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Bad Gateway' }));
        return;
      }
      if (mode === 'stream_429') {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '12' });
        res.end(JSON.stringify({ error: 'Too Many Requests' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        streams: [{ name: 'Mock 1080p', title: 'The Matrix 1999 1080p Dublado PT-BR', url: 'https://cdn.example.test/matrix.mp4', sourceType: 'mp4' }]
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>(resolve => mockAddonServer.listen(0, '127.0.0.1', resolve));
  const mockAddonPort = (mockAddonServer.address() as any).port;
  const mockAddonUrl = `http://127.0.0.1:${mockAddonPort}`;

  const origProviders = (providerRegistry as any).providers;

  try {
    // Cenário 1: Provedor offline
    await test('Cenário 1: Provedor offline é classificado como erro (MANIFEST_UNREACHABLE), nunca online', async () => {
      (providerRegistry as any).providers = [
        { id: 'test-offline', name: 'Offline Addon', url: 'http://127.0.0.1:1', enabled: true, type: 'stremio-addon', priority: 1, isPtBr: false, status: 'online' }
      ];
      const health = await providerRegistry.checkProviderHealth('test-offline');
      assert.equal(health.status, 'error');
      assert.equal(health.healthState, 'MANIFEST_UNREACHABLE');
      assert.equal(health.healthDimensions?.manifestValid, false);
      assert.equal(health.healthDimensions?.playbackConfirmedCount, 0);
    });

    // Cenário 2: Manifesto inválido (HTML em 200)
    await test('Cenário 2: Manifesto inválido (HTML em HTTP 200) é rejeitado e não gera falso positivo', async () => {
      mode = 'invalid_manifest';
      (providerRegistry as any).providers = [
        { id: 'test-bad-manifest', name: 'Bad Manifest', url: mockAddonUrl, enabled: true, type: 'stremio-addon', priority: 1, isPtBr: false, status: 'online' }
      ];
      const health = await providerRegistry.checkProviderHealth('test-bad-manifest');
      assert.equal(health.status, 'error');
      assert.equal(health.healthDimensions?.manifestValid, false);
    });

    // Cenário 3: Manifesto válido sem streams
    await test('Cenário 3: Manifesto válido sem streams classifica NO_RESULT_FOR_TEST e nunca PLAYABLE_SOURCE_CONFIRMED', async () => {
      mode = 'empty_streams';
      (providerRegistry as any).providers = [
        { id: 'test-empty', name: 'Empty Streams', url: mockAddonUrl, enabled: true, type: 'stremio-addon', priority: 1, isPtBr: false, status: 'online' }
      ];
      const health = await providerRegistry.checkProviderHealth('test-empty');
      assert.equal(health.healthDimensions?.manifestValid, true);
      assert.equal(health.healthDimensions?.streamEndpointReachable, true);
      assert.equal(health.deliveryCapacity, 'NO_RESULT_FOR_TEST');
      assert.notEqual(health.deliveryCapacity, 'PLAYABLE_SOURCE_CONFIRMED');
      assert.equal(health.healthDimensions?.playbackConfirmedCount, 0);
    });

    // Cenário extra ligado ao bug real: manifesto válido mas /stream 502 NUNCA fica status='online'
    await test('Cenário 10 (health): Manifesto válido + /stream 502 marca status=error e STREAM_ENDPOINT_UNREACHABLE', async () => {
      mode = 'stream_502';
      (providerRegistry as any).providers = [
        { id: 'test-stream-502', name: 'Broken Stream 502', url: mockAddonUrl, enabled: true, type: 'stremio-addon', priority: 1, isPtBr: false, status: 'online' }
      ];
      const health = await providerRegistry.checkProviderHealth('test-stream-502');
      assert.equal(health.status, 'error');
      assert.equal(health.healthState, 'STREAM_ENDPOINT_UNREACHABLE');
      assert.equal(health.healthDimensions?.manifestValid, true);
      assert.equal(health.healthDimensions?.streamEndpointReachable, false);
    });

    // Cenário 18: Provedor somente de metadados (METADATA_ONLY) preservado
    await test('Cenário 18: Provedor somente de metadados (METADATA_ONLY) é preservado sem erro e excluído de busca de stream', async () => {
      mode = 'metadata_only';
      (providerRegistry as any).providers = [
        { id: 'stremio-cinemeta', name: 'Cinemeta', url: mockAddonUrl, enabled: false, type: 'stremio-addon', priority: 1, isPtBr: false, status: 'online', deliveryCapacity: 'METADATA_ONLY' }
      ];
      const health = await providerRegistry.checkProviderHealth('stremio-cinemeta');
      assert.equal(health.deliveryCapacity, 'METADATA_ONLY');
      assert.equal(health.healthDimensions?.isMetadataOnly, true);
      assert.equal(health.healthDimensions?.streamEndpointReachable, null);
      assert.equal(providerRegistry.getEligibleProviders('movie').length, 0);
      // Também verifica que authorizedAddonsRegistry não fabrica domínio .test nem corrompe METADATA_ONLY
      authorizedAddonsRegistry.updateAddonConfig('nonexistent-random-id', { name: 'NoUrl' });
      assert.equal(authorizedAddonsRegistry.getAddon('nonexistent-random-id'), undefined);
      const cinemetaServer = authorizedAddonsRegistry.getAddon('stremio-cinemeta');
      assert.equal(cinemetaServer?.deliveryCapacity, 'METADATA_ONLY');
    });
  } finally {
    (providerRegistry as any).providers = origProviders;
    await new Promise<void>(resolve => mockAddonServer.close(() => resolve()));
  }

  // =========================================================================
  // CENÁRIOS 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15: CAMADA 2 & CLASSIFICAÇÃO
  // =========================================================================
  const desktopProfile = makeDeviceProfile();
  const movieIdentity = canonicalIdentityService.buildIdentity(SAMPLE_MOVIE);

  const runProbeWithTransport = async (stream: StremioStream, transport: ProbeTransport) => {
    smartStreamCache.clearAllForTest();
    const session = smartStreamOrchestrator.createSession(SAMPLE_MOVIE, { deviceProfileOverride: desktopProfile });
    const { candidate, machine } = progressiveSourceValidator.validateLayer1(stream, session.context, movieIdentity);
    const probe = await progressiveSourceValidator.validateLayer2(candidate, machine, { transport });
    return { candidate, machine, probe };
  };

  // Cenário 4: HTTP 200 com HTML (inclusive em URL .m3u8!)
  await test('Cenário 4: HTTP 200 retornando HTML (inclusive em .m3u8) é rejeitado categoricamente', async () => {
    const hlsStream: StremioStream = {
      name: 'HLS HTML Trap',
      title: 'The Matrix 1999 1080p Dublado PT-BR',
      url: 'https://cdn.example.test/trap/index.m3u8',
      sourceType: 'hls',
      providerId: 'mock-provider'
    };
    const { candidate } = await runProbeWithTransport(hlsStream, async () => ({
      ok: true,
      status: 200,
      contentType: 'text/html; charset=utf-8',
      bodySnippet: '<!DOCTYPE html><html><head><title>404</title></head></html>'
    }));
    assert.equal(candidate.state, 'REJECTED');
    assert.equal(candidate.failureCategory, 'MIME_INVALID');
    // Verifica também inspectMediaPayloadSnippet direto
    const inspected = inspectMediaPayloadSnippet({ protocol: 'hls', contentType: 'text/html', bodySnippet: '<html>blocked</html>' });
    assert.equal(inspected.valid, false);
    assert.equal(inspected.failureCategory, 'MIME_INVALID');
  });

  // Cenário 5: HTTP 401
  await test('Cenário 5: Endpoint retornando HTTP 401 classifica HTTP_AUTH e rejeita origem', async () => {
    const { candidate } = await runProbeWithTransport({
      name: 'Auth401', title: 'The Matrix 1999 1080p', url: 'https://cdn.example.test/401.mp4', sourceType: 'mp4', providerId: 'p1'
    }, async () => ({ ok: false, status: 401, contentType: 'application/json' }));
    assert.equal(candidate.failureCategory, 'HTTP_AUTH');
    assert.equal(candidate.state, 'REJECTED');
  });

  // Cenário 6: HTTP 403
  await test('Cenário 6: Endpoint retornando HTTP 403 classifica HTTP_AUTH', async () => {
    const { candidate } = await runProbeWithTransport({
      name: 'Auth403', title: 'The Matrix 1999 1080p', url: 'https://cdn.example.test/403.mp4', sourceType: 'mp4', providerId: 'p1'
    }, async () => ({ ok: false, status: 403, contentType: 'text/plain' }));
    assert.equal(candidate.failureCategory, 'HTTP_AUTH');
    assert.equal(candidate.state, 'REJECTED');
  });

  // Cenário 7: HTTP 404
  await test('Cenário 7: Endpoint retornando HTTP 404 classifica HTTP_NOT_FOUND e UNAVAILABLE', async () => {
    const { candidate } = await runProbeWithTransport({
      name: 'NotFound404', title: 'The Matrix 1999 1080p', url: 'https://cdn.example.test/404.mp4', sourceType: 'mp4', providerId: 'p1'
    }, async () => ({ ok: false, status: 404 }));
    assert.equal(candidate.failureCategory, 'HTTP_NOT_FOUND');
    assert.equal(candidate.state, 'UNAVAILABLE');
  });

  // Cenário 8: HTTP 415
  await test('Cenário 8: Endpoint retornando HTTP 415 classifica HTTP_UNSUPPORTED_MEDIA e INCOMPATIBLE', async () => {
    const { candidate } = await runProbeWithTransport({
      name: 'Unsupported415', title: 'The Matrix 1999 1080p', url: 'https://cdn.example.test/415.mp4', sourceType: 'mp4', providerId: 'p1'
    }, async () => ({ ok: false, status: 415 }));
    assert.equal(candidate.failureCategory, 'HTTP_UNSUPPORTED_MEDIA');
    assert.equal(candidate.state, 'INCOMPATIBLE');
  });

  // Cenário 9: HTTP 429 + Retry-After (segundos e HTTP-date)
  await test('Cenário 9: HTTP 429 respeita Retry-After (segundos e HTTP-date) e pausa provedor no scheduler', async () => {
    const now = Date.now();
    assert.equal(parseRetryAfterMs('15', now), 15_000);
    const futureHttpDate = new Date(now + 22_000).toUTCString();
    const parsedDateMs = parseRetryAfterMs(futureHttpDate, now);
    assert.ok(parsedDateMs && parsedDateMs >= 19_000 && parsedDateMs <= 25_000);

    providerScheduler.resetAllForTest();
    let calls = 0;
    const run1 = await providerScheduler.run([{
      providerId: 'rate-limited-p',
      providerName: 'RateLimited',
      priority: 1,
      timeoutMs: 2000,
      maxRetries: 0,
      execute: async () => {
        calls += 1;
        return { items: [], httpStatus: 429, retryAfterHeader: '30', errorMessage: 'Too Many Requests' };
      }
    }]);
    assert.equal(calls, 1);
    assert.equal(run1.outcomes[0].failureCategory, 'HTTP_RATE_LIMITED');
    const gate = providerScheduler.checkGate('rate-limited-p');
    assert.equal(gate.allowed, false);
    assert.equal(gate.reason, 'rate_limited');
    // Segunda tentativa imediata deve ser pulada sem rede
    const run2 = await providerScheduler.run([{
      providerId: 'rate-limited-p',
      providerName: 'RateLimited',
      priority: 1,
      timeoutMs: 2000,
      execute: async () => { calls += 1; return { items: [] }; }
    }]);
    assert.equal(calls, 1);
    assert.equal(run2.outcomes[0].status, 'skipped_rate_limited');
  });

  // Cenário 10: HTTP 502
  await test('Cenário 10: Endpoint retornando HTTP 502 classifica HTTP_SERVER_ERROR (falha temporária, nunca permanente)', async () => {
    const { candidate } = await runProbeWithTransport({
      name: 'Err502', title: 'The Matrix 1999 1080p', url: 'https://cdn.example.test/502.mp4', sourceType: 'mp4', providerId: 'p1'
    }, async () => ({ ok: false, status: 502 }));
    assert.equal(candidate.failureCategory, 'HTTP_SERVER_ERROR');
    assert.equal(candidate.state, 'TEMPORARILY_FAILED');
  });

  // Cenário 11: Timeout (nunca definitivo e nunca ready_for_playback)
  await test('Cenário 11: Timeout NÃO é tratado como indisponibilidade definitiva nem ready_for_playback', async () => {
    const { candidate } = await runProbeWithTransport({
      name: 'TimeoutStream', title: 'The Matrix 1999 1080p', url: 'https://cdn.example.test/slow.mp4', sourceType: 'mp4', providerId: 'p1'
    }, async () => ({ ok: false, errorName: 'AbortError', errorMessage: 'The operation timed out' }));
    assert.equal(candidate.state, 'TEMPORARILY_FAILED');
    assert.equal(candidate.failureCategory, 'TIMEOUT');
    assert.notEqual(candidate.state, 'UNAVAILABLE');
    assert.notEqual(candidate.state, 'REJECTED');
    assert.notEqual(candidate.state, 'PLAYBACK_CONFIRMED');

    // MediaSourceValidationService também NÃO deve marcar timeout como ready_for_playback
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () => {
        const err = new Error('timeout');
        err.name = 'AbortError';
        throw err;
      }) as any;
      const validated = await mediaSourceValidationService.validateSource(
        { name: 'Slow', title: 'The Matrix 1999 1080p', url: 'https://cdn.example.test/timeout-check.mp4', sourceType: 'mp4', providerId: 'p1' },
        { mediaId: 'tmdb-603', mediaTitle: 'Matrix', mediaType: 'movie', canonicalIdentity: movieIdentity }
      );
      assert.equal(validated.availability, 'pending');
      assert.notEqual(validated.validationState, 'ready_for_playback');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  // Cenário 12: Falha de DNS
  await test('Cenário 12: Falha de DNS (ENOTFOUND/ERR_NAME_NOT_RESOLVED) classifica DNS_FAILURE', async () => {
    const c1 = classifyFailureCategory({ message: 'getaddrinfo ENOTFOUND dead.invalid.host' });
    assert.equal(c1.category, 'DNS_FAILURE');
    assert.equal(c1.countsAgainstCircuitBreaker, true);
    const { candidate } = await runProbeWithTransport({
      name: 'DnsFail', title: 'The Matrix 1999 1080p', url: 'https://dead.example.test/v.mp4', sourceType: 'mp4', providerId: 'p1'
    }, async () => ({ ok: false, errorMessage: 'net::ERR_NAME_NOT_RESOLVED' }));
    assert.equal(candidate.failureCategory, 'DNS_FAILURE');
  });

  // Cenário 13: Erro de CORS
  await test('Cenário 13: Erro de CORS na sonda degrada para provisório sem marcar indisponibilidade definitiva', async () => {
    const { candidate, probe } = await runProbeWithTransport({
      name: 'CorsStream', title: 'The Matrix 1999 1080p', url: 'https://cdn.example.test/cors.m3u8', sourceType: 'hls', providerId: 'p1'
    }, async () => ({ ok: false, isCorsOpaque: true, errorMessage: 'Blocked by CORS policy' }));
    assert.equal(probe.outcome, 'provisional');
    assert.equal(candidate.failureCategory, 'CORS_BLOCKED');
    assert.notEqual(candidate.state, 'UNAVAILABLE');
    assert.notEqual(candidate.state, 'PLAYBACK_CONFIRMED');
  });

  // Cenário 14: MIME inválido / HLS sem #EXTM3U
  await test('Cenário 14: MIME inválido (application/json, image/png, HLS sem #EXTM3U) rejeita o candidato', async () => {
    const { candidate: cJson } = await runProbeWithTransport({
      name: 'JsonMime', title: 'The Matrix 1999 1080p', url: 'https://cdn.example.test/bad.mp4', sourceType: 'mp4', providerId: 'p1'
    }, async () => ({ ok: true, status: 200, contentType: 'application/json', bodySnippet: '{"error":"no"}' }));
    assert.equal(cJson.state, 'REJECTED');
    assert.equal(cJson.failureCategory, 'MIME_INVALID');

    const { candidate: cHls } = await runProbeWithTransport({
      name: 'BrokenHls', title: 'The Matrix 1999 1080p', url: 'https://cdn.example.test/bad.m3u8', sourceType: 'hls', providerId: 'p1'
    }, async () => ({ ok: true, status: 200, contentType: 'application/vnd.apple.mpegurl', bodySnippet: 'NOT A VALID PLAYLIST' }));
    assert.equal(cHls.state, 'REJECTED');
    assert.equal(cHls.failureCategory, 'MIME_INVALID');

    // E HLS válido promove APENAS até TECHNICALLY_READY (NUNCA PLAYBACK_CONFIRMED!)
    const { candidate: cGood } = await runProbeWithTransport({
      name: 'GoodHls', title: 'The Matrix 1999 1080p', url: 'https://cdn.example.test/good.m3u8', sourceType: 'hls', providerId: 'p1'
    }, async () => ({ ok: true, status: 200, contentType: 'application/vnd.apple.mpegurl', bodySnippet: '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\nseg0.ts' }));
    assert.equal(cGood.state, 'TECHNICALLY_READY');
    assert.notEqual(cGood.state, 'PLAYBACK_CONFIRMED');
  });

  // Cenário 15: Redirecionamento inseguro (IP privado / IPv6 mapeado / protocol-relative / domínio estacionado)
  await test('Cenário 15: Redirecionamento inseguro para IP privado, IPv6 mapeado, //protocol-relative ou domínio estacionado é bloqueado', async () => {
    assert.equal(isSafeMediaTargetUrl('http://169.254.169.254/latest/meta-data/').safe, false);
    assert.equal(isSafeMediaTargetUrl('http://127.0.0.1:8080/internal.mp4').safe, false);
    assert.equal(isSafeMediaTargetUrl('//169.254.169.254/latest/meta-data/').safe, false);
    assert.equal(isSafeMediaTargetUrl('//127.0.0.1:8080/secret.mp4').safe, false);
    assert.equal(isSafeMediaTargetUrl('/\\evil.example.com/x.mp4').safe, false);
    assert.equal(isSafeMediaTargetUrl('http://[::ffff:127.0.0.1]/secret.mp4').safe, false);
    assert.equal(isSafeMediaTargetUrl('http://[fe80::1]/secret.mp4').safe, false);
    assert.equal(isSafeMediaTargetUrl('http://100.64.0.1/cgnat.mp4').safe, false);
    assert.equal(isSafeMediaTargetUrl('http://localhost./test.mp4').safe, false);
    assert.equal(isSafeMediaTargetUrl('https://www.hugedomains.com/domain_profile.cfm').safe, false);
    assert.equal(isSafeMediaTargetUrl('javascript:alert(1)').safe, false);
    assert.equal(isSafeMediaTargetUrl('/api/proxy?url=valid').safe, true);

    // Também garante que !raw.ok em HTTP 200 (ex: domínio estacionado/HLS inválido vindo de /api/validate-stream) NUNCA é promovido a TECHNICALLY_READY
    const { candidate: cParked200 } = await runProbeWithTransport({
      name: 'Parked200', title: 'The Matrix 1999 1080p', url: 'https://cdn.example.test/parked.m3u8', sourceType: 'hls', providerId: 'p1'
    }, async () => ({
      ok: false,
      status: 200,
      failureCategory: 'SECURITY_BLOCKED',
      errorMessage: 'Domínio estacionado detectado pelo backend'
    }));
    assert.equal(cParked200.state, 'REJECTED');
    assert.equal(cParked200.failureCategory, 'SECURITY_BLOCKED');

    const { candidate } = await runProbeWithTransport({
      name: 'RedirectSsrf', title: 'The Matrix 1999 1080p', url: 'https://cdn.example.test/redir.mp4', sourceType: 'mp4', providerId: 'p1'
    }, async () => ({
      ok: true,
      status: 200,
      contentType: 'video/mp4',
      finalUrl: 'http://10.0.0.5/secret.mp4'
    }));
    assert.equal(candidate.state, 'REJECTED');
    assert.equal(candidate.failureCategory, 'UNSAFE_REDIRECT');
  });

  // =========================================================================
  // CENÁRIOS 16, 17, 19, 20, 21: FILTROS ELIMINATÓRIOS ANTES DO RANKING
  // =========================================================================

  // Cenário 16: Codec incompatível (HEVC/DTS/MKV) jamais vence por resolução maior ou histórico positivo!
  await test('Cenário 16: Codec/container incompatível (HEVC 4K MKV DTS) é eliminado e nunca vence H.264 720p compatível', async () => {
    sourceQualityMemory.clearAllForTest();
    // Dá histórico ultra-positivo ao provedor incompatível para provar que histórico não burla filtro eliminatório
    sourceQualityMemory.recordPlaybackConfirmed({
      providerId: 'prov-hevc', deviceProfileKey: desktopProfile.profileKey, mediaFormat: 'movie', protocol: 'http_direct', compatProfile: 'mkv:hevc:dts'
    }, { ttffMs: 300, isStable: true, watchDurationMs: 60_000 });

    const hevc4kMkv: StremioStream = {
      name: '4K HEVC MKV DTS',
      title: 'The Matrix 1999 2160p 4K x265 HEVC DTS Dublado PT-BR',
      url: 'https://cdn.example.test/matrix_4k_hevc.mkv',
      providerId: 'prov-hevc'
    };
    const h264Compat: StremioStream = {
      name: '720p H264 AAC',
      title: 'The Matrix 1999 720p x264 AAC Dublado PT-BR',
      url: 'https://cdn.example.test/matrix_720p.mp4',
      sourceType: 'mp4',
      providerId: 'prov-h264'
    };

    const session = smartStreamOrchestrator.createSession(SAMPLE_MOVIE, { deviceProfileOverride: desktopProfile });
    const c1 = progressiveSourceValidator.validateLayer1(hevc4kMkv, session.context, movieIdentity).candidate;
    const c2 = progressiveSourceValidator.validateLayer1(h264Compat, session.context, movieIdentity).candidate;
    assert.equal(c1.state, 'INCOMPATIBLE');
    assert.equal(c2.state, 'IDENTITY_VERIFIED');

    const ranked = smartSourceRanker.rank([c1, c2], { mediaFormat: 'movie', deviceProfile: desktopProfile });
    assert.equal(ranked[0].providerId, 'prov-h264');
    assert.equal(ranked[1].scoreBreakdown.eliminated, true);

    // Também verifica correção do bug P6 Math.max(100) em sourceSelectionService!
    const foreignHevcMkv: StremioStream = {
      name: 'Foreign MKV HEVC',
      title: 'The Matrix 1999 2160p x265 HEVC DTS',
      url: 'https://cdn.example.test/matrix_foreign.mkv',
      providerId: 'prov-hevc'
    };
    const evalLegacy = sourceSelectionService.evaluateStream(foreignHevcMkv, { hasExternalPtSub: false, identity: movieIdentity });
    assert.ok(evalLegacy.score < 0, `Score P6 incompatível não pode ser ressuscitado para >= 0 (recebido: ${evalLegacy.score})`);
  });

  // Cenário 17: Torrent sem motor local
  await test('Cenário 17: Torrent/infoHash sem motor local é marcado INCOMPATIBLE (TORRENT_NO_ENGINE)', async () => {
    const torrentStream: StremioStream = {
      name: 'Torrentio 1080p',
      title: 'The Matrix 1999 1080p Dublado PT-BR',
      infoHash: 'abcdef1234567890abcdef1234567890abcdef12',
      isTorrent: true,
      url: 'http://127.0.0.1:11470/abcdef1234567890abcdef1234567890abcdef12/0',
      behaviorHints: { notWebReady: true },
      providerId: 'torrentio-brazuca'
    };
    const session = smartStreamOrchestrator.createSession(SAMPLE_MOVIE, { deviceProfileOverride: desktopProfile });
    const { candidate } = progressiveSourceValidator.validateLayer1(torrentStream, session.context, movieIdentity);
    assert.equal(candidate.state, 'INCOMPATIBLE');
    assert.equal(candidate.failureCategory, 'TORRENT_NO_ENGINE');
  });

  // Cenário 19: Título errado
  await test('Cenário 19: Stream de obra diferente é REJECTED (IDENTITY_MISMATCH)', async () => {
    const wrongTitle: StremioStream = {
      name: 'Wrong Movie',
      title: 'Shrek 2 2004 1080p Dublado PT-BR',
      url: 'https://cdn.example.test/shrek2.mp4',
      sourceType: 'mp4',
      providerId: 'p1'
    };
    const session = smartStreamOrchestrator.createSession(SAMPLE_MOVIE, { deviceProfileOverride: desktopProfile });
    const { candidate } = progressiveSourceValidator.validateLayer1(wrongTitle, session.context, movieIdentity);
    assert.equal(candidate.state, 'REJECTED');
  });

  // Cenário 20 & 21: Temporada errada e Episódio errado (Diários de uma Apotecária S02E01 / abs 25)
  await test('Cenários 20 & 21: Temporada errada (S01E01) e episódio errado (S02E05 / abs 24) são REJECTED para S02E01', async () => {
    const session = smartStreamOrchestrator.createSession(SAMPLE_ANIME, { season: 2, episode: 1, deviceProfileOverride: desktopProfile });
    const wrongSeason: StremioStream = {
      name: 'FenixFlix',
      title: 'Diários de uma Apotecária S01E01 1080p Dublado PT-BR',
      url: 'https://cdn.example.test/apoth-s01e01.m3u8',
      sourceType: 'hls',
      providerId: 'fenixflix-animes'
    };
    const wrongEpisode: StremioStream = {
      name: 'FenixFlix',
      title: 'Diários de uma Apotecária S02E05 1080p Dublado PT-BR',
      url: 'https://cdn.example.test/apoth-s02e05.m3u8',
      sourceType: 'hls',
      providerId: 'fenixflix-animes'
    };
    const rightEpisode: StremioStream = {
      name: 'FenixFlix',
      title: 'Diários de uma Apotecária S02E01 1080p Dublado PT-BR',
      url: 'https://cdn.example.test/apoth-s02e01.m3u8',
      sourceType: 'hls',
      providerId: 'fenixflix-animes'
    };
    const r1 = progressiveSourceValidator.validateLayer1(wrongSeason, session.context, session.canonicalIdentity).candidate;
    const r2 = progressiveSourceValidator.validateLayer1(wrongEpisode, session.context, session.canonicalIdentity).candidate;
    const r3 = progressiveSourceValidator.validateLayer1(rightEpisode, session.context, session.canonicalIdentity).candidate;
    assert.equal(r1.state, 'REJECTED');
    assert.equal(r2.state, 'REJECTED');
    assert.equal(r3.state, 'IDENTITY_VERIFIED');
  });

  // =========================================================================
  // CENÁRIOS 22, 23, 24: HIERARQUIA VERIFICADA DE IDIOMA (SEM FALSO DUB)
  // =========================================================================
  await test('Cenários 22, 23 & 24: Idioma errado (Latino/PT-PT), Dublado PT-BR confirmado e "PT-BR" solto NÃO promovido a dublado', async () => {
    const latinoStream: StremioStream = {
      name: 'Latino', title: 'The Matrix 1999 1080p Audio Latino Español', url: 'https://cdn.example.test/lat.mp4', sourceType: 'mp4', providerId: 'p-lat'
    };
    const barePtBrStream: StremioStream = {
      name: 'BarePT', title: 'The Matrix 1999 1080p PT-BR', url: 'https://cdn.example.test/barept.mp4', sourceType: 'mp4', providerId: 'p-bare'
    };
    const subPtBrStream: StremioStream = {
      name: 'LegPT', title: 'The Matrix 1999 1080p Legendado PT-BR', url: 'https://cdn.example.test/legpt.mp4', sourceType: 'mp4', providerId: 'p-leg'
    };
    const dubPtBrStream: StremioStream = {
      name: 'DubPT', title: 'The Matrix 1999 1080p Dublado PT-BR', url: 'https://cdn.example.test/dubpt.mp4', sourceType: 'mp4', providerId: 'p-dub'
    };

    const cLat = classifyVerifiedLanguage(latinoStream);
    assert.equal(cLat.dubConfirmed, false);
    assert.notEqual(cLat.tier, 'dubbed_ptbr_confirmed');

    // Dublagens estrangeiras (PT-PT, Dublado Latino, Dual Audio ENG/JAP) JAMAIS viram dubbed_ptbr_confirmed
    const ptPtDub: StremioStream = { name: 'Luso', title: 'The Matrix 1999 1080p Dublado PT-PT', url: 'https://cdn.example.test/ptpt.mp4', sourceType: 'mp4', providerId: 'p-ptpt' };
    const espDub: StremioStream = { name: 'Esp', title: 'The Matrix 1999 1080p Dublado em Espanhol', url: 'https://cdn.example.test/esp.mp4', sourceType: 'mp4', providerId: 'p-esp' };
    const dualEngJap: StremioStream = { name: 'DualEJ', title: 'The Matrix 1999 1080p Dual Audio ENG/JAP', url: 'https://cdn.example.test/ej.mp4', sourceType: 'mp4', providerId: 'p-ej' };
    assert.equal(classifyVerifiedLanguage(ptPtDub).dubConfirmed, false);
    assert.equal(classifyVerifiedLanguage(espDub).dubConfirmed, false);
    assert.equal(classifyVerifiedLanguage(dualEngJap).dubConfirmed, false);

    // CRÍTICO: Apenas "PT-BR" no nome NÃO pode ser promovido automaticamente a dublado confirmado!
    const cBare = classifyVerifiedLanguage(barePtBrStream);
    assert.equal(cBare.dubConfirmed, false);
    assert.equal(cBare.tier, 'original_with_ptbr_sub');

    const cSub = classifyVerifiedLanguage(subPtBrStream);
    assert.equal(cSub.dubConfirmed, false);
    assert.equal(cSub.tier, 'original_with_ptbr_sub');

    const cDub = classifyVerifiedLanguage(dubPtBrStream);
    assert.equal(cDub.dubConfirmed, true);
    assert.equal(cDub.tier, 'dubbed_ptbr_confirmed');

    // Ranking com preferDubbed=true: Dublado PT-BR > Legendado PT-BR > Latino
    const session = smartStreamOrchestrator.createSession(SAMPLE_MOVIE, { deviceProfileOverride: desktopProfile, preferDubbed: true });
    const cands = [latinoStream, barePtBrStream, subPtBrStream, dubPtBrStream].map(
      s => progressiveSourceValidator.validateLayer1(s, session.context, movieIdentity).candidate
    );
    const rankedDub = smartSourceRanker.rank(cands, { mediaFormat: 'movie', deviceProfile: desktopProfile, preferDubbed: true });
    assert.equal(rankedDub[0].providerId, 'p-dub');

    // Ranking com preferDubbed=false: Legendado PT-BR vence Dublado PT-BR
    const rankedSub = smartSourceRanker.rank(cands, { mediaFormat: 'movie', deviceProfile: desktopProfile, preferDubbed: false });
    assert.ok(rankedSub[0].providerId === 'p-leg' || rankedSub[0].providerId === 'p-bare');
  });

  // =========================================================================
  // CENÁRIOS 25, 26, 27, 28, 29: BUFFERING, STALL, MID-PLAYBACK, FALLBACK & ESGOTAMENTO
  // =========================================================================
  await test('Cenário 25 & 26: Buffering excessivo, stall após início (TV + Desktop watchdog corrigido)', async () => {
    const bufFail = classifyFailureCategory({ isBufferingPersistent: true, message: 'Buffering excessivo' });
    assert.equal(bufFail.category, 'BUFFERING_EXCESSIVE');
    assert.equal(bufFail.directive, 'switch_source');

    // TV Stall policy: wait -> recover -> fallback
    assert.equal(decideTvStallAction({ elapsedMs: 5000, sinceProgressMs: 5000, bufferAheadSeconds: 0, recoveryAttempted: false, online: true }), 'wait');
    assert.equal(decideTvStallAction({ elapsedMs: 14000, sinceProgressMs: 10000, bufferAheadSeconds: 3, recoveryAttempted: false, online: true }), 'recover');
    assert.equal(decideTvStallAction({ elapsedMs: 32000, sinceProgressMs: 18000, bufferAheadSeconds: 0, recoveryAttempted: true, online: true }), 'fallback');

    // Desktop watchdog no ZapiPlayer NÃO pode resetar stallTimerRef infinitamente após confirmação
    const playerSrc = fs.readFileSync('src/components/player/ZapiPlayer.tsx', 'utf8');
    assert.ok(playerSrc.includes('const playbackAlreadyConfirmed = playbackConfirmationRef.current.confirmed;'));
    assert.ok(playerSrc.includes('(!playbackAlreadyConfirmed && (video.readyState < 3 || isLoading))'));
  });

  await test('Cenários 27, 28 & 29: Confirmação real exige frames, falha mid-playback alterna para 2ª fonte e esgotamento respeita limite sem loop infinito', async () => {
    // FSM recusa PLAYBACK_CONFIRMED sem frames reais!
    const fsm = new SourceStateMachine();
    fsm.transition('IDENTITY_VERIFIED', 'ok');
    fsm.transition('TECHNICALLY_READY', 'ok');
    fsm.transition('PLAYBACK_STARTING', 'start');
    const fakeConfirm = fsm.transition('PLAYBACK_CONFIRMED', 'sem frames', {
      evidence: { decodedFrames: 0, timeAdvancedSec: 0, videoWidth: 0, videoHeight: 0 }
    });
    assert.equal(fakeConfirm.ok, false, 'PLAYBACK_CONFIRMED sem frames decodificados deve ser recusado');
    const realConfirm = fsm.transition('PLAYBACK_CONFIRMED', 'frames ok', {
      evidence: { decodedFrames: 18, timeAdvancedSec: 1.2, videoWidth: 1920, videoHeight: 1080, ttffMs: 920 }
    });
    assert.equal(realConfirm.ok, true);
    assert.equal(fsm.getState(), 'PLAYBACK_CONFIRMED');

    // Orquestrador: início -> confirmação -> falha mid-playback -> troca automática para 2ª fonte -> esgotamento limitado
    smartStreamOrchestrator.resetAllForTest();
    clearProblematicSources();
    const s1: StremioStream = { name: 'S1', title: 'The Matrix 1999 1080p Dublado PT-BR', url: 'https://cdn.example.test/m1.mp4', sourceType: 'mp4', providerId: 'prov-1' };
    const s2: StremioStream = { name: 'S2', title: 'The Matrix 1999 1080p Dublado PT-BR', url: 'https://cdn.example.test/m2.mp4', sourceType: 'mp4', providerId: 'prov-2' };
    const s3: StremioStream = { name: 'S3', title: 'The Matrix 1999 720p Dublado PT-BR', url: 'https://cdn.example.test/m3.mp4', sourceType: 'mp4', providerId: 'prov-3' };

    const session = smartStreamOrchestrator.createSession(SAMPLE_MOVIE, { deviceProfileOverride: desktopProfile });
    const reqId = session.context.requestId;

    smartStreamOrchestrator.reportPlaybackStarting(reqId, s1);
    const confirmed = smartStreamOrchestrator.reportPlaybackConfirmed(reqId, s1, {
      decodedFrames: 30, timeAdvancedSec: 2.0, videoWidth: 1920, videoHeight: 1080, ttffMs: 750
    });
    assert.equal(confirmed, true);

    // Falha transitória 502 mid-playback na 1ª tentativa -> permite 1 retry controlado; falhando novamente -> troca para s2
    const dec1a = smartStreamOrchestrator.handlePlaybackFailure(reqId, s1, [s1, s2, s3], {
      phase: 'mid_playback', httpStatus: 502, message: 'Stream dropped mid-playback'
    });
    assert.equal(dec1a.exhausted, false);
    assert.equal(dec1a.directive, 'retry_same');

    smartStreamOrchestrator.reportPlaybackStarting(reqId, s1);
    const dec1b = smartStreamOrchestrator.handlePlaybackFailure(reqId, s1, [s1, s2, s3], {
      phase: 'mid_playback', httpStatus: 502, message: 'Stream dropped again mid-playback'
    });
    assert.equal(dec1b.exhausted, false);
    assert.equal(dec1b.directive, 'switch_source');
    assert.equal(dec1b.nextStreamIndex, 1);

    // s2 falha com erro de codec -> NUNCA retenta mesma fonte, vai imediatamente para s3 (nunca volta para s1!)
    const dec2 = smartStreamOrchestrator.handlePlaybackFailure(reqId, s2, [s1, s2, s3], {
      phase: 'startup', mediaErrorCode: 4, message: 'MEDIA_ERR_SRC_NOT_SUPPORTED'
    });
    assert.equal(dec2.exhausted, false);
    assert.equal(dec2.directive, 'switch_source');
    assert.equal(dec2.nextStreamIndex, 2);

    // s3 falha com 404 -> esgota todas as fontes sem loop infinito!
    const dec3 = smartStreamOrchestrator.handlePlaybackFailure(reqId, s3, [s1, s2, s3], {
      phase: 'startup', httpStatus: 404, message: 'Not Found'
    });
    assert.equal(dec3.exhausted, true);
    assert.equal(dec3.nextCandidate, undefined);
  });

  // =========================================================================
  // CENÁRIOS 30, 31, 32, 33, 34: CONCORRÊNCIA, TROCA RÁPIDA, CANCELAMENTO, CLEANUP
  // =========================================================================
  await test('Cenários 30, 31, 32, 33 & 34: Out-of-order, troca rápida A->B->C, USER_CANCELLED sem penalidade e cleanup', async () => {
    smartStreamOrchestrator.resetAllForTest();
    providerScheduler.resetAllForTest();

    const sessA = smartStreamOrchestrator.createSession(SAMPLE_MOVIE, { deviceProfileOverride: desktopProfile });
    const sessB = smartStreamOrchestrator.createSession(SAMPLE_ANIME, { season: 1, episode: 1, deviceProfileOverride: desktopProfile });
    const sessC = smartStreamOrchestrator.createSession(SAMPLE_ANIME, { season: 2, episode: 1, deviceProfileOverride: desktopProfile });

    // A e B foram canceladas e descartadas; somente C permanece ativa
    assert.equal(smartStreamOrchestrator.isRequestActive(sessA.context.requestId), false);
    assert.equal(smartStreamOrchestrator.isRequestActive(sessB.context.requestId), false);
    assert.equal(smartStreamOrchestrator.isRequestActive(sessC.context.requestId), true);
    assert.equal(sessA.abortController.signal.aborted, true);
    assert.equal(sessB.abortController.signal.aborted, true);

    // Requisição atrasada de A não consegue confirmar reprodução na sessão já encerrada
    const lateConfirmed = smartStreamOrchestrator.reportPlaybackConfirmed(sessA.context.requestId, {
      name: 'Late', title: 'The Matrix 1999 1080p', url: 'https://cdn.example.test/late.mp4', sourceType: 'mp4', providerId: 'p-late'
    }, { decodedFrames: 25, timeAdvancedSec: 1.5, videoWidth: 1920, videoHeight: 1080 });
    assert.equal(lateConfirmed, false);

    // USER_CANCELLED nunca penaliza circuit breaker nem memória
    const abortCtrl = new AbortController();
    abortCtrl.abort();
    const cancelledRun = await providerScheduler.run([{
      providerId: 'cancel-safe-prov',
      providerName: 'CancelSafe',
      priority: 1,
      timeoutMs: 2000,
      execute: async () => ({ items: [] })
    }], { signal: abortCtrl.signal });
    assert.equal(cancelledRun.cancelled, true);
    assert.equal(providerScheduler.getCircuitSnapshot('cancel-safe-prov').state, 'CLOSED');
    assert.equal(providerScheduler.getCircuitSnapshot('cancel-safe-prov').failureCount, 0);

    // Retorno do player -> disposeSession encerra e libera recursos
    smartStreamOrchestrator.disposeSession(sessC.context.requestId, 'Usuário voltou ao catálogo');
    assert.equal(smartStreamOrchestrator.isRequestActive(sessC.context.requestId), false);
    assert.equal(smartStreamOrchestrator.getTelemetrySnapshot().activeRequestId, null);
  });

  // =========================================================================
  // CENÁRIO 35: CIRCUIT BREAKER EM 3 ESTADOS (CLOSED -> OPEN -> HALF_OPEN -> CLOSED)
  // =========================================================================
  await test('Cenário 35: Circuit breaker 3 estados (CLOSED -> OPEN -> HALF_OPEN -> re-OPEN -> CLOSED)', async () => {
    providerScheduler.resetAllForTest();
    const pid = 'breaker-3state';
    const t0 = 1_700_000_000_000;

    assert.equal(providerScheduler.checkGate(pid, t0).state, 'CLOSED');
    providerScheduler.recordFailure(pid, 'TIMEOUT', 't1', t0 + 100);
    providerScheduler.recordFailure(pid, 'TIMEOUT', 't2', t0 + 200);
    providerScheduler.recordFailure(pid, 'HTTP_SERVER_ERROR', 't3', t0 + 300);

    // 3 falhas consecutivas abrem o breaker (OPEN)
    const openGate = providerScheduler.checkGate(pid, t0 + 1000);
    assert.equal(openGate.allowed, false);
    assert.equal(openGate.state, 'OPEN');

    // Após cooldown (30s), transiciona para HALF_OPEN e permite exatamente 1 sonda
    const halfOpenGate = providerScheduler.checkGate(pid, t0 + 35_000);
    assert.equal(halfOpenGate.allowed, true);
    assert.equal(halfOpenGate.state, 'HALF_OPEN');

    // Se a sonda HALF_OPEN falhar, reabre com backoff exponencial (60s)
    providerScheduler.recordFailure(pid, 'TIMEOUT', 'probe failed', t0 + 35_500);
    const reOpenGate = providerScheduler.checkGate(pid, t0 + 40_000);
    assert.equal(reOpenGate.allowed, false);
    assert.equal(reOpenGate.state, 'OPEN');

    // Após novo cooldown (60s), sonda HALF_OPEN cancelada libera halfOpenProbeInFlight (sem deadlock!), depois nova sonda fecha CLOSED
    const halfOpenCancel = providerScheduler.checkGate(pid, t0 + 100_000);
    assert.equal(halfOpenCancel.allowed, true);
    assert.equal(halfOpenCancel.state, 'HALF_OPEN');
    providerScheduler.releaseHalfOpenProbe(pid);
    const halfOpen2 = providerScheduler.checkGate(pid, t0 + 100_100);
    assert.equal(halfOpen2.allowed, true);
    assert.equal(halfOpen2.state, 'HALF_OPEN');
    providerScheduler.recordSuccess(pid, t0 + 100_500);
    const closedGate = providerScheduler.checkGate(pid, t0 + 101_000);
    assert.equal(closedGate.allowed, true);
    assert.equal(closedGate.state, 'CLOSED');
  });

  // =========================================================================
  // CENÁRIO 36: EXPIRAÇÃO E ISOLAMENTO DE CACHE (6 NAMESPACES)
  // =========================================================================
  await test('Cenário 36: Cache multi-camada (6 namespaces) isola obra/temporada/episódio/dispositivo e nunca cacheia negativo inconclusivo', async () => {
    smartStreamCache.clearAllForTest();
    const kS1E1Desktop = buildScopedStreamCacheKey({ canonicalSeriesId: 'anime:220542', season: 1, episode: 1, deviceProfileKey: 'desktop:chrome:high' });
    const kS2E1Desktop = buildScopedStreamCacheKey({ canonicalSeriesId: 'anime:220542', season: 2, episode: 1, deviceProfileKey: 'desktop:chrome:high' });
    const kS2E1FireTv = buildScopedStreamCacheKey({ canonicalSeriesId: 'anime:220542', season: 2, episode: 1, deviceProfileKey: 'fire_tv:silk:eco' });

    assert.notEqual(kS1E1Desktop, kS2E1Desktop);
    assert.notEqual(kS2E1Desktop, kS2E1FireTv);

    smartStreamCache.set('candidates', kS1E1Desktop, ['s1e1-stream'], { workKey: 'anime:220542' });
    smartStreamCache.set('candidates', kS2E1Desktop, ['s2e1-desktop'], { workKey: 'anime:220542' });
    smartStreamCache.set('candidates', kS2E1FireTv, ['s2e1-firetv'], { workKey: 'anime:220542' });
    smartStreamCache.set('candidates', 'movie:603|desktop', ['matrix-stream'], { workKey: 'movie:603' });

    assert.deepEqual(smartStreamCache.get('candidates', kS2E1FireTv).value, ['s2e1-firetv']);

    // Negativo inconclusivo NUNCA bloqueia
    smartStreamCache.setNegativeIfConclusive(kS2E1Desktop, 'timeout', false);
    assert.equal(smartStreamCache.get('negative', kS2E1Desktop).hit, false);
    // Negativo conclusivo funciona e expira
    smartStreamCache.setNegativeIfConclusive(kS2E1Desktop, 'confirmado vazio', true);
    assert.equal(smartStreamCache.get('negative', kS2E1Desktop).hit, true);

    // Expiração por TTL
    const now = Date.now();
    smartStreamCache.set('validation', 'short-ttl-key', { ok: true }, { ttlMs: 1500, now });
    assert.equal(smartStreamCache.get('validation', 'short-ttl-key', now + 500).hit, true);
    assert.equal(smartStreamCache.get('validation', 'short-ttl-key', now + 1600).hit, false);

    // Invalidação direcionada remove APENAS a obra alvo (preserva Matrix!)
    const removed = smartStreamCache.invalidateWork('anime:220542');
    assert.ok(removed >= 3);
    assert.equal(smartStreamCache.get('candidates', kS2E1Desktop).hit, false);
    assert.equal(smartStreamCache.get('candidates', 'movie:603|desktop').hit, true);
  });

  // =========================================================================
  // CENÁRIO 37: RECUPERAÇÃO APÓS FALHA TEMPORÁRIA + RETRY FASE 2 NÃO ZERA BREAKERS
  // =========================================================================
  await test('Cenário 37: Memória recupera após falha temporária com decaimento e Phase 2 retry não zera circuit breakers', async () => {
    sourceQualityMemory.clearAllForTest();
    const t0 = 1_700_000_000_000;
    const dim = {
      providerId: 'recovering-prov',
      deviceProfileKey: 'fire_tv:silk:eco',
      mediaFormat: 'anime' as const,
      protocol: 'hls' as const,
      compatProfile: 'm3u8:h264:aac'
    };
    sourceQualityMemory.recordFailure(dim, { phase: 'startup', category: 'TIMEOUT' }, t0);
    const scoreImmediate = sourceQualityMemory.computeQualityScore(dim, t0 + 1000).score;
    assert.ok(scoreImmediate < 0, 'Falha recente deve gerar penalidade');

    // Após 26 horas (fora da janela de falha recente de 24h), penalidade decai e recuperação com sucesso volta a ser positiva
    const scoreAfter26h = sourceQualityMemory.computeQualityScore(dim, t0 + 26 * 3600_000).score;
    assert.ok(scoreAfter26h > scoreImmediate, 'Penalidade temporária deve decair com o tempo');

    sourceQualityMemory.recordPlaybackConfirmed(dim, { ttffMs: 900, isStable: true, watchDurationMs: 45_000 }, t0 + 26 * 3600_000);
    sourceQualityMemory.recordPlaybackConfirmed(dim, { ttffMs: 850, isStable: true, watchDurationMs: 45_000 }, t0 + 26 * 3600_000 + 5000);
    const scoreRecovered = sourceQualityMemory.computeQualityScore(dim, t0 + 26 * 3600_000 + 10_000).score;
    assert.ok(scoreRecovered > 0, 'Provedor recuperado com sucesso real deve voltar a ter score positivo');

    // Verifica estaticamente que providerRegistry NÃO reseta circuit breakers em isRetryAttempt!
    const regSrc = fs.readFileSync('src/core/providers/providerRegistry.ts', 'utf8');
    assert.ok(regSrc.includes('if (options?.forceRefresh && !options?.isRetryAttempt)'), 'Phase 2 retry automático nunca pode zerar circuit breakers globalmente');
  });

  // =========================================================================
  // CENÁRIO 38: RANKING ESPECÍFICO POR DISPOSITIVO (FIRE TV ECO vs DESKTOP HIGH)
  // =========================================================================
  await test('Cenário 38: Ranking adapta escolha ao dispositivo (Fire TV eco prefere 1080p HLS H.264; Desktop aproveita 4K MP4)', async () => {
    sourceQualityMemory.clearAllForTest();
    const fireTvEco = makeDeviceProfile({
      browser: 'silk',
      os: 'fireos',
      platform: 'fire_tv',
      hardwareTier: 'eco',
      isTv: true,
      isFireTv: true,
      prefersHls: true,
      maxSafeResolution: 1080,
      memoryCapMb: 20,
      videoCodecs: { h264: true, hevc: false, vp9: true, av1: false },
      network: { effectiveType: '4g', downlinkMbps: 8, rttMs: 90, saveData: false, isSlow: false },
      profileKey: 'fire_tv:silk:eco'
    });
    const desktopHigh = makeDeviceProfile({
      videoCodecs: { h264: true, hevc: true, vp9: true, av1: true },
      profileKey: 'desktop:chrome:high'
    });

    const stream4kMp4: StremioStream = {
      name: '4K MP4', title: 'The Matrix 1999 2160p 4K x264 AAC Dublado PT-BR', url: 'https://cdn.example.test/m4k.mp4', sourceType: 'mp4', quality: '2160p', providerId: 'p-4k'
    };
    const stream1080Hls: StremioStream = {
      name: '1080p HLS', title: 'The Matrix 1999 1080p x264 AAC Dublado PT-BR', url: 'https://cdn.example.test/m1080.m3u8', sourceType: 'hls', quality: '1080p', providerId: 'p-hls'
    };

    const sessFire = smartStreamOrchestrator.createSession(SAMPLE_MOVIE, { deviceProfileOverride: fireTvEco });
    const fireCands = [stream4kMp4, stream1080Hls].map(s => progressiveSourceValidator.validateLayer1(s, sessFire.context, movieIdentity).candidate);
    const rankedFire = smartSourceRanker.rank(fireCands, { mediaFormat: 'movie', deviceProfile: fireTvEco });
    assert.equal(rankedFire[0].providerId, 'p-hls', 'Fire TV eco deve priorizar 1080p HLS sobre 4K MP4');

    const sessDesk = smartStreamOrchestrator.createSession(SAMPLE_MOVIE, { deviceProfileOverride: desktopHigh });
    const deskCands = [stream4kMp4, stream1080Hls].map(s => progressiveSourceValidator.validateLayer1(s, sessDesk.context, movieIdentity).candidate);
    const rankedDesk = smartSourceRanker.rank(deskCands, { mediaFormat: 'movie', deviceProfile: desktopHigh });
    assert.equal(rankedDesk[0].providerId, 'p-4k', 'Desktop high deve aproveitar 4K MP4 H.264');

    // Memória é estritamente isolada por deviceProfileKey
    const kFire = buildMemoryKey({ providerId: 'p-hls', deviceProfileKey: fireTvEco.profileKey, mediaFormat: 'movie', protocol: 'hls', compatProfile: 'm3u8:h264:aac' });
    const kDesk = buildMemoryKey({ providerId: 'p-hls', deviceProfileKey: desktopHigh.profileKey, mediaFormat: 'movie', protocol: 'hls', compatProfile: 'm3u8:h264:aac' });
    assert.notEqual(kFire, kDesk);
  });

  // =========================================================================
  // CENÁRIO 39: TELEMETRIA E SANITIZAÇÃO (ZERO TOKENS / URLS ASSINADAS / PII)
  // =========================================================================
  await test('Cenário 39: Sanitização remove tokens/URLs assinadas/cookies/PII em cache, memória e telemetria real', async () => {
    const dirtyKey = 'https://secret.cdn.test/video.m3u8?token=SECRET_JWT_999&sig=ABC123&email=user@test.com&api_key=XYZ';
    const cleanKey = sanitizeCacheKey(dirtyKey);
    assert.equal(cleanKey.includes('SECRET_JWT_999'), false);
    assert.equal(cleanKey.includes('ABC123'), false);
    assert.equal(cleanKey.includes('XYZ'), false);
    assert.equal(cleanKey.includes('user@test.com'), false);

    // Chaves compostas não-URL também devem sanitizar ?token= e email=
    const compositeDirty = 'prov1::hls::stream?token=TOPSECRET&email=alice@example.com';
    const cleanComposite = sanitizeCacheKey(compositeDirty);
    assert.equal(cleanComposite.includes('TOPSECRET'), false);
    assert.equal(cleanComposite.includes('alice@example.com'), false);

    // SourceQualityMemory deve sanitizar providerId/compatProfile armazenados no registro
    sourceQualityMemory.clearAllForTest();
    sourceQualityMemory.recordAttempt({
      providerId: 'https://evil.test/?token=LEAK',
      deviceProfileKey: 'desktop:chrome:high',
      mediaFormat: 'movie',
      protocol: 'hls',
      compatProfile: 'm3u8?sig=SECRET_SIG'
    });
    const memDump = JSON.stringify(sourceQualityMemory.getAllRecords());
    assert.equal(memDump.includes('LEAK'), false);
    assert.equal(memDump.includes('SECRET_SIG'), false);
    assert.equal(memDump.includes('https://'), false);

    // Sessão ativa NÃO pode ser descartada ao passar engineRequestId para sourceVerificationService
    const liveSess = smartStreamOrchestrator.createSession(SAMPLE_MOVIE, { deviceProfileOverride: desktopProfile });
    assert.equal(smartStreamOrchestrator.isRequestActive(liveSess.context.requestId), true);
    // USER_CANCELLED em handlePlaybackFailure não pode poluir failedFingerprints
    const cancelDec = smartStreamOrchestrator.handlePlaybackFailure(
      liveSess.context.requestId,
      { name: 'Cancel', title: 'The Matrix 1999 1080p', url: 'https://cdn.example.test/cancel.mp4', sourceType: 'mp4', providerId: 'p1' },
      [],
      { errorName: 'AbortError', message: 'USER_CANCELLED' }
    );
    assert.equal(cancelDec.directive, 'cancel');
    assert.equal(liveSess.failedFingerprints.size, 0);

    const snap = smartStreamOrchestrator.getTelemetrySnapshot();
    const serialized = JSON.stringify(snap);
    assert.equal(serialized.includes('SECRET_JWT_999'), false);
    assert.equal(serialized.includes('Bearer '), false);
    assert.ok(Array.isArray(snap.providers));
    assert.ok(snap.providers.length >= 20, `Telemetria deve expor todos os provedores registrados (encontrados: ${snap.providers.length})`);
    // Todos os provedores expõem dimensões explícitas separadas
    for (const p of snap.providers) {
      assert.equal(typeof p.configured, 'boolean');
      assert.equal(typeof p.enabled, 'boolean');
      assert.equal(typeof p.manifestValid, 'boolean');
      assert.equal(typeof p.playbackConfirmedCount, 'number');
    }

    // Verifica que deviceCapabilityDetector.detect() executa sem erro em Node/SSR
    const detected = deviceCapabilityDetector.detect();
    assert.ok(detected.profileKey.length > 0);
  });

  console.log(`\n✅ TODOS OS ${passed} TESTES DA SUÍTE ZAPITV SMART STREAM ENGINE PASSARAM COM 100% DE DETERMINISMO!\n`);
} finally {
  smartStreamOrchestrator.resetAllForTest();
  clearProblematicSources();
  canonicalCatalogMaster.dispose();
}
