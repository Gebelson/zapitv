/**
 * ZapiTV Smart Stream Engine — Central Orchestrator (`SmartStreamOrchestrator`)
 *
 * Coordena todo o ciclo de vida das fontes de vídeo em um fluxo unificado:
 * 1. Identificador exclusivo e contexto imutável por solicitação (descarta respostas atrasadas).
 * 2. Resolução de identidade canônica, temporada, episódio e episódio absoluto.
 * 3. Detecção real de capacidades do dispositivo (`DeviceCapabilityDetector`).
 * 4. Consulta ao cache estruturado (`SmartStreamCache`) e memória de qualidade (`SourceQualityMemory`).
 * 5. Descoberta concorrente controlada (`ProviderScheduler` + `providerRegistry`) com entrega progressiva.
 * 6. Validação progressiva em 3 camadas (`ProgressiveSourceValidator`).
 * 7. Ranking baseado em evidências (`SmartSourceRanker`) com filtros eliminatórios antes da pontuação.
 * 8. Confirmação real de reprodução, monitoramento de estabilidade e recuperação categorizada sem loops infinitos.
 * 9. Telemetria agregada sanitizada para o painel administrativo.
 */

import type { ContentItem } from '../../../types';
import { ContentType } from '../../../types';
import type { StremioStream } from '../stremio/stremioTypes';
import { canonicalIdentityService, type CanonicalMediaIdentity } from '../identity/canonicalIdentity';
import { resolveCanonicalEpisodeCoordinates } from '../anime/animeSeasonNormalizer';
import { providerRegistry } from '../providers/providerRegistry';
import { getRememberedSources, type RememberedSource } from '../providers/sourceMemory';
import { markSourceTemporarilyProblematic } from '../providers/sourceReadiness';
import { streamQuarantineService } from '../security/streamQuarantineService';
import { playbackOptimizerService } from '../playback/PlaybackOptimizerService';
import { diagnosticService } from '../catalog/DiagnosticService';
import { deviceCapabilityDetector } from './deviceCapabilityDetector';
import { SourceStateMachine, classifyFailureCategory, type ClassifiedFailure } from './sourceStateMachine';
import { smartStreamCache, buildScopedStreamCacheKey } from './smartStreamCache';
import { sourceQualityMemory } from './sourceQualityMemory';
import { providerScheduler } from './providerScheduler';
import { progressiveSourceValidator, buildSourceFingerprint, type ProbeTransport } from './progressiveSourceValidator';
import { smartSourceRanker } from './smartSourceRanker';
import type {
  DeviceCapabilityProfile,
  EngineTelemetrySnapshot,
  FailureCategory,
  PlaybackEvidence,
  PlaybackRequestContext,
  ProviderHealthDimensions,
  RecoveryDirective,
  SmartSourceCandidate
} from './types';

export interface OrchestratorSession {
  readonly context: PlaybackRequestContext;
  readonly canonicalIdentity: CanonicalMediaIdentity;
  readonly abortController: AbortController;
  readonly candidates: SmartSourceCandidate[];
  readonly machines: Map<string, SourceStateMachine>;
  readonly attemptedFingerprints: Set<string>;
  readonly failedFingerprints: Set<string>;
  readonly rejectedFingerprints: Set<string>;
  activeCandidateId: string | null;
  activePlaybackStartedAt: number | null;
  fallbackCount: number;
  maxFallbackAttempts: number;
  disposed: boolean;
}

export interface DiscoveryOutcome {
  requestId: string;
  state: 'AVAILABLE' | 'UNAVAILABLE' | 'INCONCLUSIVE' | 'CANCELLED';
  context: PlaybackRequestContext;
  rankedCandidates: SmartSourceCandidate[];
  usableStreams: StremioStream[];
  rejectedCandidates: SmartSourceCandidate[];
  incompatibleCandidates: SmartSourceCandidate[];
  discoveryMs: number;
  fromCache: boolean;
  reason?: string;
}

export interface RecoveryDecision {
  directive: RecoveryDirective;
  classified: ClassifiedFailure;
  nextCandidate?: SmartSourceCandidate;
  nextStreamIndex?: number;
  exhausted: boolean;
  userMessage: string;
}

export interface ResolveAndRankOptions {
  season?: number;
  episode?: number;
  preferDubbed?: boolean;
  preferredQuality?: string;
  forceRefresh?: boolean;
  bypassNegativeCache?: boolean;
  probeTopN?: number;
  signal?: AbortSignal;
  probeTransport?: ProbeTransport;
  deviceProfileOverride?: DeviceCapabilityProfile;
  customCandidates?: StremioStream[];
  onProgressiveCandidates?: (usableStreams: StremioStream[], candidates: SmartSourceCandidate[]) => void;
}

const MAX_FALLBACK_ATTEMPTS = 5;

export class SmartStreamOrchestrator {
  private requestCounter = 0;
  private activeSession: OrchestratorSession | null = null;
  private readonly sessions = new Map<string, OrchestratorSession>();

  // Telemetria real agregada (zero dados fabricados)
  private telemetryTotals = {
    requestsStarted: 0,
    candidatesDiscovered: 0,
    candidatesIdentityVerified: 0,
    candidatesTechnicallyReady: 0,
    candidatesRejected: 0,
    candidatesIncompatible: 0,
    playbacksConfirmed: 0,
    playbacksStable: 0,
    fallbackRecoveries: 0,
    exhaustedSessions: 0
  };
  private discoverySamplesMs: number[] = [];
  private ttffSamplesMs: number[] = [];
  private failuresByCategory: Partial<Record<FailureCategory, number>> = {};

  /**
   * Cria uma nova solicitação imutável, cancelando automaticamente qualquer sessão obsoleta anterior.
   */
  public createSession(
    item: ContentItem,
    options?: {
      season?: number;
      episode?: number;
      preferDubbed?: boolean;
      preferredQuality?: string;
      deviceProfileOverride?: DeviceCapabilityProfile;
    }
  ): OrchestratorSession {
    // Cancela sessão anterior para impedir que resultados atrasados alterem a nova reprodução
    if (this.activeSession && !this.activeSession.disposed) {
      this.disposeSession(this.activeSession.context.requestId, 'Substituída por nova solicitação de reprodução');
    }

    const generation = ++this.requestCounter;
    const requestId = `sse-${generation}-${Date.now().toString(36)}`;
    const isMovie = item.mediaFormat === 'movie' || (item.mediaFormat !== 'series' && item.type === ContentType.MOVIE);
    const mediaType: 'movie' | 'series' | 'anime' = isMovie
      ? 'movie'
      : (item.type === ContentType.ANIME ? 'anime' : 'series');

    const coords = !isMovie && options?.season && options?.episode
      ? resolveCanonicalEpisodeCoordinates(item, options.season, options.episode)
      : undefined;

    const epParams = !isMovie && options?.season && options?.episode
      ? { season: options.season, episode: options.episode, absoluteEpisode: coords?.absoluteNumber }
      : undefined;

    const canonicalIdentity = canonicalIdentityService.buildIdentity(item, epParams);
    const deviceProfile = options?.deviceProfileOverride || deviceCapabilityDetector.detect();

    const context: PlaybackRequestContext = Object.freeze({
      requestId,
      generation,
      createdAt: Date.now(),
      canonicalSeriesId: canonicalIdentity.canonicalId,
      canonicalId: canonicalIdentity.canonicalId,
      title: item.title,
      originalTitle: item.originalTitle,
      mediaType,
      season: epParams?.season,
      episode: epParams?.episode,
      absoluteEpisode: epParams?.absoluteEpisode,
      tmdbId: item.tmdbId ? String(item.tmdbId) : coords?.tmdbId,
      imdbId: item.imdbId || coords?.imdbId,
      year: item.year,
      deviceProfile,
      preferDubbed: options?.preferDubbed !== false,
      preferredQuality: options?.preferredQuality
    });

    const session: OrchestratorSession = {
      context,
      canonicalIdentity,
      abortController: new AbortController(),
      candidates: [],
      machines: new Map(),
      attemptedFingerprints: new Set(),
      failedFingerprints: new Set(),
      rejectedFingerprints: new Set(),
      activeCandidateId: null,
      activePlaybackStartedAt: null,
      fallbackCount: 0,
      maxFallbackAttempts: MAX_FALLBACK_ATTEMPTS,
      disposed: false
    };

    this.activeSession = session;
    this.sessions.set(requestId, session);
    // Mantém no máximo 10 sessões recentes em memória
    if (this.sessions.size > 10) {
      const oldestKey = this.sessions.keys().next().value;
      if (oldestKey && oldestKey !== requestId) {
        this.sessions.delete(oldestKey);
      }
    }

    this.telemetryTotals.requestsStarted += 1;
    return session;
  }

  public isRequestActive(requestId: string): boolean {
    return Boolean(this.activeSession && !this.activeSession.disposed && this.activeSession.context.requestId === requestId);
  }

  public getActiveSession(): OrchestratorSession | null {
    return this.activeSession && !this.activeSession.disposed ? this.activeSession : null;
  }

  public getSession(requestId: string): OrchestratorSession | undefined {
    return this.sessions.get(requestId);
  }

  /**
   * Executa o pipeline completo: cache -> descoberta concorrente -> Camada 1 -> Camada 2 limitada -> Ranking.
   */
  public async discoverAndRank(
    item: ContentItem,
    options: ResolveAndRankOptions = {}
  ): Promise<DiscoveryOutcome> {
    const start = Date.now();
    const session = this.createSession(item, {
      season: options.season,
      episode: options.episode,
      preferDubbed: options.preferDubbed,
      preferredQuality: options.preferredQuality,
      deviceProfileOverride: options.deviceProfileOverride
    });
    const { context, canonicalIdentity } = session;

    const onExternalAbort = () => {
      this.disposeSession(context.requestId, 'Cancelado pelo chamador');
    };
    if (options.signal) {
      if (options.signal.aborted) {
        this.disposeSession(context.requestId, 'Sinal já cancelado');
        return {
          requestId: context.requestId,
          state: 'CANCELLED',
          context,
          rankedCandidates: [],
          usableStreams: [],
          rejectedCandidates: [],
          incompatibleCandidates: [],
          discoveryMs: 0,
          fromCache: false,
          reason: 'Cancelado pelo usuário'
        };
      }
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const scopedCacheKey = buildScopedStreamCacheKey({
      canonicalSeriesId: context.canonicalSeriesId,
      mediaType: context.mediaType,
      season: context.season,
      episode: context.episode,
      deviceProfileKey: context.deviceProfile.profileKey
    });

    try {
      // 1. Verifica cache estruturado (isolado por obra + temporada + episódio + dispositivo)
      if (!options.forceRefresh && !options.customCandidates) {
        const neg = !options.bypassNegativeCache
          ? smartStreamCache.get<{ reason: string }>('negative', scopedCacheKey)
          : { hit: false, stale: false };
        if (neg.hit && neg.value) {
          return {
            requestId: context.requestId,
            state: 'UNAVAILABLE',
            context,
            rankedCandidates: [],
            usableStreams: [],
            rejectedCandidates: [],
            incompatibleCandidates: [],
            discoveryMs: Date.now() - start,
            fromCache: true,
            reason: neg.value.reason
          };
        }

        const cached = smartStreamCache.get<StremioStream[]>('candidates', scopedCacheKey);
        if (cached.hit && Array.isArray(cached.value) && cached.value.length > 0) {
          const evaluated = await this.evaluateAndRankBatch(session, cached.value, {
            probeTopN: options.probeTopN ?? 0,
            probeTransport: options.probeTransport,
            rememberedSources: []
          });
          if (evaluated.usableStreams.length > 0) {
            return {
              requestId: context.requestId,
              state: 'AVAILABLE',
              context,
              ...evaluated,
              discoveryMs: Date.now() - start,
              fromCache: true
            };
          }
        }
      }

      // 2. Consulta memória de servidor em paralelo (não bloqueante, máx 400ms)
      const rememberedPromise: Promise<RememberedSource[]> = options.customCandidates
        ? Promise.resolve([])
        : Promise.race([
            getRememberedSources({
              canonicalId: context.canonicalId,
              mediaType: context.mediaType,
              season: context.season || 0,
              episode: context.episode || 0
            }).catch(() => []),
            new Promise<RememberedSource[]>(resolve => setTimeout(() => resolve([]), 400))
          ]);

      // 3. Descoberta de candidatos (customizados em teste OU via providerRegistry concorrente)
      let rawStreams: StremioStream[] = [];
      let hadTechnicalErrors = false;
      let providerResponsesCount = 0;

      if (Array.isArray(options.customCandidates)) {
        rawStreams = options.customCandidates;
        providerResponsesCount = 1;
      } else {
        const epParams = context.mediaType !== 'movie' && context.season && context.episode
          ? { season: context.season, episode: context.episode }
          : undefined;

        const targetPayload = {
          id: item.id,
          tmdbId: context.tmdbId,
          imdbId: context.imdbId,
          title: context.title,
          originalTitle: context.originalTitle,
          year: context.year,
          alternateTitles: canonicalIdentity.knownAliases,
          knownAliases: canonicalIdentity.knownAliases
        };

        rawStreams = await providerRegistry.resolveStreams(
          context.mediaType,
          targetPayload,
          epParams,
          {
            signal: session.abortController.signal,
            forceRefresh: options.forceRefresh,
            bypassNegativeCache: options.bypassNegativeCache,
            onProviderResult: (detail) => {
              if (!this.isRequestActive(context.requestId)) return;
              providerResponsesCount += 1;
              diagnosticService.recordProviderQuery(
                detail.providerId,
                detail.durationMs || 0,
                detail.outcome === 'SUCCESS_WITH_STREAMS' || detail.outcome === 'SUCCESS_EMPTY'
              );
              if (
                detail.outcome === 'TIMEOUT' ||
                detail.outcome === 'NETWORK_FAILURE' ||
                detail.outcome === 'HTTP_FAILURE' ||
                detail.outcome === 'INVALID_RESPONSE'
              ) {
                hadTechnicalErrors = true;
              }
            },
            onProgressiveStreams: (progressive) => {
              if (!this.isRequestActive(context.requestId) || !progressive?.length) return;
              const quick = this.evaluateLayer1AndRankSync(session, progressive, []);
              if (quick.usableStreams.length > 0) {
                options.onProgressiveCandidates?.(quick.usableStreams, quick.rankedCandidates);
              }
            }
          }
        );
      }

      if (!this.isRequestActive(context.requestId)) {
        return {
          requestId: context.requestId,
          state: 'CANCELLED',
          context,
          rankedCandidates: [],
          usableStreams: [],
          rejectedCandidates: [],
          incompatibleCandidates: [],
          discoveryMs: Date.now() - start,
          fromCache: false,
          reason: 'Solicitação substituída ou cancelada durante descoberta'
        };
      }

      const rememberedSources = await rememberedPromise;
      const evaluated = await this.evaluateAndRankBatch(session, rawStreams, {
        probeTopN: options.probeTopN ?? 2,
        probeTransport: options.probeTransport,
        rememberedSources
      });

      const discoveryMs = Date.now() - start;
      this.recordDiscoveryLatency(discoveryMs);

      if (!this.isRequestActive(context.requestId)) {
        return {
          requestId: context.requestId,
          state: 'CANCELLED',
          context,
          rankedCandidates: [],
          usableStreams: [],
          rejectedCandidates: [],
          incompatibleCandidates: [],
          discoveryMs,
          fromCache: false,
          reason: 'Solicitação cancelada durante validação'
        };
      }

      if (evaluated.usableStreams.length > 0) {
        smartStreamCache.set('candidates', scopedCacheKey, evaluated.usableStreams, {
          workKey: context.canonicalSeriesId
        });
        return {
          requestId: context.requestId,
          state: 'AVAILABLE',
          context,
          ...evaluated,
          discoveryMs,
          fromCache: false
        };
      }

      // Sem fontes utilizáveis: diferencia conclusivamente UNAVAILABLE de INCONCLUSIVE
      const isConclusive = !hadTechnicalErrors && providerResponsesCount > 0;
      const finalState: 'UNAVAILABLE' | 'INCONCLUSIVE' = isConclusive ? 'UNAVAILABLE' : 'INCONCLUSIVE';
      const reason = isConclusive
        ? 'Nenhuma fonte compatível e válida disponível para este conteúdo.'
        : 'Não foi possível concluir a verificação devido a falhas temporárias de rede ou provedores.';

      smartStreamCache.setNegativeIfConclusive(scopedCacheKey, reason, isConclusive);

      return {
        requestId: context.requestId,
        state: finalState,
        context,
        ...evaluated,
        discoveryMs,
        fromCache: false,
        reason
      };
    } finally {
      if (options.signal) {
        options.signal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  private evaluateLayer1AndRankSync(
    session: OrchestratorSession,
    streams: StremioStream[],
    rememberedSources: RememberedSource[]
  ) {
    const deduped = new Map<string, StremioStream>();
    for (const s of streams) {
      if (!s) continue;
      const fp = buildSourceFingerprint(s);
      if (!deduped.has(fp)) deduped.set(fp, s);
    }

    const batchCandidates: SmartSourceCandidate[] = [];
    const confidenceMap = new Map<string, 'VERIFIED' | 'PROVISIONAL' | 'SUSPICIOUS'>();
    for (const stream of deduped.values()) {
      const { candidate, machine } = progressiveSourceValidator.validateLayer1(
        stream,
        session.context,
        session.canonicalIdentity
      );
      const confReason = candidate.validation.reasons.find(r => /Camada 1 aprovada \((VERIFIED|PROVISIONAL|SUSPICIOUS)\)/.test(r));
      const matchedConf = confReason?.match(/\((VERIFIED|PROVISIONAL|SUSPICIOUS)\)/)?.[1] as ('VERIFIED' | 'PROVISIONAL' | 'SUSPICIOUS') | undefined;
      if (matchedConf) {
        confidenceMap.set(candidate.candidateId, matchedConf);
      }
      session.machines.set(candidate.candidateId, machine);
      batchCandidates.push(candidate);
    }

    const ranked = smartSourceRanker.rank(batchCandidates, {
      mediaFormat: session.context.mediaType,
      deviceProfile: session.context.deviceProfile,
      preferDubbed: session.context.preferDubbed,
      preferredQuality: session.context.preferredQuality,
      rememberedSources,
      canonicalConfidenceByCandidateId: confidenceMap
    });

    const usable = ranked.filter(c => !c.scoreBreakdown.eliminated);
    return {
      rankedCandidates: ranked,
      usableStreams: usable.map(c => c.stream),
      rejectedCandidates: ranked.filter(c => c.state === 'REJECTED'),
      incompatibleCandidates: ranked.filter(c => c.state === 'INCOMPATIBLE')
    };
  }

  private async evaluateAndRankBatch(
    session: OrchestratorSession,
    streams: StremioStream[],
    options: {
      probeTopN: number;
      probeTransport?: ProbeTransport;
      rememberedSources: RememberedSource[];
    }
  ) {
    const deduped = new Map<string, StremioStream>();
    for (const s of streams) {
      if (!s) continue;
      const fp = buildSourceFingerprint(s);
      if (!deduped.has(fp)) deduped.set(fp, s);
    }

    session.candidates.length = 0;
    session.machines.clear();
    const batchConfidenceMap = new Map<string, 'VERIFIED' | 'PROVISIONAL' | 'SUSPICIOUS'>();

    for (const stream of deduped.values()) {
      this.telemetryTotals.candidatesDiscovered += 1;
      const { candidate, machine } = progressiveSourceValidator.validateLayer1(
        stream,
        session.context,
        session.canonicalIdentity
      );
      const confReason = candidate.validation.reasons.find(r => /Camada 1 aprovada \((VERIFIED|PROVISIONAL|SUSPICIOUS)\)/.test(r));
      const matchedConf = confReason?.match(/\((VERIFIED|PROVISIONAL|SUSPICIOUS)\)/)?.[1] as ('VERIFIED' | 'PROVISIONAL' | 'SUSPICIOUS') | undefined;
      if (matchedConf) {
        batchConfidenceMap.set(candidate.candidateId, matchedConf);
      }
      session.candidates.push(candidate);
      session.machines.set(candidate.candidateId, machine);

      if (candidate.state === 'IDENTITY_VERIFIED') {
        this.telemetryTotals.candidatesIdentityVerified += 1;
      } else if (candidate.state === 'REJECTED') {
        this.telemetryTotals.candidatesRejected += 1;
        this.bumpFailureCategory(candidate.failureCategory || 'IDENTITY_MISMATCH');
        diagnosticService.recordRejection(
          candidate.failureCategory === 'SECURITY_BLOCKED' ? 'parkedOrAdDomain' :
          candidate.failureCategory === 'IDENTITY_MISMATCH' || candidate.failureCategory === 'EPISODE_MISMATCH' ? 'identityMismatch' :
          'other'
        );
      } else if (candidate.state === 'INCOMPATIBLE') {
        this.telemetryTotals.candidatesIncompatible += 1;
        this.bumpFailureCategory(candidate.failureCategory || 'CODEC_INCOMPATIBLE');
        diagnosticService.recordRejection('invalidMediaFormat');
      }
    }

    // Ranking preliminar pós-Camada 1 para escolher apenas os top N candidatos para sonda Camada 2
    let ranked = smartSourceRanker.rank(session.candidates, {
      mediaFormat: session.context.mediaType,
      deviceProfile: session.context.deviceProfile,
      preferDubbed: session.context.preferDubbed,
      preferredQuality: session.context.preferredQuality,
      rememberedSources: options.rememberedSources,
      canonicalConfidenceByCandidateId: batchConfidenceMap
    });

    const toProbe = ranked
      .filter(c => !c.scoreBreakdown.eliminated && c.state === 'IDENTITY_VERIFIED')
      .slice(0, Math.max(0, options.probeTopN));

    if (toProbe.length > 0 && !session.abortController.signal.aborted) {
      await Promise.all(
        toProbe.map(async cand => {
          const machine = session.machines.get(cand.candidateId);
          if (!machine) return;
          await progressiveSourceValidator.validateLayer2(cand, machine, {
            signal: session.abortController.signal,
            transport: options.probeTransport
          });
          if (cand.state === 'TECHNICALLY_READY') {
            this.telemetryTotals.candidatesTechnicallyReady += 1;
          } else if (cand.state === 'REJECTED') {
            this.telemetryTotals.candidatesRejected += 1;
            this.bumpFailureCategory(cand.failureCategory || 'MIME_INVALID');
          } else if (cand.state === 'INCOMPATIBLE') {
            this.telemetryTotals.candidatesIncompatible += 1;
            this.bumpFailureCategory(cand.failureCategory || 'CODEC_INCOMPATIBLE');
          } else if (cand.failureCategory) {
            this.bumpFailureCategory(cand.failureCategory);
          }
        })
      );

      // Re-rankeia com as evidências obtidas na Camada 2
      ranked = smartSourceRanker.rank(session.candidates, {
        mediaFormat: session.context.mediaType,
        deviceProfile: session.context.deviceProfile,
        preferDubbed: session.context.preferDubbed,
        preferredQuality: session.context.preferredQuality,
        rememberedSources: options.rememberedSources,
        canonicalConfidenceByCandidateId: batchConfidenceMap
      });
    }

    // Candidatos elegíveis: não eliminados e que não falharam na Camada 2
    const usable = ranked.filter(c => !c.scoreBreakdown.eliminated && c.state !== 'TEMPORARILY_FAILED');
    // Se todos os sondados tiveram falha temporária (ex: timeout), preserva os provisórios para tentativa no player sem descartar como definitivo
    const fallbackUsable = usable.length > 0
      ? usable
      : ranked.filter(c => !c.scoreBreakdown.eliminated);

    return {
      rankedCandidates: ranked,
      usableStreams: fallbackUsable.map(c => c.stream),
      rejectedCandidates: ranked.filter(c => c.state === 'REJECTED'),
      incompatibleCandidates: ranked.filter(c => c.state === 'INCOMPATIBLE')
    };
  }

  /**
   * Garante registro de um stream entregue ao player (mesmo quando veio de verifiedStreams ou lista externa).
   */
  public ensureCandidateForStream(session: OrchestratorSession, stream: StremioStream): SmartSourceCandidate {
    const fp = buildSourceFingerprint(stream);
    const existing = session.candidates.find(c => c.sourceFingerprint === fp);
    if (existing) return existing;

    const { candidate, machine } = progressiveSourceValidator.validateLayer1(
      stream,
      session.context,
      session.canonicalIdentity
    );
    if (machine.getState() === 'IDENTITY_VERIFIED') {
      machine.transition('TECHNICALLY_READY', 'Liberado para tentativa real no player');
      candidate.state = machine.getState();
      candidate.stateHistory = machine.getHistory();
    }
    session.candidates.push(candidate);
    session.machines.set(candidate.candidateId, machine);
    return candidate;
  }

  /**
   * Registra início real de tentativa de reprodução (`PLAYBACK_STARTING`).
   */
  public reportPlaybackStarting(requestId: string, stream: StremioStream): SmartSourceCandidate | null {
    const session = this.sessions.get(requestId);
    if (!session || session.disposed) return null;

    const cand = this.ensureCandidateForStream(session, stream);
    const machine = session.machines.get(cand.candidateId);
    if (machine) {
      if (machine.getState() === 'IDENTITY_VERIFIED') {
        machine.transition('TECHNICALLY_READY', 'Pronto para tentativa no player');
      }
      machine.transition('PLAYBACK_STARTING', 'Player iniciou carregamento da mídia');
      cand.state = machine.getState();
      cand.stateHistory = machine.getHistory();
    }

    cand.attemptCount += 1;
    cand.lastAttemptAt = Date.now();
    session.activeCandidateId = cand.candidateId;
    session.activePlaybackStartedAt = Date.now();
    session.attemptedFingerprints.add(cand.sourceFingerprint);

    sourceQualityMemory.recordAttempt(this.buildMemoryDimension(session.context, cand));
    return cand;
  }

  /**
   * Confirma reprodução REAL (`PLAYBACK_CONFIRMED`) exigindo frames decodificados + progresso + dimensões.
   */
  public reportPlaybackConfirmed(
    requestId: string,
    stream: StremioStream,
    evidence: PlaybackEvidence
  ): boolean {
    const session = this.sessions.get(requestId);
    if (!session || session.disposed) return false;

    const cand = this.ensureCandidateForStream(session, stream);
    const machine = session.machines.get(cand.candidateId);
    if (!machine) return false;

    if (machine.getState() !== 'PLAYBACK_STARTING') {
      if (machine.getState() === 'IDENTITY_VERIFIED') machine.transition('TECHNICALLY_READY', 'Pronto');
      if (machine.getState() === 'TECHNICALLY_READY') machine.transition('PLAYBACK_STARTING', 'Iniciado');
    }

    const res = machine.transition('PLAYBACK_CONFIRMED', 'Frames reais decodificados e avanço de tempo confirmados', {
      evidence
    });
    if (!res.ok) return false;

    cand.state = machine.getState();
    cand.stateHistory = machine.getHistory();
    cand.validation.layer3PlaybackConfirmation = 'confirmed';
    session.fallbackCount = 0;

    const measuredTtff = evidence.ttffMs ?? (
      session.activePlaybackStartedAt ? Math.max(50, Date.now() - session.activePlaybackStartedAt) : undefined
    );
    if (measuredTtff && measuredTtff > 0 && measuredTtff < 60_000) {
      this.ttffSamplesMs.push(measuredTtff);
      if (this.ttffSamplesMs.length > 100) this.ttffSamplesMs.shift();
    }

    this.telemetryTotals.playbacksConfirmed += 1;
    providerScheduler.recordSuccess(cand.providerId);
    sourceQualityMemory.recordPlaybackConfirmed(
      this.buildMemoryDimension(session.context, cand),
      {
        ttffMs: measuredTtff,
        isStable: false,
        bufferingMs: evidence.bufferingMs,
        watchDurationMs: evidence.watchDurationMs
      }
    );
    playbackOptimizerService.recordPlaybackConfirmedForDevice(cand.providerId, measuredTtff);
    return true;
  }

  /**
   * Promove reprodução confirmada para `PLAYBACK_STABLE` após janela sustentada sem buffering excessivo.
   */
  public reportPlaybackStable(
    requestId: string,
    stream: StremioStream,
    evidence: PlaybackEvidence
  ): boolean {
    const session = this.sessions.get(requestId);
    if (!session || session.disposed) return false;

    const cand = this.ensureCandidateForStream(session, stream);
    const machine = session.machines.get(cand.candidateId);
    if (!machine || machine.getState() !== 'PLAYBACK_CONFIRMED') return false;

    const res = machine.transition('PLAYBACK_STABLE', 'Reprodução estável mantida na janela de observação', {
      evidence
    });
    if (!res.ok) return false;

    cand.state = machine.getState();
    cand.stateHistory = machine.getHistory();
    cand.validation.layer3PlaybackConfirmation = 'stable';
    this.telemetryTotals.playbacksStable += 1;

    sourceQualityMemory.recordPlaybackStable(
      this.buildMemoryDimension(session.context, cand),
      {
        bufferingMs: evidence.bufferingMs,
        watchDurationMs: evidence.watchDurationMs
      }
    );
    return true;
  }

  /**
   * Classifica falha de reprodução, atualiza memória/circuit breaker/quarentena e decide
   * deterministicamente a próxima ação sem loops infinitos nem retorno a fontes rejeitadas.
   */
  public handlePlaybackFailure(
    requestId: string,
    failedStream: StremioStream,
    availableStreams: StremioStream[],
    errorInput: {
      httpStatus?: number;
      mediaErrorCode?: number;
      message?: string;
      errorName?: string;
      phase?: 'startup' | 'mid_playback';
      isBufferingPersistent?: boolean;
      bufferingMs?: number;
      watchDurationMs?: number;
    }
  ): RecoveryDecision {
    const session = this.sessions.get(requestId);
    const cand = session ? this.ensureCandidateForStream(session, failedStream) : null;
    const retryCount = cand ? Math.max(0, cand.attemptCount - 1) : 0;

    const classified = classifyFailureCategory({
      httpStatus: errorInput.httpStatus,
      mediaErrorCode: errorInput.mediaErrorCode,
      message: errorInput.message,
      errorName: errorInput.errorName,
      isBufferingPersistent: errorInput.isBufferingPersistent,
      retryCount
    });

    this.bumpFailureCategory(classified.category);

    // Cancelamento voluntário pelo usuário JAMAIS polui failedFingerprints, quarentena, memória ou circuit breaker!
    if (classified.directive === 'cancel' || classified.category === 'USER_CANCELLED') {
      return {
        directive: 'cancel',
        classified,
        exhausted: false,
        userMessage: classified.userMessage
      };
    }

    if (!session || session.disposed) {
      return {
        directive: 'cancel',
        classified,
        exhausted: true,
        userMessage: classified.userMessage
      };
    }

    if (cand) {
      const machine = session.machines.get(cand.candidateId);
      machine?.transition(classified.targetState, errorInput.message || classified.userMessage, {
        failureCategory: classified.category
      });
      if (machine) {
        cand.state = machine.getState();
        cand.stateHistory = machine.getHistory();
      }
      cand.failureCategory = classified.category;
      cand.validation.layer3PlaybackConfirmation = 'failed';

      if (classified.targetState === 'REJECTED' || classified.targetState === 'INCOMPATIBLE') {
        session.rejectedFingerprints.add(cand.sourceFingerprint);
      } else {
        session.failedFingerprints.add(cand.sourceFingerprint);
      }

      if (classified.quarantineSource) {
        streamQuarantineService.quarantine(
          failedStream.infoHash || failedStream.url || cand.candidateId,
          errorInput.message || classified.category,
          failedStream.infoHash ? 'infoHash' : 'url',
          session.context.title,
          cand.providerId
        );
      }
      if (failedStream.url) {
        markSourceTemporarilyProblematic(failedStream.url, errorInput.message || classified.userMessage);
      }

      if (classified.countsAgainstCircuitBreaker) {
        if (classified.category === 'HTTP_RATE_LIMITED') {
          providerScheduler.recordRateLimit(cand.providerId, undefined, errorInput.message);
        } else {
          providerScheduler.recordFailure(cand.providerId, classified.category, errorInput.message);
        }
      }

      sourceQualityMemory.recordFailure(this.buildMemoryDimension(session.context, cand), {
        phase: errorInput.phase || 'startup',
        category: classified.category,
        bufferingMs: errorInput.bufferingMs,
        watchDurationMs: errorInput.watchDurationMs
      });
      if (classified.category !== 'HTTP_AUTH') {
        playbackOptimizerService.recordPlaybackFailureForDevice(cand.providerId);
      }
    }

    if ((classified.directive === 'retry_same' || classified.directive === 'recover_media') && retryCount < 1) {
      return {
        directive: classified.directive,
        classified,
        exhausted: false,
        userMessage: classified.userMessage
      };
    }

    // Seleção determinística do próximo candidato válido nunca rejeitado nem esgotado (impede loop infinito)
    session.fallbackCount += 1;
    if (session.fallbackCount > session.maxFallbackAttempts) {
      this.telemetryTotals.exhaustedSessions += 1;
      return {
        directive: 'switch_source',
        classified,
        exhausted: true,
        userMessage: 'Todas as fontes compatíveis falharam após o limite seguro de tentativas.'
      };
    }

    for (let i = 0; i < availableStreams.length; i++) {
      const candidateStream = availableStreams[i];
      if (!candidateStream) continue;
      const fp = buildSourceFingerprint(candidateStream);
      if (session.rejectedFingerprints.has(fp) || session.failedFingerprints.has(fp)) {
        continue;
      }
      const nextCand = this.ensureCandidateForStream(session, candidateStream);
      if (nextCand.state === 'REJECTED' || nextCand.state === 'INCOMPATIBLE' || !nextCand.deviceCompatible) {
        session.rejectedFingerprints.add(fp);
        continue;
      }

      this.telemetryTotals.fallbackRecoveries += 1;
      return {
        directive: 'switch_source',
        classified,
        nextCandidate: nextCand,
        nextStreamIndex: i,
        exhausted: false,
        userMessage: classified.userMessage
      };
    }

    this.telemetryTotals.exhaustedSessions += 1;
    return {
      directive: 'switch_source',
      classified,
      exhausted: true,
      userMessage: 'Nenhuma outra fonte compatível disponível para este conteúdo.'
    };
  }

  /**
   * Encerra sessão ativa e cancela qualquer operação pendente.
   */
  public disposeSession(requestId: string, reason = 'Sessão encerrada'): void {
    const session = this.sessions.get(requestId);
    if (!session || session.disposed) return;
    session.disposed = true;
    try {
      session.abortController.abort(new Error(reason));
    } catch {}
    if (this.activeSession?.context.requestId === requestId) {
      this.activeSession = null;
    }
  }

  /**
   * Snapshot real e sanitizado para o painel administrativo de diagnóstico.
   */
  public getTelemetrySnapshot(): EngineTelemetrySnapshot {
    const profile = deviceCapabilityDetector.detect();
    const providers = providerRegistry.getProviders();
    const memoryRecords = sourceQualityMemory.getAllRecords();

    const providerDimensions: ProviderHealthDimensions[] = providers.map(p => {
      const cb = providerScheduler.getCircuitSnapshot(p.id);
      const mem = sourceQualityMemory.getProviderAggregateForDevice(p.id, profile.profileKey);
      const isMetadataOnly = p.deliveryCapacity === 'METADATA_ONLY' || p.id === 'stremio-cinemeta' || p.id === 'stremio-opensubtitles';
      const isTorrentOnly = p.deliveryCapacity === 'TORRENT_ONLY';
      const manifestValid = Boolean(
        p.healthDimensions?.manifestValid ||
        p.healthState === 'MANIFEST_VALID' ||
        p.healthState === 'STREAM_ENDPOINT_OPERATIONAL'
      );
      const streamReachable = isMetadataOnly || (p.requiresConfig && !p.configKey)
        ? null
        : (p.healthDimensions ? p.healthDimensions.streamEndpointReachable : p.healthState === 'STREAM_ENDPOINT_OPERATIONAL');

      return {
        providerId: p.id,
        providerName: p.name,
        enabled: p.enabled,
        configured: !p.requiresConfig || Boolean(p.configKey),
        requiresConfiguration: Boolean(p.requiresConfig),
        isMetadataOnly,
        isTorrentOnly,
        manifestReachable: p.healthDimensions?.manifestReachable ?? (p.status === 'online' || manifestValid),
        manifestValid,
        streamEndpointReachable: streamReachable,
        candidatesReturned: Math.max(p.healthDimensions?.candidatesReturned || 0, mem.attempts),
        technicallyCompatibleCount: Math.max(p.healthDimensions?.technicallyCompatibleCount || 0, mem.confirmedPlaybacks),
        playbackConfirmedCount: mem.confirmedPlaybacks,
        circuitState: cb.state,
        circuitOpenUntil: cb.openUntil,
        rateLimitedUntil: cb.rateLimitedUntil,
        avgDiscoveryMs: p.latencyMs || 0,
        avgTtffMs: mem.avgTtffMs,
        bufferingRate: mem.bufferingRate,
        lastCheckedAt: p.lastChecked ? Date.parse(p.lastChecked) || undefined : undefined,
        lastErrorCategory: cb.lastErrorCategory || p.healthDimensions?.lastErrorCategory,
        lastErrorMessage: cb.lastErrorMessage || p.errorMessage
      };
    });

    const avgDiscovery = this.discoverySamplesMs.length > 0
      ? Math.round(this.discoverySamplesMs.reduce((a, b) => a + b, 0) / this.discoverySamplesMs.length)
      : 0;
    const avgTtff = this.ttffSamplesMs.length > 0
      ? Math.round(this.ttffSamplesMs.reduce((a, b) => a + b, 0) / this.ttffSamplesMs.length)
      : 0;
    const totalBuf = memoryRecords.reduce((acc, r) => acc + r.totalBufferingMs, 0);
    const totalWatch = memoryRecords.reduce((acc, r) => acc + r.totalWatchMs, 0);

    return {
      generatedAt: Date.now(),
      activeRequestId: this.activeSession?.context.requestId || null,
      deviceProfile: profile,
      totals: { ...this.telemetryTotals },
      averages: {
        discoveryMs: avgDiscovery,
        ttffMs: avgTtff,
        bufferingRate: totalWatch > 0 ? Number(Math.min(1, totalBuf / totalWatch).toFixed(4)) : 0
      },
      failuresByCategory: { ...this.failuresByCategory },
      providers: providerDimensions,
      activeCircuitBreakers: providerScheduler.getActiveCircuitBreakers(),
      memoryEntriesCount: memoryRecords.length,
      cacheStats: smartStreamCache.getStats()
    };
  }

  public resetAllForTest(): void {
    if (this.activeSession) {
      this.disposeSession(this.activeSession.context.requestId, 'Test reset');
    }
    this.sessions.clear();
    this.requestCounter = 0;
    this.telemetryTotals = {
      requestsStarted: 0,
      candidatesDiscovered: 0,
      candidatesIdentityVerified: 0,
      candidatesTechnicallyReady: 0,
      candidatesRejected: 0,
      candidatesIncompatible: 0,
      playbacksConfirmed: 0,
      playbacksStable: 0,
      fallbackRecoveries: 0,
      exhaustedSessions: 0
    };
    this.discoverySamplesMs = [];
    this.ttffSamplesMs = [];
    this.failuresByCategory = {};
    providerScheduler.resetAllForTest();
    smartStreamCache.clearAllForTest();
    sourceQualityMemory.clearAllForTest();
  }

  private buildMemoryDimension(context: PlaybackRequestContext, cand: SmartSourceCandidate) {
    return {
      providerId: cand.providerId,
      deviceProfileKey: context.deviceProfile.profileKey,
      mediaFormat: context.mediaType,
      protocol: cand.protocol,
      compatProfile: `${cand.container}:${cand.videoCodec}:${cand.audioCodec}`
    };
  }

  private recordDiscoveryLatency(ms: number): void {
    if (ms >= 0 && ms < 60_000) {
      this.discoverySamplesMs.push(ms);
      if (this.discoverySamplesMs.length > 100) this.discoverySamplesMs.shift();
    }
  }

  private bumpFailureCategory(category: FailureCategory): void {
    this.failuresByCategory[category] = (this.failuresByCategory[category] || 0) + 1;
  }
}

export const smartStreamOrchestrator = new SmartStreamOrchestrator();
