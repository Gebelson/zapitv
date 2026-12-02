/**
 * ZapiTV Smart Stream Engine — Core Domain Types & Invariants
 * Leaf module (zero project runtime imports).
 */

import type { StremioStream } from '../stremio/stremioTypes';

/**
 * Máquina de estados obrigatória para cada fonte de vídeo no ZapiTV Smart Stream Engine.
 */
export type SourceLifecycleState =
  | 'DISCOVERED'
  | 'IDENTITY_VERIFIED'
  | 'TECHNICALLY_READY'
  | 'PLAYBACK_STARTING'
  | 'PLAYBACK_CONFIRMED'
  | 'PLAYBACK_STABLE'
  | 'TEMPORARILY_FAILED'
  | 'INCOMPATIBLE'
  | 'REJECTED'
  | 'UNAVAILABLE'
  | 'INCONCLUSIVE';

export type FailureCategory =
  | 'TRANSIENT_NETWORK'
  | 'BUFFERING_EXCESSIVE'
  | 'CODEC_INCOMPATIBLE'
  | 'HTTP_AUTH'
  | 'HTTP_NOT_FOUND'
  | 'HTTP_UNSUPPORTED_MEDIA'
  | 'HTTP_RATE_LIMITED'
  | 'HTTP_SERVER_ERROR'
  | 'TIMEOUT'
  | 'DNS_FAILURE'
  | 'CORS_BLOCKED'
  | 'MIME_INVALID'
  | 'UNSAFE_REDIRECT'
  | 'TORRENT_NO_ENGINE'
  | 'METADATA_ONLY'
  | 'IDENTITY_MISMATCH'
  | 'EPISODE_MISMATCH'
  | 'SECURITY_BLOCKED'
  | 'ORIGIN_UNAVAILABLE'
  | 'USER_CANCELLED'
  | 'UNKNOWN';

export type RecoveryDirective =
  | 'retry_same'
  | 'recover_media'
  | 'switch_source'
  | 'reject_permanent'
  | 'cancel';

export type DevicePlatformClass =
  | 'fire_tv'
  | 'android_tv'
  | 'smart_tv'
  | 'android_mobile'
  | 'ios'
  | 'desktop';

export type HardwareTier = 'eco' | 'balanced' | 'high';

export type StreamProtocol = 'hls' | 'dash' | 'http_direct' | 'torrent' | 'embed' | 'unknown';
export type StreamContainer = 'm3u8' | 'mpd' | 'mp4' | 'webm' | 'mkv' | 'ts' | 'unknown';
export type VideoCodecName = 'h264' | 'hevc' | 'vp9' | 'av1' | 'unknown';
export type AudioCodecName = 'aac' | 'opus' | 'mp3' | 'ac3' | 'eac3' | 'dts' | 'flac' | 'unknown';

export type VerifiedLanguageTier =
  | 'dubbed_ptbr_confirmed'
  | 'dual_audio_ptbr_confirmed'
  | 'original_with_ptbr_sub'
  | 'original_confirmed'
  | 'unknown_language';

export interface DeviceCapabilityProfile {
  browser: 'chrome' | 'safari' | 'firefox' | 'edge' | 'silk' | 'webview' | 'other';
  os: 'fireos' | 'android' | 'ios' | 'windows' | 'macos' | 'linux' | 'tizen' | 'webos' | 'other';
  platform: DevicePlatformClass;
  hardwareTier: HardwareTier;
  isTv: boolean;
  isFireTv: boolean;
  isMobile: boolean;
  isHttpsOrigin: boolean;
  hlsNative: boolean;
  hlsMse: boolean;
  dashMse: boolean;
  mseSupported: boolean;
  prefersHls: boolean;
  maxSafeResolution: 480 | 720 | 1080 | 2160;
  memoryCapMb: number;
  videoCodecs: {
    h264: boolean;
    hevc: boolean;
    vp9: boolean;
    av1: boolean;
  };
  audioCodecs: {
    aac: boolean;
    opus: boolean;
    mp3: boolean;
    ac3: boolean;
    eac3: boolean;
    dts: boolean;
    flac: boolean;
  };
  containers: {
    mp4: boolean;
    webm: boolean;
    mkv: boolean;
    m3u8: boolean;
    mpd: boolean;
  };
  network: {
    effectiveType: string;
    downlinkMbps: number;
    rttMs: number;
    saveData: boolean;
    isSlow: boolean;
  };
  mediaCapabilitiesApiAvailable: boolean;
  canPlayTypeApiAvailable: boolean;
  profileKey: string;
  detectedAt: number;
}

/**
 * Separação obrigatória de 6 dimensões de saúde de provedor (elimina falsos positivos por manifesto).
 */
export interface ProviderHealthDimensions {
  providerId: string;
  providerName: string;
  enabled: boolean;
  configured: boolean;
  requiresConfiguration: boolean;
  isMetadataOnly: boolean;
  isTorrentOnly: boolean;
  manifestReachable: boolean;
  manifestValid: boolean;
  streamEndpointReachable: boolean | null;
  candidatesReturned: number;
  technicallyCompatibleCount: number;
  playbackConfirmedCount: number;
  circuitState: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  circuitOpenUntil?: number;
  rateLimitedUntil?: number;
  retryAfterMs?: number;
  httpStatus?: number;
  avgDiscoveryMs: number;
  avgTtffMs: number;
  bufferingRate: number;
  lastCheckedAt?: number;
  lastErrorCategory?: FailureCategory;
  lastErrorMessage?: string;
}

export interface StateTransitionRecord {
  from: SourceLifecycleState | null;
  to: SourceLifecycleState;
  at: number;
  reason: string;
  failureCategory?: FailureCategory;
}

export interface PlaybackEvidence {
  decodedFrames: number;
  timeAdvancedSec: number;
  videoWidth: number;
  videoHeight: number;
  ttffMs?: number;
  bufferingMs?: number;
  watchDurationMs?: number;
}

export interface CandidateScoreBreakdown {
  eliminated: boolean;
  eliminationReason?: string;
  canonicalScore: number;
  languageScore: number;
  compatibilityScore: number;
  protocolContainerScore: number;
  codecScore: number;
  resolutionScore: number;
  qualityHistoryScore: number;
  sourceMemoryScore: number;
  totalScore: number;
  notes: string[];
}

export interface LayerValidationReport {
  layer1IdentityAndSecurity: 'pending' | 'passed' | 'rejected' | 'incompatible';
  layer2TechnicalProbe: 'pending' | 'skipped' | 'passed' | 'provisional' | 'failed';
  layer3PlaybackConfirmation: 'pending' | 'confirmed' | 'stable' | 'failed';
  httpStatus?: number;
  contentType?: string;
  supportsRange?: boolean;
  redirectSafe?: boolean;
  manifestStructureValid?: boolean;
  probeLatencyMs?: number;
  reasons: string[];
}

export interface SmartSourceCandidate {
  candidateId: string;
  sourceFingerprint: string;
  providerId: string;
  stream: StremioStream;
  state: SourceLifecycleState;
  stateHistory: StateTransitionRecord[];
  failureCategory?: FailureCategory;
  protocol: StreamProtocol;
  container: StreamContainer;
  videoCodec: VideoCodecName;
  audioCodec: AudioCodecName;
  resolutionHeight: number;
  languageTier: VerifiedLanguageTier;
  dubConfirmed: boolean;
  hasPtBrSubSignal: boolean;
  deviceCompatible: boolean;
  compatibilityReasons: string[];
  validation: LayerValidationReport;
  scoreBreakdown: CandidateScoreBreakdown;
  attemptCount: number;
  lastAttemptAt?: number;
}

export interface PlaybackRequestContext {
  readonly requestId: string;
  readonly generation: number;
  readonly createdAt: number;
  readonly canonicalSeriesId: string;
  readonly canonicalId: string;
  readonly title: string;
  readonly originalTitle?: string;
  readonly mediaType: 'movie' | 'series' | 'anime';
  readonly season?: number;
  readonly episode?: number;
  readonly absoluteEpisode?: number;
  readonly tmdbId?: string;
  readonly imdbId?: string;
  readonly year?: number;
  readonly deviceProfile: DeviceCapabilityProfile;
  readonly preferDubbed: boolean;
  readonly preferredQuality?: string;
}

export interface SourceQualityMemoryRecord {
  key: string;
  providerId: string;
  deviceProfileKey: string;
  mediaFormat: 'movie' | 'series' | 'anime';
  protocol: StreamProtocol;
  compatProfile: string;
  attempts: number;
  confirmedPlaybacks: number;
  stablePlaybacks: number;
  startupFailures: number;
  midPlaybackFailures: number;
  avgTtffMs: number;
  totalBufferingMs: number;
  totalWatchMs: number;
  bufferingRate: number;
  observedCompatible: boolean;
  failureCategories: Partial<Record<FailureCategory, number>>;
  consecutiveFailures: number;
  lastVerifiedAt: number;
  lastSuccessAt?: number;
  lastFailureAt?: number;
}

export interface EngineTelemetrySnapshot {
  generatedAt: number;
  activeRequestId: string | null;
  deviceProfile: DeviceCapabilityProfile;
  totals: {
    requestsStarted: number;
    candidatesDiscovered: number;
    candidatesIdentityVerified: number;
    candidatesTechnicallyReady: number;
    candidatesRejected: number;
    candidatesIncompatible: number;
    playbacksConfirmed: number;
    playbacksStable: number;
    fallbackRecoveries: number;
    exhaustedSessions: number;
  };
  averages: {
    discoveryMs: number;
    ttffMs: number;
    bufferingRate: number;
  };
  failuresByCategory: Partial<Record<FailureCategory, number>>;
  providers: ProviderHealthDimensions[];
  activeCircuitBreakers: Array<{
    providerId: string;
    state: 'OPEN' | 'HALF_OPEN';
    openUntil?: number;
    failureCount: number;
  }>;
  memoryEntriesCount: number;
  cacheStats: Record<string, { size: number; hits: number; misses: number }>;
}
