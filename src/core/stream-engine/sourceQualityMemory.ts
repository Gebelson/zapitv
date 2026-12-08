/**
 * ZapiTV Smart Stream Engine — Evidence-Based Source Quality Memory
 *
 * Modelo estatístico determinístico e auditável que aprende com resultados reais
 * de reprodução agregados por:
 *   `(providerId, deviceProfileKey, mediaFormat, protocol, compatProfile)`
 *
 * Privacidade & Segurança:
 * - Nunca persiste URLs assinadas completas, tokens, cookies, credenciais ou dados pessoais.
 * - Expiração temporal (TTL 14 dias) + decaimento exponencial (meia-vida 7 dias).
 * - Limite rígido de entradas (300) para preservar memória e localStorage em Fire TV.
 * - Recuperação progressiva de reputação após falhas temporárias.
 */

import type {
  FailureCategory,
  SourceQualityMemoryRecord,
  StreamProtocol
} from './types';

const STORAGE_KEY = 'zapitv_smart_source_memory_v1';
const MAX_RECORDS = 300;
const RECORD_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 dias
const HALF_LIFE_MS = 7 * 24 * 60 * 60 * 1000;   // 7 dias
const RECENT_FAILURE_WINDOW_MS = 24 * 60 * 60 * 1000; // 24 horas

export interface SourceMemoryDimensionKey {
  providerId: string;
  deviceProfileKey: string;
  mediaFormat: 'movie' | 'series' | 'anime';
  protocol: StreamProtocol;
  compatProfile: string;
}

function sanitizeDimensionToken(v: string): string {
  return String(v || 'unknown')
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, 'redacted')
    .replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi, 'redacted')
    .replace(/(?:token|sig|signature|auth|apikey|api_key|cookie|session|jwt|secret|password|bearer)=?[^|&;\s]*/gi, 'redacted')
    .replace(/[^a-z0-9:_-]/g, '_')
    .slice(0, 64);
}

export function buildMemoryKey(dim: SourceMemoryDimensionKey): string {
  return [
    sanitizeDimensionToken(dim.providerId),
    sanitizeDimensionToken(dim.deviceProfileKey),
    sanitizeDimensionToken(dim.mediaFormat),
    sanitizeDimensionToken(dim.protocol),
    sanitizeDimensionToken(dim.compatProfile)
  ].join('|');
}

export class SourceQualityMemory {
  private readonly records = new Map<string, SourceQualityMemoryRecord>();
  private loaded = false;

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (typeof window === 'undefined' || !window.localStorage) return;
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return;
      const now = Date.now();
      for (const rec of parsed) {
        if (!rec || typeof rec.key !== 'string' || typeof rec.providerId !== 'string') continue;
        if (now - Number(rec.lastVerifiedAt || 0) > RECORD_TTL_MS) continue;
        // Garante que nenhum campo persistido contenha URL assinada, token, cookie ou PII
        const combinedFields = `${rec.key} ${rec.providerId} ${rec.deviceProfileKey || ''} ${rec.compatProfile || ''}`;
        if (/https?:\/\/|token=|sig=|cookie=|bearer\s|@/i.test(combinedFields)) continue;
        this.records.set(rec.key, rec);
      }
    } catch {
      // Ignora storage corrompido sem interromper a reprodução
    }
  }

  private persist(): void {
    if (typeof window === 'undefined' || !window.localStorage) return;
    try {
      const now = Date.now();
      const pruned = Array.from(this.records.values())
        .filter(r => now - r.lastVerifiedAt <= RECORD_TTL_MS)
        .sort((a, b) => b.lastVerifiedAt - a.lastVerifiedAt)
        .slice(0, MAX_RECORDS);

      this.records.clear();
      for (const r of pruned) this.records.set(r.key, r);
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(pruned));
    } catch {
      // Silencioso em modo privado ou quota cheia
    }
  }

  private getOrCreate(dim: SourceMemoryDimensionKey, now: number): SourceQualityMemoryRecord {
    this.ensureLoaded();
    const key = buildMemoryKey(dim);
    const existing = this.records.get(key);
    if (existing && now - existing.lastVerifiedAt <= RECORD_TTL_MS) {
      return existing;
    }
    const fresh: SourceQualityMemoryRecord = {
      key,
      providerId: sanitizeDimensionToken(dim.providerId),
      deviceProfileKey: sanitizeDimensionToken(dim.deviceProfileKey),
      mediaFormat: dim.mediaFormat,
      protocol: dim.protocol,
      compatProfile: sanitizeDimensionToken(dim.compatProfile),
      attempts: 0,
      confirmedPlaybacks: 0,
      stablePlaybacks: 0,
      startupFailures: 0,
      midPlaybackFailures: 0,
      avgTtffMs: 0,
      totalBufferingMs: 0,
      totalWatchMs: 0,
      bufferingRate: 0,
      observedCompatible: true,
      failureCategories: {},
      consecutiveFailures: 0,
      lastVerifiedAt: now
    };
    this.records.set(key, fresh);
    return fresh;
  }

  public recordAttempt(dim: SourceMemoryDimensionKey, now = Date.now()): void {
    const rec = this.getOrCreate(dim, now);
    rec.attempts += 1;
    rec.lastVerifiedAt = now;
    this.persist();
  }

  public recordPlaybackConfirmed(
    dim: SourceMemoryDimensionKey,
    metrics: { ttffMs?: number; isStable?: boolean; bufferingMs?: number; watchDurationMs?: number },
    now = Date.now()
  ): void {
    const rec = this.getOrCreate(dim, now);
    rec.attempts = Math.max(rec.attempts, rec.confirmedPlaybacks + rec.startupFailures + 1);
    rec.confirmedPlaybacks += 1;
    if (metrics.isStable) rec.stablePlaybacks += 1;
    rec.observedCompatible = true;
    rec.consecutiveFailures = 0;
    rec.lastSuccessAt = now;
    rec.lastVerifiedAt = now;

    if (typeof metrics.ttffMs === 'number' && metrics.ttffMs > 0 && metrics.ttffMs < 60_000) {
      rec.avgTtffMs = rec.avgTtffMs > 0
        ? Math.round(rec.avgTtffMs * 0.7 + metrics.ttffMs * 0.3)
        : Math.round(metrics.ttffMs);
    }

    if (typeof metrics.watchDurationMs === 'number' && metrics.watchDurationMs > 0) {
      rec.totalWatchMs += metrics.watchDurationMs;
      rec.totalBufferingMs += Math.max(0, metrics.bufferingMs || 0);
      rec.bufferingRate = rec.totalWatchMs > 0
        ? Number(Math.min(1, rec.totalBufferingMs / rec.totalWatchMs).toFixed(4))
        : 0;
    }

    this.persist();
  }

  public recordPlaybackStable(
    dim: SourceMemoryDimensionKey,
    metrics: { bufferingMs?: number; watchDurationMs?: number },
    now = Date.now()
  ): void {
    const rec = this.getOrCreate(dim, now);
    // Incrementa apenas stablePlaybacks (sem duplicar confirmedPlaybacks!)
    if (rec.confirmedPlaybacks === 0) {
      rec.confirmedPlaybacks = 1;
      rec.attempts = Math.max(rec.attempts, 1);
    }
    rec.stablePlaybacks = Math.min(rec.confirmedPlaybacks, rec.stablePlaybacks + 1);
    rec.observedCompatible = true;
    rec.consecutiveFailures = 0;
    rec.lastSuccessAt = now;
    rec.lastVerifiedAt = now;

    if (typeof metrics.watchDurationMs === 'number' && metrics.watchDurationMs > 0) {
      rec.totalWatchMs += metrics.watchDurationMs;
      rec.totalBufferingMs += Math.max(0, metrics.bufferingMs || 0);
      rec.bufferingRate = rec.totalWatchMs > 0
        ? Number(Math.min(1, rec.totalBufferingMs / rec.totalWatchMs).toFixed(4))
        : 0;
    }

    this.persist();
  }

  public recordFailure(
    dim: SourceMemoryDimensionKey,
    input: {
      phase: 'startup' | 'mid_playback';
      category: FailureCategory;
      bufferingMs?: number;
      watchDurationMs?: number;
    },
    now = Date.now()
  ): void {
    // Cancelamento voluntário ou token assinado expirado (HTTP_AUTH) não degradam reputação do provedor!
    if (input.category === 'USER_CANCELLED' || input.category === 'HTTP_AUTH') return;
    const rec = this.getOrCreate(dim, now);
    rec.attempts = Math.max(rec.attempts, rec.confirmedPlaybacks + rec.startupFailures + 1);
    if (input.phase === 'startup') rec.startupFailures += 1;
    else rec.midPlaybackFailures += 1;

    if (input.category === 'CODEC_INCOMPATIBLE' || input.category === 'TORRENT_NO_ENGINE') {
      rec.observedCompatible = false;
    }

    rec.failureCategories[input.category] = (rec.failureCategories[input.category] || 0) + 1;
    rec.consecutiveFailures += 1;
    rec.lastFailureAt = now;
    rec.lastVerifiedAt = now;

    if (typeof input.watchDurationMs === 'number' && input.watchDurationMs > 0) {
      rec.totalWatchMs += input.watchDurationMs;
    }
    if (typeof input.bufferingMs === 'number' && input.bufferingMs > 0) {
      rec.totalBufferingMs += input.bufferingMs;
      rec.bufferingRate = rec.totalWatchMs > 0
        ? Number(Math.min(1, rec.totalBufferingMs / rec.totalWatchMs).toFixed(4))
        : rec.bufferingRate;
    }

    this.persist();
  }

  public getRecord(dim: SourceMemoryDimensionKey, now = Date.now()): SourceQualityMemoryRecord | undefined {
    this.ensureLoaded();
    const rec = this.records.get(buildMemoryKey(dim));
    if (!rec) return undefined;
    if (now - rec.lastVerifiedAt > RECORD_TTL_MS) {
      this.records.delete(rec.key);
      return undefined;
    }
    return rec;
  }

  /**
   * Calcula pontuação estatística determinística (-12000 a +12000) com:
   * - Taxa de sucesso suavizada (Laplace prior)
   * - Decaimento temporal exponencial (meia-vida 7 dias — fonte antiga não domina hoje)
   * - Bônus por TTFF rápido e estabilidade
   * - Penalidade decrescente para falhas temporárias recentes (permite recuperação)
   */
  public computeQualityScore(dim: SourceMemoryDimensionKey, now = Date.now()): {
    score: number;
    sampleSize: number;
    successRate: number;
    freshnessWeight: number;
    reason: string;
  } {
    const rec = this.getRecord(dim, now);
    if (!rec || rec.attempts === 0) {
      return {
        score: 0,
        sampleSize: 0,
        successRate: 0.5,
        freshnessWeight: 0,
        reason: 'Sem histórico observado para este perfil de dispositivo'
      };
    }

    const ageMs = Math.max(0, now - rec.lastVerifiedAt);
    const freshnessWeight = Math.exp((-ageMs * Math.LN2) / HALF_LIFE_MS);

    // Taxa de sucesso suavizada (Laplace) para evitar decisões extremas com 1 amostra
    const effectiveFailures = rec.startupFailures + rec.midPlaybackFailures * 0.7;
    const totalObservations = rec.confirmedPlaybacks + effectiveFailures;
    const successRate = (rec.confirmedPlaybacks + 1) / (totalObservations + 2);

    // Base centrada em 0.5: [-6000 .. +6000] escalado por frescor e volume de evidência
    const volumeConfidence = Math.min(1, Math.log2(totalObservations + 1) / 3);
    let score = (successRate - 0.5) * 12_000 * freshnessWeight * volumeConfidence;

    // Bônus por TTFF rápido confirmado
    if (rec.confirmedPlaybacks > 0 && rec.avgTtffMs > 0) {
      if (rec.avgTtffMs <= 1200) score += 2500 * freshnessWeight;
      else if (rec.avgTtffMs <= 2500) score += 1200 * freshnessWeight;
      else if (rec.avgTtffMs >= 6000) score -= 2000 * freshnessWeight;
    }

    // Bônus por estabilidade sustentada
    if (rec.stablePlaybacks > 0) {
      const stabilityRatio = Math.min(1, rec.stablePlaybacks / Math.max(1, rec.confirmedPlaybacks));
      score += 1800 * stabilityRatio * freshnessWeight;
    }

    // Penalidade por buffering excessivo
    if (rec.bufferingRate > 0.15) {
      score -= Math.min(4000, rec.bufferingRate * 10_000) * freshnessWeight;
    }

    // Penalidade de falhas consecutivas recentes que decai ao longo de 24h (recuperação automática)
    if (rec.consecutiveFailures > 0 && rec.lastFailureAt) {
      const sinceFailMs = Math.max(0, now - rec.lastFailureAt);
      if (sinceFailMs < RECENT_FAILURE_WINDOW_MS) {
        const recoveryFactor = 1 - sinceFailMs / RECENT_FAILURE_WINDOW_MS;
        score -= Math.min(5500, rec.consecutiveFailures * 1800) * recoveryFactor;
      }
    }

    // Penalidade adicional se incompatibilidade foi observada neste exato dispositivo
    if (!rec.observedCompatible) {
      score -= 4000 * freshnessWeight;
    }

    const clamped = Math.round(Math.max(-12_000, Math.min(12_000, score)));
    return {
      score: clamped,
      sampleSize: rec.attempts,
      successRate: Number(successRate.toFixed(3)),
      freshnessWeight: Number(freshnessWeight.toFixed(3)),
      reason: `Histórico real (${rec.confirmedPlaybacks}/${rec.attempts} conf., TTFF ${rec.avgTtffMs || '-'}ms, buf ${(rec.bufferingRate * 100).toFixed(1)}%)`
    };
  }

  public getProviderAggregateForDevice(
    providerId: string,
    deviceProfileKey?: string,
    now = Date.now()
  ): {
    attempts: number;
    confirmedPlaybacks: number;
    avgTtffMs: number;
    bufferingRate: number;
    score: number;
  } {
    this.ensureLoaded();
    let attempts = 0;
    let confirmed = 0;
    let ttffWeighted = 0;
    let ttffSamples = 0;
    let totalBuf = 0;
    let totalWatch = 0;
    let scoreSum = 0;
    let scoreCount = 0;

    for (const rec of this.records.values()) {
      if (rec.providerId !== providerId) continue;
      if (deviceProfileKey && rec.deviceProfileKey !== deviceProfileKey) continue;
      if (now - rec.lastVerifiedAt > RECORD_TTL_MS) continue;
      attempts += rec.attempts;
      confirmed += rec.confirmedPlaybacks;
      if (rec.avgTtffMs > 0 && rec.confirmedPlaybacks > 0) {
        ttffWeighted += rec.avgTtffMs * rec.confirmedPlaybacks;
        ttffSamples += rec.confirmedPlaybacks;
      }
      totalBuf += rec.totalBufferingMs;
      totalWatch += rec.totalWatchMs;
      scoreSum += this.computeQualityScore(rec, now).score;
      scoreCount += 1;
    }

    return {
      attempts,
      confirmedPlaybacks: confirmed,
      avgTtffMs: ttffSamples > 0 ? Math.round(ttffWeighted / ttffSamples) : 0,
      bufferingRate: totalWatch > 0 ? Number(Math.min(1, totalBuf / totalWatch).toFixed(4)) : 0,
      score: scoreCount > 0 ? Math.round(scoreSum / scoreCount) : 0
    };
  }

  public getAllRecords(): SourceQualityMemoryRecord[] {
    this.ensureLoaded();
    const now = Date.now();
    return Array.from(this.records.values()).filter(r => now - r.lastVerifiedAt <= RECORD_TTL_MS);
  }

  public clearAllForTest(): void {
    this.records.clear();
    this.loaded = true;
    if (typeof window !== 'undefined' && window.localStorage) {
      try { window.localStorage.removeItem(STORAGE_KEY); } catch {}
    }
  }
}

export const sourceQualityMemory = new SourceQualityMemory();
