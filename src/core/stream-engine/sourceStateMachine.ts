/**
 * ZapiTV Smart Stream Engine — Source Lifecycle State Machine & Failure Classifier
 *
 * Garante transições estritamente controladas entre os 11 estados obrigatórios.
 * Invariante fundamental: PLAYBACK_CONFIRMED e PLAYBACK_STABLE exigem evidência real
 * do player (frames decodificados, avanço de currentTime e dimensões > 0) — jamais
 * HTTP 200, manifesto válido, extensão .mp4, cabeçalho MIME ou rótulo de dublagem.
 */

import type {
  FailureCategory,
  PlaybackEvidence,
  RecoveryDirective,
  SourceLifecycleState,
  StateTransitionRecord
} from './types';

export const MANDATORY_SOURCE_STATES: readonly SourceLifecycleState[] = [
  'DISCOVERED',
  'IDENTITY_VERIFIED',
  'TECHNICALLY_READY',
  'PLAYBACK_STARTING',
  'PLAYBACK_CONFIRMED',
  'PLAYBACK_STABLE',
  'TEMPORARILY_FAILED',
  'INCOMPATIBLE',
  'REJECTED',
  'UNAVAILABLE',
  'INCONCLUSIVE'
] as const;

const ALLOWED_TRANSITIONS: Record<SourceLifecycleState, readonly SourceLifecycleState[]> = {
  DISCOVERED: [
    'IDENTITY_VERIFIED',
    'REJECTED',
    'INCOMPATIBLE',
    'TEMPORARILY_FAILED',
    'INCONCLUSIVE',
    'UNAVAILABLE'
  ],
  IDENTITY_VERIFIED: [
    'TECHNICALLY_READY',
    'INCOMPATIBLE',
    'REJECTED',
    'TEMPORARILY_FAILED',
    'INCONCLUSIVE',
    'UNAVAILABLE'
  ],
  TECHNICALLY_READY: [
    'PLAYBACK_STARTING',
    'INCOMPATIBLE',
    'REJECTED',
    'TEMPORARILY_FAILED',
    'INCONCLUSIVE',
    'UNAVAILABLE'
  ],
  PLAYBACK_STARTING: [
    'PLAYBACK_CONFIRMED',
    'TEMPORARILY_FAILED',
    'INCOMPATIBLE',
    'REJECTED',
    'UNAVAILABLE',
    'INCONCLUSIVE'
  ],
  PLAYBACK_CONFIRMED: [
    'PLAYBACK_STABLE',
    'TEMPORARILY_FAILED',
    'INCOMPATIBLE',
    'REJECTED',
    'UNAVAILABLE'
  ],
  PLAYBACK_STABLE: [
    'TEMPORARILY_FAILED',
    'UNAVAILABLE'
  ],
  TEMPORARILY_FAILED: [
    'TECHNICALLY_READY',
    'PLAYBACK_STARTING',
    'INCOMPATIBLE',
    'REJECTED',
    'UNAVAILABLE',
    'INCONCLUSIVE'
  ],
  // Estados terminais para a requisição/dispositivo atual (impede loops infinitos)
  INCOMPATIBLE: [],
  REJECTED: [],
  UNAVAILABLE: [],
  INCONCLUSIVE: ['TECHNICALLY_READY', 'PLAYBACK_STARTING', 'UNAVAILABLE']
};

export interface TransitionResult {
  ok: boolean;
  previous: SourceLifecycleState;
  current: SourceLifecycleState;
  reason: string;
}

export class SourceStateMachine {
  private state: SourceLifecycleState;
  private readonly history: StateTransitionRecord[] = [];
  private failureCategory?: FailureCategory;

  constructor(initialState: SourceLifecycleState = 'DISCOVERED', reason = 'Candidato recebido do provedor') {
    this.state = initialState;
    this.history.push({
      from: null,
      to: initialState,
      at: Date.now(),
      reason
    });
  }

  public getState(): SourceLifecycleState {
    return this.state;
  }

  public getFailureCategory(): FailureCategory | undefined {
    return this.failureCategory;
  }

  public getHistory(): StateTransitionRecord[] {
    return [...this.history];
  }

  public isTerminal(): boolean {
    return this.state === 'REJECTED' || this.state === 'INCOMPATIBLE' || this.state === 'UNAVAILABLE';
  }

  public canTransitionTo(next: SourceLifecycleState): boolean {
    if (next === this.state) return true;
    return ALLOWED_TRANSITIONS[this.state].includes(next);
  }

  /**
   * Executa transição validada. Para PLAYBACK_CONFIRMED / PLAYBACK_STABLE exige `evidence` real.
   */
  public transition(
    next: SourceLifecycleState,
    reason: string,
    options?: {
      failureCategory?: FailureCategory;
      evidence?: PlaybackEvidence;
    }
  ): TransitionResult {
    const previous = this.state;

    if (!this.canTransitionTo(next)) {
      return {
        ok: false,
        previous,
        current: previous,
        reason: `Transição bloqueada: ${previous} -> ${next} não é permitida`
      };
    }

    if (next === 'PLAYBACK_CONFIRMED') {
      const ev = options?.evidence;
      const hasRealProof = Boolean(
        ev &&
        ev.decodedFrames > 0 &&
        ev.timeAdvancedSec > 0 &&
        ev.videoWidth > 0 &&
        ev.videoHeight > 0
      );
      if (!hasRealProof) {
        return {
          ok: false,
          previous,
          current: previous,
          reason: 'PLAYBACK_CONFIRMED exige frames decodificados > 0, avanço real de tempo > 0 e dimensões de vídeo > 0'
        };
      }
    }

    if (next === 'PLAYBACK_STABLE') {
      const ev = options?.evidence;
      const watchMs = ev?.watchDurationMs ?? 0;
      const bufferMs = ev?.bufferingMs ?? 0;
      const bufferRatio = watchMs > 0 ? bufferMs / watchMs : 1;
      const isStableProof = Boolean(
        ev &&
        ev.decodedFrames > 0 &&
        ev.timeAdvancedSec >= 10 &&
        watchMs >= 10000 &&
        bufferRatio <= 0.35
      );
      if (!isStableProof) {
        return {
          ok: false,
          previous,
          current: previous,
          reason: 'PLAYBACK_STABLE exige janela sustentada de progresso com taxa de buffering controlada'
        };
      }
    }

    this.state = next;
    if (options?.failureCategory) {
      this.failureCategory = options.failureCategory;
    }
    this.history.push({
      from: previous,
      to: next,
      at: Date.now(),
      reason,
      failureCategory: options?.failureCategory
    });

    return {
      ok: true,
      previous,
      current: next,
      reason
    };
  }
}

export interface ClassifiedFailure {
  category: FailureCategory;
  targetState: SourceLifecycleState;
  directive: RecoveryDirective;
  retryable: boolean;
  quarantineSource: boolean;
  countsAgainstCircuitBreaker: boolean;
  userMessage: string;
}

/**
 * Classifica deterministicamente qualquer erro HTTP, de rede, validação ou player
 * na categoria exata de falha e na ação de recuperação segura.
 */
export function classifyFailureCategory(input: {
  httpStatus?: number;
  mediaErrorCode?: number;
  message?: string;
  errorName?: string;
  isUserAborted?: boolean;
  isIdentityMismatch?: boolean;
  isEpisodeMismatch?: boolean;
  isSecurityBlocked?: boolean;
  isTorrentNoEngine?: boolean;
  isMetadataOnly?: boolean;
  isCodecIncompatible?: boolean;
  isUnsafeRedirect?: boolean;
  isHtmlOn200?: boolean;
  isBufferingPersistent?: boolean;
  retryCount?: number;
}): ClassifiedFailure {
  const msg = String(input.message || '').toLowerCase();
  const errName = String(input.errorName || '').toLowerCase();
  const status = input.httpStatus;
  const retryCount = input.retryCount ?? 0;

  if (input.isUserAborted || (errName === 'aborterror' && /cancel|user|replaced|obsolet/i.test(msg))) {
    return {
      category: 'USER_CANCELLED',
      targetState: 'INCONCLUSIVE',
      directive: 'cancel',
      retryable: false,
      quarantineSource: false,
      countsAgainstCircuitBreaker: false,
      userMessage: 'Reprodução cancelada.'
    };
  }

  if (input.isEpisodeMismatch || /temporada.*diverg|epis[oó]dio.*diverg|wrong episode|episode mismatch/i.test(msg)) {
    return {
      category: 'EPISODE_MISMATCH',
      targetState: 'REJECTED',
      directive: 'reject_permanent',
      retryable: false,
      quarantineSource: true,
      countsAgainstCircuitBreaker: false,
      userMessage: 'Fonte incompatível com o episódio selecionado foi descartada.'
    };
  }

  if (input.isIdentityMismatch || /identidade|t[ií]tulo.*diverg|obra.*diferente|identity mismatch/i.test(msg)) {
    return {
      category: 'IDENTITY_MISMATCH',
      targetState: 'REJECTED',
      directive: 'reject_permanent',
      retryable: false,
      quarantineSource: true,
      countsAgainstCircuitBreaker: false,
      userMessage: 'Fonte de outra obra foi bloqueada por segurança.'
    };
  }

  if (input.isSecurityBlocked || /ssrf|quarentena|parked|estacionad|privad|loopback|adult|malicious|propaganda/i.test(msg)) {
    return {
      category: 'SECURITY_BLOCKED',
      targetState: 'REJECTED',
      directive: 'reject_permanent',
      retryable: false,
      quarantineSource: true,
      countsAgainstCircuitBreaker: false,
      userMessage: 'Fonte bloqueada pelas políticas de segurança.'
    };
  }

  if (input.isUnsafeRedirect || /unsafe redirect|redirecionamento inseguro|private ip redirect/i.test(msg)) {
    return {
      category: 'UNSAFE_REDIRECT',
      targetState: 'REJECTED',
      directive: 'reject_permanent',
      retryable: false,
      quarantineSource: true,
      countsAgainstCircuitBreaker: false,
      userMessage: 'Redirecionamento inseguro bloqueado.'
    };
  }

  if (input.isTorrentNoEngine || /torrent|infohash|magnet:|11470|stremio engine/i.test(msg)) {
    return {
      category: 'TORRENT_NO_ENGINE',
      targetState: 'INCOMPATIBLE',
      directive: 'switch_source',
      retryable: false,
      quarantineSource: false,
      countsAgainstCircuitBreaker: false,
      userMessage: 'Fonte P2P requer motor local indisponível neste dispositivo.'
    };
  }

  if (input.isMetadataOnly || /metadata_only|somente metadados|no stream resource/i.test(msg)) {
    return {
      category: 'METADATA_ONLY',
      targetState: 'INCOMPATIBLE',
      directive: 'switch_source',
      retryable: false,
      quarantineSource: false,
      countsAgainstCircuitBreaker: false,
      userMessage: 'Provedor fornece apenas metadados ou legendas.'
    };
  }

  if (
    input.isCodecIncompatible ||
    input.mediaErrorCode === 3 ||
    input.mediaErrorCode === 4 ||
    /codec|media_err_decode|media_err_src_not_supported|format error|unsupported.*format|hevc|ac-?3|eac-?3|dts|mkv/i.test(msg)
  ) {
    return {
      category: 'CODEC_INCOMPATIBLE',
      targetState: 'INCOMPATIBLE',
      directive: 'switch_source',
      retryable: false,
      quarantineSource: false,
      countsAgainstCircuitBreaker: false,
      userMessage: 'Formato ou codec incompatível com este dispositivo.'
    };
  }

  if (input.isHtmlOn200 || /text\/html|p[aá]gina html|mime.*inv[aá]lid|invalid mime|not extm3u|invalid manifest/i.test(msg)) {
    return {
      category: 'MIME_INVALID',
      targetState: 'REJECTED',
      directive: 'switch_source',
      retryable: false,
      // URL assinada expirada frequentemente retorna página HTML de erro; jamais banir permanentemente em localStorage!
      quarantineSource: false,
      countsAgainstCircuitBreaker: false,
      userMessage: 'O servidor retornou uma resposta inválida ou link expirado em vez de vídeo.'
    };
  }

  if (status === 401 || status === 403) {
    return {
      category: 'HTTP_AUTH',
      targetState: 'REJECTED',
      directive: 'switch_source',
      retryable: false,
      quarantineSource: false,
      countsAgainstCircuitBreaker: false,
      userMessage: `Acesso negado pela origem do vídeo (HTTP ${status}).`
    };
  }

  if (status === 404 || status === 410) {
    return {
      category: 'HTTP_NOT_FOUND',
      targetState: 'UNAVAILABLE',
      directive: 'switch_source',
      retryable: false,
      quarantineSource: false,
      countsAgainstCircuitBreaker: false,
      userMessage: `Fonte não encontrada na origem (HTTP ${status}).`
    };
  }

  if (status === 415) {
    return {
      category: 'HTTP_UNSUPPORTED_MEDIA',
      targetState: 'INCOMPATIBLE',
      directive: 'switch_source',
      retryable: false,
      quarantineSource: false,
      countsAgainstCircuitBreaker: false,
      userMessage: 'Tipo de mídia não suportado pela origem (HTTP 415).'
    };
  }

  if (status === 429 || /rate.?limit|too many requests|429/i.test(msg)) {
    return {
      category: 'HTTP_RATE_LIMITED',
      targetState: 'TEMPORARILY_FAILED',
      directive: 'switch_source',
      retryable: false,
      quarantineSource: false,
      countsAgainstCircuitBreaker: true,
      userMessage: 'Provedor temporariamente limitado por taxa de requisições (HTTP 429).'
    };
  }

  if ((status && status >= 500) || /502|503|504|bad gateway|service unavailable/i.test(msg)) {
    return {
      category: 'HTTP_SERVER_ERROR',
      targetState: 'TEMPORARILY_FAILED',
      directive: retryCount < 1 ? 'retry_same' : 'switch_source',
      retryable: retryCount < 1,
      quarantineSource: false,
      countsAgainstCircuitBreaker: true,
      userMessage: `Servidor de origem instável (HTTP ${status || '5xx'}).`
    };
  }

  if (/enotfound|err_name_not_resolved|dns/i.test(msg)) {
    return {
      category: 'DNS_FAILURE',
      targetState: 'TEMPORARILY_FAILED',
      directive: 'switch_source',
      retryable: false,
      quarantineSource: false,
      countsAgainstCircuitBreaker: true,
      userMessage: 'Não foi possível resolver o endereço da fonte (DNS).'
    };
  }

  if (/cors|access-control-allow-origin|cross-origin/i.test(msg)) {
    return {
      category: 'CORS_BLOCKED',
      targetState: 'INCOMPATIBLE',
      directive: 'switch_source',
      retryable: false,
      quarantineSource: false,
      countsAgainstCircuitBreaker: false,
      userMessage: 'A origem bloqueou acesso direto do navegador (CORS).'
    };
  }

  if (errName === 'aborterror' || errName === 'timeouterror' || /timeout|timed out|tempo limite|expir/i.test(msg)) {
    return {
      category: 'TIMEOUT',
      targetState: 'TEMPORARILY_FAILED',
      directive: retryCount < 1 ? 'retry_same' : 'switch_source',
      retryable: retryCount < 1,
      quarantineSource: false,
      countsAgainstCircuitBreaker: true,
      userMessage: 'Tempo limite excedido ao conectar com a fonte.'
    };
  }

  if (input.isBufferingPersistent || /buffering|stall|travamento|congel/i.test(msg)) {
    return {
      category: 'BUFFERING_EXCESSIVE',
      targetState: 'TEMPORARILY_FAILED',
      directive: input.isBufferingPersistent || retryCount >= 1 ? 'switch_source' : 'recover_media',
      retryable: !input.isBufferingPersistent && retryCount < 1,
      quarantineSource: false,
      countsAgainstCircuitBreaker: false,
      userMessage: 'Travamentos excessivos detectados; buscando fonte mais estável.'
    };
  }

  if (input.mediaErrorCode === 2 || /network|failed to fetch|econnrefused|econnreset|offline|rede/i.test(msg)) {
    return {
      category: 'TRANSIENT_NETWORK',
      targetState: 'TEMPORARILY_FAILED',
      directive: retryCount < 1 ? 'retry_same' : 'switch_source',
      retryable: retryCount < 1,
      quarantineSource: false,
      countsAgainstCircuitBreaker: true,
      userMessage: 'Falha temporária de conexão com a origem do vídeo.'
    };
  }

  return {
    category: 'UNKNOWN',
    targetState: 'TEMPORARILY_FAILED',
    directive: 'switch_source',
    retryable: false,
    quarantineSource: false,
    countsAgainstCircuitBreaker: false,
    userMessage: 'Falha inesperada na reprodução desta fonte.'
  };
}
