/**
 * ZapiTV Smart Stream Engine — Progressive 3-Layer Source Validator
 *
 * Camada 1 (Zero-Network Pre-Flight):
 *   Identidade canônica, temporada/episódio/absoluto, quarentena/segurança, tipo de stream,
 *   política de origem e compatibilidade técnica real com o dispositivo.
 *   -> Transição: DISCOVERED -> IDENTITY_VERIFIED (ou REJECTED / INCOMPATIBLE).
 *
 * Camada 2 (Sonda Técnica Limitada):
 *   Executada de forma limitada (máx. 2 probes simultâneos, timeout curto, sem baixar o filme inteiro)
 *   verificando HTTP status, MIME, HTML-em-200, redirecionamentos seguros, Range e estrutura HLS/DASH.
 *   Timeout NUNCA é tratado como indisponibilidade definitiva!
 *   -> Transição: IDENTITY_VERIFIED -> TECHNICALLY_READY (ou REJECTED / INCOMPATIBLE / TEMPORARILY_FAILED).
 *   -> NUNCA promove para PLAYBACK_CONFIRMED!
 *
 * Camada 3 (Confirmação Real no Player):
 *   Feita exclusivamente via evidência real do elemento <video> no ZapiPlayer (frames decodificados,
 *   avanço de currentTime, dimensões > 0 e monitoramento de estabilidade/buffering).
 */

import type { StremioStream } from '../stremio/stremioTypes';
import type { CanonicalMediaIdentity } from '../identity/canonicalIdentity';
import { sourceConfidenceEngine } from '../identity/sourceConfidenceEngine';
import { streamValidator } from '../providers/streamValidator';
import { streamQuarantineService } from '../security/streamQuarantineService';
import { isSourceTemporarilyProblematic } from '../providers/sourceReadiness';
import { deviceCapabilityDetector } from './deviceCapabilityDetector';
import { SourceStateMachine, classifyFailureCategory } from './sourceStateMachine';
import { smartStreamCache, sanitizeCacheKey } from './smartStreamCache';
import { evaluateSourceQualityEligibility } from '../quality/mediaQualityPolicy';
import { buildStableSourceIdentity } from '../providers/sourceIdentity';
import type {
  DeviceCapabilityProfile,
  FailureCategory,
  LayerValidationReport,
  PlaybackRequestContext,
  SmartSourceCandidate
} from './types';

const PRIVATE_OR_LOCAL_HOST = /^(?:localhost|.*\.localhost|0\.\d+\.\d+\.\d+|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+|192\.168\.\d+\.\d+|169\.254\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|\[::\]|\[::1\]|\[::ffff:[^\]]+\]|\[fe80:[^\]]*\]|\[f[cd][0-9a-f]{2}:[^\]]*\]|.*\.local|.*\.internal|metadata\.google\.internal)$/i;
const PARKED_HOST_REGEX = /(?:hugedomains|sedoparking|bodis|dan\.com|afternic|godaddy|parkingcrew|above\.com|domainmarket|uniregistry|namecheap\.com\/parking|parklogic|superflixapi\.top)/i;

export interface TechnicalProbeResult {
  outcome: 'passed' | 'provisional' | 'failed';
  httpStatus?: number;
  contentType?: string;
  supportsRange?: boolean;
  redirectSafe: boolean;
  manifestStructureValid?: boolean;
  failureCategory?: FailureCategory;
  reason: string;
  latencyMs: number;
}

export type ProbeTransport = (
  url: string,
  protocol: string,
  signal?: AbortSignal
) => Promise<{
  ok: boolean;
  status?: number;
  contentType?: string;
  finalUrl?: string;
  supportsRange?: boolean;
  bodySnippet?: string;
  failureCategory?: FailureCategory;
  errorMessage?: string;
  errorName?: string;
  isCorsOpaque?: boolean;
}>;

/**
 * Valida se uma URL de mídia (ou destino pós-redirecionamento) respeita integridade SSRF/segurança.
 */
export function isSafeMediaTargetUrl(rawUrl?: string): { safe: boolean; reason?: string; failureCategory?: FailureCategory } {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { safe: false, reason: 'URL ausente', failureCategory: 'ORIGIN_UNAVAILABLE' };
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length > 4096) {
    return { safe: false, reason: 'URL excede tamanho máximo permitido', failureCategory: 'SECURITY_BLOCKED' };
  }
  if (/^(?:javascript|data|file|ftp|blob):/i.test(trimmed)) {
    return { safe: false, reason: 'Esquema de URL bloqueado por segurança', failureCategory: 'SECURITY_BLOCKED' };
  }
  // Apenas caminhos relativos de barra única (bloqueia protocol-relative `//host` e `/\host`)
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
      return { safe: false, reason: 'URL protocol-relative bloqueada por segurança SSRF', failureCategory: 'UNSAFE_REDIRECT' };
    }
    return { safe: true };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { safe: false, reason: `Protocolo não permitido: ${parsed.protocol}`, failureCategory: 'SECURITY_BLOCKED' };
    }
    if (parsed.username || parsed.password) {
      return { safe: false, reason: 'URL contendo credenciais embutidas bloqueada', failureCategory: 'SECURITY_BLOCKED' };
    }
    const cleanHost = parsed.hostname.replace(/\.+$/, '').toLowerCase();
    if (!cleanHost || PRIVATE_OR_LOCAL_HOST.test(cleanHost)) {
      return { safe: false, reason: `Destino local/privado bloqueado (${cleanHost || parsed.hostname})`, failureCategory: 'UNSAFE_REDIRECT' };
    }
    if (PARKED_HOST_REGEX.test(cleanHost)) {
      return { safe: false, reason: `Domínio estacionado bloqueado (${cleanHost})`, failureCategory: 'SECURITY_BLOCKED' };
    }
    return { safe: true };
  } catch {
    return { safe: false, reason: 'URL malformada', failureCategory: 'ORIGIN_UNAVAILABLE' };
  }
}

/**
 * Valida estrutura básica de manifesto HLS (#EXTM3U) ou DASH (<MPD) ou rejeita HTML disfarçado de vídeo.
 */
export function inspectMediaPayloadSnippet(input: {
  protocol: string;
  contentType?: string;
  bodySnippet?: string;
}): { valid: boolean; manifestStructureValid?: boolean; failureCategory?: FailureCategory; reason: string } {
  const ct = String(input.contentType || '').toLowerCase();
  const snippet = String(input.bodySnippet || '').trim();
  const lowerSnippet = snippet.toLowerCase();

  const looksLikeHtml =
    ct.includes('text/html') ||
    ct.includes('application/xhtml') ||
    lowerSnippet.startsWith('<!doctype html') ||
    lowerSnippet.startsWith('<html') ||
    /<(?:head|body|script|iframe|title)\b/i.test(lowerSnippet.slice(0, 512));

  if (looksLikeHtml) {
    return {
      valid: false,
      manifestStructureValid: false,
      failureCategory: 'MIME_INVALID',
      reason: 'Origem retornou página HTML em vez de mídia reproduzível'
    };
  }

  if (ct.includes('application/json') || ct.startsWith('image/') || ct.includes('text/css') || ct.includes('javascript')) {
    return {
      valid: false,
      manifestStructureValid: false,
      failureCategory: 'MIME_INVALID',
      reason: `Content-Type incompatível com vídeo (${ct})`
    };
  }

  if (input.protocol === 'hls') {
    if (snippet.length > 0) {
      const hasExtM3u = snippet.includes('#EXTM3U');
      const hasMediaOrVariant = /#EXTINF:|#EXT-X-STREAM-INF:|#EXT-X-TARGETDURATION:/i.test(snippet);
      if (!hasExtM3u || !hasMediaOrVariant) {
        return {
          valid: false,
          manifestStructureValid: false,
          failureCategory: 'MIME_INVALID',
          reason: 'Manifesto HLS inválido (ausência de cabeçalho #EXTM3U ou segmentos/variantes)'
        };
      }
      return {
        valid: true,
        manifestStructureValid: true,
        reason: 'Manifesto HLS estruturalmente válido'
      };
    }
    return { valid: true, manifestStructureValid: undefined, reason: 'Cabeçalho HLS aceito sem snippet' };
  }

  if (input.protocol === 'dash') {
    if (snippet.length > 0 && !/<mpd\b/i.test(snippet)) {
      return {
        valid: false,
        manifestStructureValid: false,
        failureCategory: 'MIME_INVALID',
        reason: 'Manifesto MPEG-DASH inválido (ausência de elemento <MPD>)'
      };
    }
    return { valid: true, manifestStructureValid: snippet.length > 0 ? true : undefined, reason: 'Manifesto DASH válido' };
  }

  return { valid: true, reason: 'Payload/MIME compatível com mídia direta' };
}

export function buildSourceFingerprint(stream: StremioStream): string {
  return buildStableSourceIdentity(stream).sourceFingerprint;
}

export class ProgressiveSourceValidator {
  private activeProbes = 0;
  private readonly maxConcurrentProbes = 2;

  /**
   * Camada 1: Validação imediata (identidade, episódio, segurança, compatibilidade com dispositivo).
   */
  public validateLayer1(
    stream: StremioStream,
    context: PlaybackRequestContext,
    canonicalIdentity: CanonicalMediaIdentity,
    options?: {
      alternateTitles?: string[];
      profileOverride?: DeviceCapabilityProfile;
    }
  ): { candidate: SmartSourceCandidate; machine: SourceStateMachine } {
    const profile = options?.profileOverride || context.deviceProfile;
    const compat = deviceCapabilityDetector.assessCompatibility(stream, profile);
    const machine = new SourceStateMachine('DISCOVERED', 'Candidato descoberto pelo provedor');
    const fingerprint = buildSourceFingerprint(stream);
    const validation: LayerValidationReport = {
      layer1IdentityAndSecurity: 'pending',
      layer2TechnicalProbe: 'pending',
      layer3PlaybackConfirmation: 'pending',
      reasons: []
    };

    const candidate: SmartSourceCandidate = {
      candidateId: `${context.requestId}:${fingerprint}`,
      sourceFingerprint: fingerprint,
      providerId: stream.providerId || 'unknown',
      stream,
      state: 'DISCOVERED',
      stateHistory: machine.getHistory(),
      protocol: compat.protocol,
      container: compat.container,
      videoCodec: compat.videoCodec,
      audioCodec: compat.audioCodec,
      resolutionHeight: compat.resolutionHeight,
      languageTier: 'unknown_language',
      dubConfirmed: false,
      hasPtBrSubSignal: false,
      deviceCompatible: compat.compatible,
      compatibilityReasons: [...compat.reasons],
      validation,
      scoreBreakdown: {
        eliminated: false,
        canonicalScore: 0,
        languageScore: 0,
        compatibilityScore: 0,
        protocolContainerScore: 0,
        codecScore: 0,
        resolutionScore: 0,
        qualityHistoryScore: 0,
        sourceMemoryScore: 0,
        totalScore: 0,
        notes: []
      },
      attemptCount: 0
    };

    const syncFromMachine = (failureCategory?: FailureCategory) => {
      candidate.state = machine.getState();
      candidate.stateHistory = machine.getHistory();
      if (failureCategory) candidate.failureCategory = failureCategory;
    };

    // 1.0 Política obrigatória anti-CAM / propaganda embutida / trailer ANTES de qualquer aprovação
    const qualityEval = evaluateSourceQualityEligibility(stream, {
      targetTitle: context.title,
      originalTitle: context.originalTitle,
      mediaType: context.mediaType
    });
    if (!qualityEval.eligible) {
      const reason = qualityEval.reason || 'Fonte proibida pela política de qualidade/anti-CAM';
      validation.layer1IdentityAndSecurity = 'rejected';
      validation.reasons.push(reason);
      machine.transition('REJECTED', reason, { failureCategory: 'SECURITY_BLOCKED' });
      syncFromMachine('SECURITY_BLOCKED');
      return { candidate, machine };
    }

    // 1.1 Quarentena e segurança de URL
    const quarantine = streamQuarantineService.evaluateQuarantine(stream, context.title);
    if (quarantine.isQuarantined) {
      validation.layer1IdentityAndSecurity = 'rejected';
      validation.reasons.push(quarantine.reason || 'Fonte em quarentena');
      machine.transition('REJECTED', quarantine.reason || 'Fonte em quarentena', { failureCategory: 'SECURITY_BLOCKED' });
      syncFromMachine('SECURITY_BLOCKED');
      return { candidate, machine };
    }

    // 1.1b Detecção explícita de torrent / motor P2P local antes da validação SSRF de URL
    const lowerUrl = String(stream.url || '').toLowerCase();
    const isTorrentStream = Boolean(stream.isTorrent || stream.infoHash) ||
      lowerUrl.includes('127.0.0.1:11470') ||
      lowerUrl.includes('localhost:11470') ||
      lowerUrl.startsWith('magnet:');
    if (isTorrentStream && stream.behaviorHints?.notWebReady !== false) {
      validation.layer1IdentityAndSecurity = 'incompatible';
      validation.reasons.push('Fonte torrent/P2P requer motor local (Stremio Engine) indisponível');
      machine.transition('INCOMPATIBLE', 'Torrent sem motor local disponível', { failureCategory: 'TORRENT_NO_ENGINE' });
      syncFromMachine('TORRENT_NO_ENGINE');
      return { candidate, machine };
    }

    if (stream.url) {
      const safeCheck = isSafeMediaTargetUrl(stream.url);
      if (!safeCheck.safe) {
        validation.layer1IdentityAndSecurity = 'rejected';
        validation.reasons.push(safeCheck.reason || 'URL bloqueada por segurança');
        machine.transition('REJECTED', safeCheck.reason || 'URL insegura', {
          failureCategory: safeCheck.failureCategory || 'SECURITY_BLOCKED'
        });
        syncFromMachine(safeCheck.failureCategory || 'SECURITY_BLOCKED');
        return { candidate, machine };
      }
      if (isSourceTemporarilyProblematic(stream.url)) {
        validation.layer1IdentityAndSecurity = 'pending';
        validation.reasons.push('Fonte apresentou falha recente na sessão (cooldown temporário)');
        machine.transition('TEMPORARILY_FAILED', 'Cooldown de falha temporária na sessão', {
          failureCategory: 'TRANSIENT_NETWORK'
        });
        syncFromMachine('TRANSIENT_NETWORK');
        return { candidate, machine };
      }
    }

    // 1.2 Identidade canônica, temporada e episódio
    const epParams = context.mediaType !== 'movie' && context.season && context.episode
      ? { season: context.season, episode: context.episode, absoluteEpisode: context.absoluteEpisode }
      : undefined;

    const confidenceEval = sourceConfidenceEngine.evaluate(stream, canonicalIdentity);
    if (!confidenceEval.isMatch || confidenceEval.confidence === 'REJECTED' || confidenceEval.confidence === 'QUARANTINED') {
      const reason = confidenceEval.reasons.join('; ') || `Rejeitado por confiança (${confidenceEval.confidence})`;
      const isEpMismatch = Boolean(epParams && /temporada|epis[oó]dio|absolut|season|s\d+e\d+/i.test(reason));
      const category: FailureCategory = isEpMismatch ? 'EPISODE_MISMATCH' : 'IDENTITY_MISMATCH';
      validation.layer1IdentityAndSecurity = 'rejected';
      validation.reasons.push(reason);
      machine.transition('REJECTED', reason, { failureCategory: category });
      syncFromMachine(category);
      return { candidate, machine };
    }

    const validatorOk = streamValidator.isStreamMatchingTargetTitle(
      stream,
      context.title,
      context.originalTitle,
      options?.alternateTitles || canonicalIdentity.knownAliases,
      epParams
    );
    if (!validatorOk) {
      const category: FailureCategory = epParams ? 'EPISODE_MISMATCH' : 'IDENTITY_MISMATCH';
      const reason = epParams
        ? `Stream divergente de título ou episódio T${epParams.season}E${epParams.episode}`
        : 'Stream divergente do título canônico solicitado';
      validation.layer1IdentityAndSecurity = 'rejected';
      validation.reasons.push(reason);
      machine.transition('REJECTED', reason, { failureCategory: category });
      syncFromMachine(category);
      return { candidate, machine };
    }

    // Identidade confirmada!
    machine.transition('IDENTITY_VERIFIED', `Identidade verificada (${confidenceEval.confidence})`);

    // 1.3 Compatibilidade técnica com o dispositivo (torrent sem engine, codec/container incompatível)
    if (!compat.compatible) {
      const cat = compat.failureCategory || 'CODEC_INCOMPATIBLE';
      validation.layer1IdentityAndSecurity = 'incompatible';
      validation.reasons.push(...compat.reasons);
      machine.transition('INCOMPATIBLE', compat.reasons.join('; '), { failureCategory: cat });
      syncFromMachine(cat);
      return { candidate, machine };
    }

    validation.layer1IdentityAndSecurity = 'passed';
    validation.reasons.push(`Camada 1 aprovada (${confidenceEval.confidence})`);
    syncFromMachine();
    return { candidate, machine };
  }

  /**
   * Camada 2: Sonda técnica limitada (HTTP status, MIME, HTML-em-200, redirect seguro, HLS/DASH).
   * Promove apenas até `TECHNICALLY_READY` — JAMAIS até `PLAYBACK_CONFIRMED`.
   */
  public async validateLayer2(
    candidate: SmartSourceCandidate,
    machine: SourceStateMachine,
    options?: {
      signal?: AbortSignal;
      transport?: ProbeTransport;
      timeoutMs?: number;
      skipCache?: boolean;
    }
  ): Promise<TechnicalProbeResult> {
    const start = Date.now();
    const url = String(candidate.stream.url || '').trim();

    if (machine.isTerminal()) {
      return {
        outcome: 'failed',
        redirectSafe: false,
        failureCategory: candidate.failureCategory || 'UNKNOWN',
        reason: `Candidato já está em estado terminal (${machine.getState()})`,
        latencyMs: 0
      };
    }

    const cacheKey = `${candidate.providerId}::${candidate.protocol}::${sanitizeCacheKey(url)}`;
    if (!options?.skipCache) {
      const cached = smartStreamCache.get<TechnicalProbeResult>('validation', cacheKey);
      if (cached.hit && cached.value) {
        this.applyProbeOutcome(candidate, machine, cached.value);
        return cached.value;
      }
    }

    // Limite de probes simultâneos para evitar sobrecarga de rede/Fire TV
    if (this.activeProbes >= this.maxConcurrentProbes && !options?.transport) {
      const provisional: TechnicalProbeResult = {
        outcome: 'provisional',
        redirectSafe: true,
        reason: 'Sonda adiada por limite de concorrência; liberação provisória para tentativa real no player',
        latencyMs: 0
      };
      this.applyProbeOutcome(candidate, machine, provisional);
      return provisional;
    }

    this.activeProbes += 1;
    const timeoutMs = Math.max(1200, Math.min(8000, options?.timeoutMs ?? 4500));

    try {
      const transport = options?.transport || this.defaultProbeTransport;
      const probeCtrl = new AbortController();
      const onOuterAbort = () => probeCtrl.abort(options?.signal?.reason || new Error('USER_CANCELLED'));
      options?.signal?.addEventListener('abort', onOuterAbort, { once: true });
      const timer = setTimeout(() => probeCtrl.abort(new Error('PROBE_TIMEOUT')), timeoutMs);

      let raw: Awaited<ReturnType<ProbeTransport>>;
      try {
        raw = await transport(url, candidate.protocol, probeCtrl.signal);
      } finally {
        clearTimeout(timer);
        options?.signal?.removeEventListener('abort', onOuterAbort);
      }

      const latencyMs = Date.now() - start;

      // Verifica segurança de eventual redirecionamento
      if (raw.finalUrl && raw.finalUrl !== url) {
        const redirSafety = isSafeMediaTargetUrl(raw.finalUrl);
        if (!redirSafety.safe) {
          const res: TechnicalProbeResult = {
            outcome: 'failed',
            httpStatus: raw.status,
            redirectSafe: false,
            failureCategory: 'UNSAFE_REDIRECT',
            reason: `Redirecionamento inseguro bloqueado: ${redirSafety.reason}`,
            latencyMs
          };
          smartStreamCache.set('validation', cacheKey, res, { ttlMs: 6 * 60 * 60_000, providerId: candidate.providerId });
          this.applyProbeOutcome(candidate, machine, res);
          return res;
        }
      }

      // Se o navegador bloqueou leitura JS por CORS opaco mas o <video> ainda pode tentar carregar
      if (raw.isCorsOpaque) {
        const res: TechnicalProbeResult = {
          outcome: 'provisional',
          redirectSafe: true,
          failureCategory: 'CORS_BLOCKED',
          reason: 'Sonda JS bloqueada por CORS; liberação provisória sujeita à confirmação real do player',
          latencyMs
        };
        this.applyProbeOutcome(candidate, machine, res);
        return res;
      }

      // Erro de rede / timeout / DNS na sonda: timeout NUNCA é indisponibilidade definitiva!
      if (!raw.ok && !raw.status) {
        const classified = classifyFailureCategory({
          message: raw.errorMessage,
          errorName: raw.errorName,
          isUserAborted: Boolean(options?.signal?.aborted)
        });
        const res: TechnicalProbeResult = {
          outcome: 'failed',
          redirectSafe: true,
          failureCategory: classified.category,
          reason: raw.errorMessage || classified.userMessage,
          latencyMs
        };
        // TTL curto (3 min) para falhas temporárias — nunca 24h!
        if (classified.category !== 'USER_CANCELLED') {
          smartStreamCache.set('validation', cacheKey, res, { ttlMs: 3 * 60_000, providerId: candidate.providerId });
        }
        this.applyProbeOutcome(candidate, machine, res);
        return res;
      }

      // Status HTTP >= 400
      if (raw.status && raw.status >= 400) {
        const classified = classifyFailureCategory({ httpStatus: raw.status, message: raw.errorMessage });
        const res: TechnicalProbeResult = {
          outcome: 'failed',
          httpStatus: raw.status,
          contentType: raw.contentType,
          redirectSafe: true,
          failureCategory: classified.category,
          reason: `HTTP ${raw.status} (${classified.category})`,
          latencyMs
        };
        const ttl = (raw.status === 404 || raw.status === 410 || raw.status === 415) ? 30 * 60_000 : 3 * 60_000;
        smartStreamCache.set('validation', cacheKey, res, { ttlMs: ttl, providerId: candidate.providerId });
        this.applyProbeOutcome(candidate, machine, res);
        return res;
      }

      // Validação negativa explícita retornada pelo backend/transport mesmo com status HTTP 2xx
      // (ex: domínio estacionado em 200 ou manifesto HLS inválido sem bodySnippet no JSON de resposta)
      if (!raw.ok) {
        const failureCategory: FailureCategory =
          raw.failureCategory ||
          classifyFailureCategory({
            httpStatus: raw.status,
            message: raw.errorMessage,
            isHtmlOn200: Boolean(raw.status && raw.status >= 200 && raw.status < 300)
          }).category;
        const res: TechnicalProbeResult = {
          outcome: 'failed',
          httpStatus: raw.status ?? 200,
          contentType: raw.contentType,
          redirectSafe: failureCategory !== 'UNSAFE_REDIRECT',
          manifestStructureValid: false,
          failureCategory,
          reason: raw.errorMessage || `Validação técnica reprovada (${failureCategory})`,
          latencyMs
        };
        const ttl = (failureCategory === 'SECURITY_BLOCKED' || failureCategory === 'MIME_INVALID' || failureCategory === 'UNSAFE_REDIRECT')
          ? 6 * 60 * 60_000
          : 3 * 60_000;
        smartStreamCache.set('validation', cacheKey, res, { ttlMs: ttl, providerId: candidate.providerId });
        this.applyProbeOutcome(candidate, machine, res);
        return res;
      }

      // HTTP 200/206: valida MIME, HTML-em-200 e estrutura HLS/DASH
      const payloadCheck = inspectMediaPayloadSnippet({
        protocol: candidate.protocol,
        contentType: raw.contentType,
        bodySnippet: raw.bodySnippet
      });

      if (!payloadCheck.valid) {
        const res: TechnicalProbeResult = {
          outcome: 'failed',
          httpStatus: raw.status ?? 200,
          contentType: raw.contentType,
          supportsRange: raw.supportsRange,
          redirectSafe: true,
          manifestStructureValid: false,
          failureCategory: payloadCheck.failureCategory || 'MIME_INVALID',
          reason: payloadCheck.reason,
          latencyMs
        };
        smartStreamCache.set('validation', cacheKey, res, { ttlMs: 6 * 60 * 60_000, providerId: candidate.providerId });
        this.applyProbeOutcome(candidate, machine, res);
        return res;
      }

      const passed: TechnicalProbeResult = {
        outcome: 'passed',
        httpStatus: raw.status ?? 200,
        contentType: raw.contentType,
        supportsRange: raw.supportsRange,
        redirectSafe: true,
        manifestStructureValid: payloadCheck.manifestStructureValid,
        reason: payloadCheck.reason,
        latencyMs
      };
      smartStreamCache.set('validation', cacheKey, passed, { ttlMs: 10 * 60_000, providerId: candidate.providerId });
      this.applyProbeOutcome(candidate, machine, passed);
      return passed;
    } finally {
      this.activeProbes = Math.max(0, this.activeProbes - 1);
    }
  }

  private applyProbeOutcome(
    candidate: SmartSourceCandidate,
    machine: SourceStateMachine,
    probe: TechnicalProbeResult
  ): void {
    candidate.validation.httpStatus = probe.httpStatus;
    candidate.validation.contentType = probe.contentType;
    candidate.validation.supportsRange = probe.supportsRange;
    candidate.validation.redirectSafe = probe.redirectSafe;
    candidate.validation.manifestStructureValid = probe.manifestStructureValid;
    candidate.validation.probeLatencyMs = probe.latencyMs;
    candidate.validation.reasons.push(probe.reason);

    if (probe.outcome === 'passed' || probe.outcome === 'provisional') {
      candidate.validation.layer2TechnicalProbe = probe.outcome;
      if (probe.failureCategory) {
        candidate.failureCategory = probe.failureCategory;
      }
      if (machine.getState() === 'IDENTITY_VERIFIED' || machine.getState() === 'TEMPORARILY_FAILED') {
        machine.transition('TECHNICALLY_READY', probe.reason);
      }
    } else {
      candidate.validation.layer2TechnicalProbe = 'failed';
      const cat = probe.failureCategory || 'TRANSIENT_NETWORK';
      const targetStateOverride =
        cat === 'SECURITY_BLOCKED' || cat === 'UNSAFE_REDIRECT' || cat === 'MIME_INVALID' || cat === 'HTTP_AUTH'
          ? 'REJECTED'
          : cat === 'HTTP_UNSUPPORTED_MEDIA' || cat === 'CODEC_INCOMPATIBLE' || cat === 'TORRENT_NO_ENGINE'
            ? 'INCOMPATIBLE'
            : cat === 'HTTP_NOT_FOUND'
              ? 'UNAVAILABLE'
              : undefined;
      const classified = classifyFailureCategory({
        httpStatus: probe.httpStatus,
        message: probe.reason,
        isUnsafeRedirect: cat === 'UNSAFE_REDIRECT',
        isHtmlOn200: cat === 'MIME_INVALID',
        isUserAborted: cat === 'USER_CANCELLED'
      });
      machine.transition(targetStateOverride || classified.targetState, probe.reason, { failureCategory: cat });
      candidate.failureCategory = cat;
    }

    candidate.state = machine.getState();
    candidate.stateHistory = machine.getHistory();
  }

  private defaultProbeTransport: ProbeTransport = async (url, protocol, signal) => {
    // Em ambiente browser, prioriza o validador SSRF-safe do backend para inspecionar cabeçalhos/MIME sem erro CORS
    if (typeof window !== 'undefined' && typeof fetch === 'function') {
      try {
        const res = await fetch(`/api/validate-stream?url=${encodeURIComponent(url)}`, { signal });
        if (res.ok || res.status === 400 || res.status === 403 || res.status === 415 || res.status === 429) {
          const data = await res.json().catch(() => null);
          if (data && typeof data === 'object') {
            if (data.valid) {
              return {
                ok: true,
                status: data.status || 200,
                contentType: data.contentType,
                finalUrl: data.finalUrl || url,
                supportsRange: data.supportsRange,
                bodySnippet: data.bodySnippet
              };
            }
            return {
              ok: false,
              status: data.status,
              contentType: data.contentType,
              finalUrl: data.finalUrl,
              failureCategory: data.failureCategory,
              errorMessage: data.reason || data.error || `HTTP ${data.status || res.status}`
            };
          }
        }
      } catch (err: any) {
        if (err?.name === 'AbortError') {
          return { ok: false, errorName: 'AbortError', errorMessage: 'Timeout na sonda técnica' };
        }
        // Fallback para sonda Range limitada direta quando backend local não estiver ativo (ex: vite preview)
      }
    }

    if (typeof fetch !== 'function') {
      return { ok: true, status: 200 };
    }

    try {
      const headers: Record<string, string> = protocol === 'hls' || protocol === 'dash'
        ? {}
        : { Range: 'bytes=0-4095' };
      const res = await fetch(url, { method: 'GET', headers, signal });
      const contentType = res.headers.get('content-type') || '';
      const acceptRanges = (res.headers.get('accept-ranges') || '').toLowerCase();
      const supportsRange = res.status === 206 || acceptRanges.includes('bytes');
      let bodySnippet = '';
      if (
        protocol === 'hls' ||
        protocol === 'dash' ||
        contentType.toLowerCase().includes('text/') ||
        contentType.toLowerCase().includes('html') ||
        contentType.toLowerCase().includes('mpegurl') ||
        contentType.toLowerCase().includes('xml')
      ) {
        const fullText = await res.text().catch(() => '');
        bodySnippet = fullText.slice(0, 4096);
      } else {
        try { await res.body?.cancel(); } catch {}
      }
      return {
        ok: res.ok,
        status: res.status,
        contentType,
        finalUrl: res.url || url,
        supportsRange,
        bodySnippet
      };
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        return { ok: false, errorName: 'AbortError', errorMessage: 'Timeout na sonda direta' };
      }
      const msg = String(err?.message || '');
      if (typeof window !== 'undefined' && /failed to fetch|cors|networkerror/i.test(msg)) {
        return { ok: false, isCorsOpaque: true, errorMessage: msg };
      }
      return { ok: false, errorName: err?.name, errorMessage: msg || 'Erro de rede na sonda' };
    }
  };
}

export const progressiveSourceValidator = new ProgressiveSourceValidator();
