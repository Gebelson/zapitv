/**
 * ZapiTV Smart Stream Engine — Intelligent Concurrent Provider Scheduler
 *
 * Responsabilidades:
 * - Consulta paralela com limite configurável de concorrência (adaptado para Fire TV vs Desktop)
 * - Timeout individual + prazo global de descoberta (global deadline)
 * - Cancelamento limpo de requisições obsoletas via AbortController (USER_CANCELLED ≠ falha técnica)
 * - Entrega progressiva de candidatos com suporte a início antecipado (early-start)
 * - Retry apenas quando justificável, com backoff exponencial + jitter
 * - Respeito rigoroso a HTTP 429 e cabeçalho `Retry-After` (segundos ou HTTP-date)
 * - Circuit breakers por provedor com 3 estados (`CLOSED` -> `OPEN` -> `HALF_OPEN`) e recuperação automática
 */

import type { FailureCategory } from './types';
import { classifyFailureCategory } from './sourceStateMachine';
import { sourceQualityMemory } from './sourceQualityMemory';

export interface ProviderScheduleTask<TResult = any> {
  providerId: string;
  providerName: string;
  priority: number;
  isPtBr?: boolean;
  timeoutMs: number;
  maxRetries?: number;
  execute: (signal: AbortSignal, attempt: number) => Promise<{
    items: TResult[];
    httpStatus?: number;
    retryAfterHeader?: string | null;
    errorMessage?: string;
    errorCategory?: FailureCategory;
  }>;
}

export interface ProviderExecutionOutcome<TResult = any> {
  providerId: string;
  providerName: string;
  status: 'succeeded' | 'empty' | 'failed' | 'skipped_circuit_open' | 'skipped_rate_limited' | 'cancelled';
  items: TResult[];
  durationMs: number;
  attempts: number;
  httpStatus?: number;
  retryAfterMs?: number;
  failureCategory?: FailureCategory;
  errorMessage?: string;
}

export interface CircuitBreakerSnapshot {
  providerId: string;
  state: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  failureCount: number;
  consecutiveTrips: number;
  openUntil?: number;
  rateLimitedUntil?: number;
  lastErrorCategory?: FailureCategory;
  lastErrorMessage?: string;
  lastUpdatedAt: number;
}

interface InternalCircuitEntry {
  state: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  failureCount: number;
  consecutiveTrips: number;
  openUntil: number;
  rateLimitedUntil: number;
  halfOpenProbeInFlight: boolean;
  lastErrorCategory?: FailureCategory;
  lastErrorMessage?: string;
  lastUpdatedAt: number;
}

export interface ScheduleRunOptions<TResult> {
  concurrency?: number;
  globalDeadlineMs?: number;
  earlyStartTailMs?: number;
  signal?: AbortSignal;
  deviceProfileKey?: string;
  shouldEarlyStart?: (accumulated: TResult[], latestOutcome: ProviderExecutionOutcome<TResult>) => boolean;
  onProviderComplete?: (outcome: ProviderExecutionOutcome<TResult>) => void;
}

export interface ScheduleRunResult<TResult> {
  items: TResult[];
  outcomes: ProviderExecutionOutcome<TResult>[];
  earlyStarted: boolean;
  timedOutGlobally: boolean;
  cancelled: boolean;
  totalDurationMs: number;
}

const FAILURE_THRESHOLD = 3;
const BASE_COOLDOWN_MS = 30_000;
const MAX_COOLDOWN_MS = 5 * 60_000;
const DEFAULT_429_COOLDOWN_MS = 45_000;
const MAX_RETRY_AFTER_MS = 5 * 60_000;

/**
 * Faz parsing seguro do cabeçalho HTTP `Retry-After` (segundos inteiros ou HTTP-date).
 */
export function parseRetryAfterMs(headerValue?: string | number | null, now = Date.now()): number | undefined {
  if (headerValue === undefined || headerValue === null) return undefined;
  const raw = String(headerValue).trim();
  if (!raw) return undefined;

  if (/^\d+$/.test(raw)) {
    const sec = parseInt(raw, 10);
    if (sec >= 0) {
      return Math.min(MAX_RETRY_AFTER_MS, Math.max(1000, sec * 1000));
    }
  }

  const parsedDate = Date.parse(raw);
  if (!Number.isNaN(parsedDate)) {
    const delta = parsedDate - now;
    if (delta > 0) {
      return Math.min(MAX_RETRY_AFTER_MS, Math.max(1000, delta));
    }
  }

  return undefined;
}

/**
 * Calcula backoff exponencial com jitter determinístico/controlado.
 */
export function computeBackoffWithJitterMs(attempt: number, baseMs = 250, maxMs = 2500): number {
  const exp = Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, attempt - 1)));
  const jitter = Math.floor(Math.random() * Math.max(50, Math.round(exp * 0.35)));
  return Math.min(maxMs, exp + jitter);
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class ProviderScheduler {
  private readonly circuits = new Map<string, InternalCircuitEntry>();

  private getOrCreateCircuit(providerId: string): InternalCircuitEntry {
    let entry = this.circuits.get(providerId);
    if (!entry) {
      entry = {
        state: 'CLOSED',
        failureCount: 0,
        consecutiveTrips: 0,
        openUntil: 0,
        rateLimitedUntil: 0,
        halfOpenProbeInFlight: false,
        lastUpdatedAt: Date.now()
      };
      this.circuits.set(providerId, entry);
    }
    return entry;
  }

  /**
   * Avalia se um provedor pode ser consultado agora, aplicando recuperação automática `OPEN -> HALF_OPEN`.
   */
  public checkGate(providerId: string, now = Date.now()): {
    allowed: boolean;
    reason?: 'circuit_open' | 'rate_limited';
    state: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
    retryAfterMs?: number;
  } {
    const entry = this.getOrCreateCircuit(providerId);

    if (entry.rateLimitedUntil > now) {
      return {
        allowed: false,
        reason: 'rate_limited',
        state: entry.state,
        retryAfterMs: entry.rateLimitedUntil - now
      };
    }

    if (entry.state === 'OPEN') {
      if (now >= entry.openUntil) {
        entry.state = 'HALF_OPEN';
        entry.halfOpenProbeInFlight = false;
        entry.lastUpdatedAt = now;
      } else {
        return {
          allowed: false,
          reason: 'circuit_open',
          state: 'OPEN',
          retryAfterMs: entry.openUntil - now
        };
      }
    }

    if (entry.state === 'HALF_OPEN') {
      if (entry.halfOpenProbeInFlight) {
        return {
          allowed: false,
          reason: 'circuit_open',
          state: 'HALF_OPEN',
          retryAfterMs: 3000
        };
      }
      entry.halfOpenProbeInFlight = true;
      return { allowed: true, state: 'HALF_OPEN' };
    }

    return { allowed: true, state: 'CLOSED' };
  }

  public releaseHalfOpenProbe(providerId: string): void {
    const entry = this.circuits.get(providerId);
    if (entry && entry.state === 'HALF_OPEN') {
      entry.halfOpenProbeInFlight = false;
      entry.lastUpdatedAt = Date.now();
    }
  }

  public recordSuccess(providerId: string, now = Date.now()): void {
    const entry = this.getOrCreateCircuit(providerId);
    entry.state = 'CLOSED';
    entry.failureCount = 0;
    entry.consecutiveTrips = 0;
    entry.openUntil = 0;
    entry.rateLimitedUntil = 0;
    entry.halfOpenProbeInFlight = false;
    entry.lastErrorCategory = undefined;
    entry.lastErrorMessage = undefined;
    entry.lastUpdatedAt = now;
  }

  public recordRateLimit(providerId: string, retryAfterMs?: number, message?: string, now = Date.now()): void {
    const entry = this.getOrCreateCircuit(providerId);
    const waitMs = Math.min(MAX_RETRY_AFTER_MS, Math.max(2000, retryAfterMs ?? DEFAULT_429_COOLDOWN_MS));
    entry.rateLimitedUntil = now + waitMs;
    entry.halfOpenProbeInFlight = false;
    entry.lastErrorCategory = 'HTTP_RATE_LIMITED';
    entry.lastErrorMessage = message || `HTTP 429 (cooldown ${Math.round(waitMs / 1000)}s)`;
    entry.lastUpdatedAt = now;
    // Conta também para circuit breaker se persistir em 429 recorrente
    entry.failureCount += 1;
    if (entry.failureCount >= FAILURE_THRESHOLD) {
      entry.consecutiveTrips += 1;
      entry.state = 'OPEN';
      entry.openUntil = Math.max(entry.rateLimitedUntil, now + Math.min(MAX_COOLDOWN_MS, BASE_COOLDOWN_MS * Math.pow(2, entry.consecutiveTrips - 1)));
    }
  }

  public recordFailure(
    providerId: string,
    category: FailureCategory,
    message?: string,
    now = Date.now()
  ): void {
    if (category === 'USER_CANCELLED') return;
    const entry = this.getOrCreateCircuit(providerId);
    entry.halfOpenProbeInFlight = false;
    entry.lastErrorCategory = category;
    entry.lastErrorMessage = message;
    entry.lastUpdatedAt = now;

    const tripsBreaker =
      category === 'TIMEOUT' ||
      category === 'TRANSIENT_NETWORK' ||
      category === 'DNS_FAILURE' ||
      category === 'HTTP_SERVER_ERROR' ||
      category === 'HTTP_RATE_LIMITED';

    if (!tripsBreaker) return;

    if (entry.state === 'HALF_OPEN') {
      entry.consecutiveTrips += 1;
      entry.state = 'OPEN';
      entry.openUntil = now + Math.min(MAX_COOLDOWN_MS, BASE_COOLDOWN_MS * Math.pow(2, entry.consecutiveTrips - 1));
      return;
    }

    entry.failureCount += 1;
    if (entry.failureCount >= FAILURE_THRESHOLD) {
      entry.consecutiveTrips += 1;
      entry.state = 'OPEN';
      entry.openUntil = now + Math.min(MAX_COOLDOWN_MS, BASE_COOLDOWN_MS * Math.pow(2, entry.consecutiveTrips - 1));
    }
  }

  /**
   * Ordena provedores combinando relevância PT-BR, histórico real de sucesso no dispositivo e prioridade base.
   */
  public rankProviderOrder<T>(tasks: ProviderScheduleTask<T>[], deviceProfileKey?: string): ProviderScheduleTask<T>[] {
    return [...tasks].sort((a, b) => {
      const memA = sourceQualityMemory.getProviderAggregateForDevice(a.providerId, deviceProfileKey);
      const memB = sourceQualityMemory.getProviderAggregateForDevice(b.providerId, deviceProfileKey);

      const gateA = this.getCircuitSnapshot(a.providerId);
      const gateB = this.getCircuitSnapshot(b.providerId);
      const openPenaltyA = gateA.state === 'OPEN' ? -50_000 : (gateA.rateLimitedUntil && gateA.rateLimitedUntil > Date.now() ? -40_000 : 0);
      const openPenaltyB = gateB.state === 'OPEN' ? -50_000 : (gateB.rateLimitedUntil && gateB.rateLimitedUntil > Date.now() ? -40_000 : 0);

      const scoreA = openPenaltyA + (a.isPtBr ? 3000 : 0) + memA.score - a.priority * 200;
      const scoreB = openPenaltyB + (b.isPtBr ? 3000 : 0) + memB.score - b.priority * 200;
      return scoreB - scoreA;
    });
  }

  /**
   * Executa consultas concorrentes com limite, timeout individual, prazo global,
   * retry com backoff+jitter, cancelamento e entrega progressiva com early-start.
   */
  public async run<TResult>(
    tasks: ProviderScheduleTask<TResult>[],
    options: ScheduleRunOptions<TResult> = {}
  ): Promise<ScheduleRunResult<TResult>> {
    const startTime = Date.now();
    const concurrency = Math.max(1, Math.min(12, options.concurrency ?? 5));
    const globalDeadlineMs = Math.max(1500, options.globalDeadlineMs ?? 9000);
    const earlyStartTailMs = Math.max(150, Math.min(2500, options.earlyStartTailMs ?? 900));

    const orderedTasks = this.rankProviderOrder(tasks, options.deviceProfileKey);
    const allItems: TResult[] = [];
    const outcomes: ProviderExecutionOutcome<TResult>[] = [];

    const runAbort = new AbortController();
    let timedOutGlobally = false;
    let earlyStarted = false;
    let stopSpawning = false;
    let earlyTailTimer: ReturnType<typeof setTimeout> | null = null;

    const onExternalAbort = () => {
      stopSpawning = true;
      runAbort.abort(new Error('USER_CANCELLED'));
    };
    if (options.signal) {
      if (options.signal.aborted) {
        return {
          items: [],
          outcomes: [],
          earlyStarted: false,
          timedOutGlobally: false,
          cancelled: true,
          totalDurationMs: 0
        };
      }
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const globalTimer = setTimeout(() => {
      timedOutGlobally = true;
      stopSpawning = true;
      runAbort.abort(new Error('GLOBAL_DISCOVERY_DEADLINE'));
    }, globalDeadlineMs);

    let nextIndex = 0;

    const executeSingleTask = async (task: ProviderScheduleTask<TResult>): Promise<void> => {
      const taskStart = Date.now();
      const gate = this.checkGate(task.providerId);

      if (!gate.allowed) {
        const skippedOutcome: ProviderExecutionOutcome<TResult> = {
          providerId: task.providerId,
          providerName: task.providerName,
          status: gate.reason === 'rate_limited' ? 'skipped_rate_limited' : 'skipped_circuit_open',
          items: [],
          durationMs: 0,
          attempts: 0,
          retryAfterMs: gate.retryAfterMs,
          failureCategory: gate.reason === 'rate_limited' ? 'HTTP_RATE_LIMITED' : 'ORIGIN_UNAVAILABLE',
          errorMessage: gate.reason === 'rate_limited' ? 'Provedor em cooldown HTTP 429' : 'Circuit breaker aberto'
        };
        outcomes.push(skippedOutcome);
        options.onProviderComplete?.(skippedOutcome);
        return;
      }

      const maxRetries = Math.max(0, Math.min(2, task.maxRetries ?? 1));
      let attempts = 0;
      let finalOutcome: ProviderExecutionOutcome<TResult> | null = null;

      while (attempts <= maxRetries) {
        if (options.signal?.aborted || runAbort.signal.aborted) {
          this.releaseHalfOpenProbe(task.providerId);
          finalOutcome = {
            providerId: task.providerId,
            providerName: task.providerName,
            status: 'cancelled',
            items: [],
            durationMs: Date.now() - taskStart,
            attempts,
            failureCategory: options.signal?.aborted ? 'USER_CANCELLED' : 'TIMEOUT',
            errorMessage: options.signal?.aborted ? 'Cancelado pelo usuário' : 'Encerrado por prazo global ou early-start'
          };
          break;
        }

        attempts += 1;
        const remainingGlobal = Math.max(300, globalDeadlineMs - (Date.now() - startTime));
        const effectiveTimeout = Math.min(task.timeoutMs, remainingGlobal);

        const attemptAbort = new AbortController();
        const linkAbort = () => attemptAbort.abort(runAbort.signal.reason || new Error('ABORTED'));
        runAbort.signal.addEventListener('abort', linkAbort, { once: true });
        let timedOutLocally = false;
        const attemptTimer = setTimeout(() => {
          timedOutLocally = true;
          attemptAbort.abort(new Error('PROVIDER_TIMEOUT'));
        }, effectiveTimeout);

        try {
          const res = await task.execute(attemptAbort.signal, attempts);
          clearTimeout(attemptTimer);
          runAbort.signal.removeEventListener('abort', linkAbort);

          const status = res.httpStatus;
          if (status === 429 || res.errorCategory === 'HTTP_RATE_LIMITED') {
            const retryAfterMs = parseRetryAfterMs(res.retryAfterHeader);
            this.recordRateLimit(task.providerId, retryAfterMs, res.errorMessage);
            finalOutcome = {
              providerId: task.providerId,
              providerName: task.providerName,
              status: 'failed',
              items: [],
              durationMs: Date.now() - taskStart,
              attempts,
              httpStatus: 429,
              retryAfterMs: retryAfterMs ?? DEFAULT_429_COOLDOWN_MS,
              failureCategory: 'HTTP_RATE_LIMITED',
              errorMessage: res.errorMessage || 'HTTP 429 Too Many Requests'
            };
            break;
          }

          if (res.errorCategory || (status && status >= 400)) {
            const classified = classifyFailureCategory({
              httpStatus: status,
              message: res.errorMessage,
              retryCount: attempts - 1
            });
            const category = res.errorCategory || classified.category;

            if (classified.retryable && attempts <= maxRetries && !stopSpawning) {
              const delayMs = computeBackoffWithJitterMs(attempts);
              const waited = await sleepWithAbort(delayMs, runAbort.signal);
              if (waited) continue;
            }

            this.recordFailure(task.providerId, category, res.errorMessage);
            finalOutcome = {
              providerId: task.providerId,
              providerName: task.providerName,
              status: 'failed',
              items: [],
              durationMs: Date.now() - taskStart,
              attempts,
              httpStatus: status,
              failureCategory: category,
              errorMessage: res.errorMessage || classified.userMessage
            };
            break;
          }

          // Sucesso real (com ou sem resultados)
          this.recordSuccess(task.providerId);
          const items = Array.isArray(res.items) ? res.items : [];
          finalOutcome = {
            providerId: task.providerId,
            providerName: task.providerName,
            status: items.length > 0 ? 'succeeded' : 'empty',
            items,
            durationMs: Date.now() - taskStart,
            attempts,
            httpStatus: status ?? 200
          };
          break;
        } catch (err: any) {
          clearTimeout(attemptTimer);
          runAbort.signal.removeEventListener('abort', linkAbort);

          const isUserAbort = Boolean(options.signal?.aborted);
          const isEarlyStop = Boolean(!isUserAbort && runAbort.signal.aborted && !timedOutLocally);

          if (isUserAbort || isEarlyStop) {
            this.releaseHalfOpenProbe(task.providerId);
            finalOutcome = {
              providerId: task.providerId,
              providerName: task.providerName,
              status: 'cancelled',
              items: [],
              durationMs: Date.now() - taskStart,
              attempts,
              failureCategory: isUserAbort ? 'USER_CANCELLED' : 'TIMEOUT',
              errorMessage: isUserAbort ? 'Cancelado voluntariamente' : 'Cancelado após início antecipado ou prazo global'
            };
            break;
          }

          const classified = classifyFailureCategory({
            message: timedOutLocally ? `Timeout após ${effectiveTimeout}ms` : err?.message,
            errorName: timedOutLocally ? 'TimeoutError' : err?.name,
            httpStatus: typeof err?.status === 'number' ? err.status : undefined,
            retryCount: attempts - 1
          });

          if (classified.category === 'HTTP_RATE_LIMITED') {
            const retryAfterMs = parseRetryAfterMs(err?.retryAfter);
            this.recordRateLimit(task.providerId, retryAfterMs, err?.message);
            finalOutcome = {
              providerId: task.providerId,
              providerName: task.providerName,
              status: 'failed',
              items: [],
              durationMs: Date.now() - taskStart,
              attempts,
              httpStatus: 429,
              retryAfterMs: retryAfterMs ?? DEFAULT_429_COOLDOWN_MS,
              failureCategory: 'HTTP_RATE_LIMITED',
              errorMessage: err?.message || 'HTTP 429'
            };
            break;
          }

          if (classified.retryable && attempts <= maxRetries && !stopSpawning) {
            const delayMs = computeBackoffWithJitterMs(attempts);
            const waited = await sleepWithAbort(delayMs, runAbort.signal);
            if (waited) continue;
          }

          this.recordFailure(task.providerId, classified.category, err?.message);
          finalOutcome = {
            providerId: task.providerId,
            providerName: task.providerName,
            status: 'failed',
            items: [],
            durationMs: Date.now() - taskStart,
            attempts,
            httpStatus: typeof err?.status === 'number' ? err.status : undefined,
            failureCategory: classified.category,
            errorMessage: timedOutLocally ? `Timeout após ${effectiveTimeout}ms` : (err?.message || classified.userMessage)
          };
          break;
        }
      }

      if (finalOutcome) {
        if (finalOutcome.items.length > 0) {
          allItems.push(...finalOutcome.items);
        }
        outcomes.push(finalOutcome);
        options.onProviderComplete?.(finalOutcome);

        if (!earlyStarted && options.shouldEarlyStart && options.shouldEarlyStart(allItems, finalOutcome)) {
          earlyStarted = true;
          stopSpawning = true;
          // Permite janela curta controlada para provedores já em voo completarem sem travar indefinidamente
          if (!earlyTailTimer) {
            earlyTailTimer = setTimeout(() => {
              if (!runAbort.signal.aborted) {
                runAbort.abort(new Error('EARLY_START_WINDOW_COMPLETE'));
              }
            }, earlyStartTailMs);
          }
        }
      }
    };

    const worker = async () => {
      while (!stopSpawning && nextIndex < orderedTasks.length && !runAbort.signal.aborted) {
        const idx = nextIndex++;
        await executeSingleTask(orderedTasks[idx]);
      }
    };

    const workerCount = Math.min(concurrency, orderedTasks.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    clearTimeout(globalTimer);
    if (earlyTailTimer) clearTimeout(earlyTailTimer);
    if (options.signal) {
      options.signal.removeEventListener('abort', onExternalAbort);
    }

    return {
      items: allItems,
      outcomes,
      earlyStarted,
      timedOutGlobally,
      cancelled: Boolean(options.signal?.aborted),
      totalDurationMs: Date.now() - startTime
    };
  }

  public getCircuitSnapshot(providerId: string): CircuitBreakerSnapshot {
    const entry = this.getOrCreateCircuit(providerId);
    const now = Date.now();
    const effectiveState = entry.state === 'OPEN' && now >= entry.openUntil ? 'HALF_OPEN' : entry.state;
    return {
      providerId,
      state: effectiveState,
      failureCount: entry.failureCount,
      consecutiveTrips: entry.consecutiveTrips,
      openUntil: entry.openUntil > now ? entry.openUntil : undefined,
      rateLimitedUntil: entry.rateLimitedUntil > now ? entry.rateLimitedUntil : undefined,
      lastErrorCategory: entry.lastErrorCategory,
      lastErrorMessage: entry.lastErrorMessage,
      lastUpdatedAt: entry.lastUpdatedAt
    };
  }

  public getActiveCircuitBreakers(): Array<{
    providerId: string;
    state: 'OPEN' | 'HALF_OPEN';
    openUntil?: number;
    failureCount: number;
  }> {
    const now = Date.now();
    const list: Array<{ providerId: string; state: 'OPEN' | 'HALF_OPEN'; openUntil?: number; failureCount: number }> = [];
    for (const [providerId, entry] of this.circuits.entries()) {
      const eff = entry.state === 'OPEN' && now >= entry.openUntil ? 'HALF_OPEN' : entry.state;
      if (eff === 'OPEN' || eff === 'HALF_OPEN') {
        list.push({
          providerId,
          state: eff,
          openUntil: entry.openUntil > now ? entry.openUntil : undefined,
          failureCount: entry.failureCount
        });
      }
    }
    return list;
  }

  public resetProviderCircuit(providerId: string): void {
    this.circuits.delete(providerId);
  }

  public resetAllForTest(): void {
    this.circuits.clear();
  }
}

export const providerScheduler = new ProviderScheduler();
