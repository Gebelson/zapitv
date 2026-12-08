/**
 * ZapiTV Smart Stream Engine — Structured Multi-Namespace Cache
 *
 * Separa estritamente:
 * 1. metadata (TTL 15m, SWR 5m)
 * 2. candidates (TTL 10m, SWR 3m)
 * 3. validation (TTL 10m válido / 3m temporário / 6h incompatível-rejeitado)
 * 4. providerPerf (TTL 30m)
 * 5. compatibility (TTL 60m)
 * 6. negative (TTL 20s somente para indisponibilidade conclusiva — nunca para INCONCLUSIVE/timeout)
 *
 * Chaves são isoladas por `(canonicalSeriesId, season, episode, deviceProfileKey)` e sanitizadas
 * para jamais persistir tokens, cookies, assinaturas ou URLs assinadas completas.
 */

import { LruCache } from '../cache/LruCache';

export type CacheNamespace =
  | 'metadata'
  | 'candidates'
  | 'validation'
  | 'providerPerf'
  | 'compatibility'
  | 'negative';

interface CacheEnvelope<T> {
  value: T;
  storedAt: number;
  staleAt: number;
  expiresAt: number;
  workKey?: string;
  providerId?: string;
}

export interface CacheLookupResult<T> {
  hit: boolean;
  stale: boolean;
  value?: T;
}

const SENSITIVE_QUERY_KEYS = /(?:^|[?&])(?:token|sig|signature|auth|key|apikey|api_key|cookie|session|jwt|expires|exp|hmac|secret|pass|password|email|mail|user|uid)=[^&]*/gi;
const INLINE_EMAIL_REGEX = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
const INLINE_BEARER_REGEX = /\bBearer\s+\S+/gi;

function compactSegmentHash(segment: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < segment.length; i++) {
    h ^= segment.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/**
 * Gera chave segura e não sensível a partir de qualquer URL ou identificador,
 * removendo tokens, parâmetros assinados, credenciais e dados pessoais
 * SEM colapsar IDs hexadecimais de mídias diferentes na mesma chave!
 */
export function sanitizeCacheKey(raw: string): string {
  const input = String(raw || '').trim();
  if (!input) return 'empty';
  if (/^https?:\/\//i.test(input)) {
    try {
      const u = new URL(input);
      // Nunca inclui username/password nem query string potencialmente assinada
      const cleanPath = u.pathname
        .replace(INLINE_EMAIL_REGEX, '<redacted>')
        .replace(/\/([a-f0-9]{24,})(?=\/|$)/gi, (_m, hex) => `/<id:${compactSegmentHash(hex)}>`)
        .slice(0, 140);
      return `${u.hostname.toLowerCase()}${cleanPath}`;
    } catch {
      return input
        .replace(SENSITIVE_QUERY_KEYS, '')
        .replace(INLINE_EMAIL_REGEX, '<redacted>')
        .replace(INLINE_BEARER_REGEX, '<redacted>')
        .split('?')[0]
        .slice(0, 140);
    }
  }
  return input
    .replace(SENSITIVE_QUERY_KEYS, '')
    .replace(INLINE_EMAIL_REGEX, '<redacted>')
    .replace(INLINE_BEARER_REGEX, '<redacted>')
    .slice(0, 180);
}

/**
 * Constrói chave estritamente isolada por obra canônica + temporada + episódio + perfil de dispositivo.
 */
export function buildScopedStreamCacheKey(params: {
  canonicalSeriesId: string;
  mediaType: 'movie' | 'series' | 'anime';
  season?: number;
  episode?: number;
  deviceProfileKey: string;
}): string {
  const work = sanitizeCacheKey(params.canonicalSeriesId).toLowerCase();
  const s = params.mediaType === 'movie' ? 0 : Math.max(1, Number(params.season || 1));
  const e = params.mediaType === 'movie' ? 0 : Math.max(1, Number(params.episode || 1));
  const dev = sanitizeCacheKey(params.deviceProfileKey || 'default').toLowerCase();
  return `${params.mediaType}::${work}::s${s}::e${e}::${dev}`;
}

export const CACHE_TTLS_MS: Record<CacheNamespace, { ttlMs: number; staleMs: number; maxEntries: number }> = {
  metadata: { ttlMs: 15 * 60_000, staleMs: 5 * 60_000, maxEntries: 200 },
  candidates: { ttlMs: 10 * 60_000, staleMs: 3 * 60_000, maxEntries: 150 },
  validation: { ttlMs: 10 * 60_000, staleMs: 5 * 60_000, maxEntries: 400 },
  providerPerf: { ttlMs: 30 * 60_000, staleMs: 10 * 60_000, maxEntries: 100 },
  compatibility: { ttlMs: 60 * 60_000, staleMs: 30 * 60_000, maxEntries: 400 },
  negative: { ttlMs: 20_000, staleMs: 20_000, maxEntries: 150 }
};

export class SmartStreamCache {
  private readonly stores: Record<CacheNamespace, LruCache<string, CacheEnvelope<any>>>;
  private readonly stats: Record<CacheNamespace, { hits: number; misses: number }>;
  private readonly inFlight = new Map<string, Promise<any>>();

  constructor() {
    this.stores = {
      metadata: new LruCache(CACHE_TTLS_MS.metadata.maxEntries, CACHE_TTLS_MS.metadata.ttlMs),
      candidates: new LruCache(CACHE_TTLS_MS.candidates.maxEntries, CACHE_TTLS_MS.candidates.ttlMs),
      validation: new LruCache(CACHE_TTLS_MS.validation.maxEntries, 6 * 60 * 60_000),
      providerPerf: new LruCache(CACHE_TTLS_MS.providerPerf.maxEntries, CACHE_TTLS_MS.providerPerf.ttlMs),
      compatibility: new LruCache(CACHE_TTLS_MS.compatibility.maxEntries, CACHE_TTLS_MS.compatibility.ttlMs),
      negative: new LruCache(CACHE_TTLS_MS.negative.maxEntries, CACHE_TTLS_MS.negative.ttlMs)
    };
    this.stats = {
      metadata: { hits: 0, misses: 0 },
      candidates: { hits: 0, misses: 0 },
      validation: { hits: 0, misses: 0 },
      providerPerf: { hits: 0, misses: 0 },
      compatibility: { hits: 0, misses: 0 },
      negative: { hits: 0, misses: 0 }
    };
  }

  public get<T>(namespace: CacheNamespace, rawKey: string, now = Date.now()): CacheLookupResult<T> {
    const key = sanitizeCacheKey(rawKey);
    const store = this.stores[namespace];
    const env = store.get(key) as CacheEnvelope<T> | undefined;
    if (!env || now >= env.expiresAt) {
      if (env) store.delete(key);
      this.stats[namespace].misses += 1;
      return { hit: false, stale: false };
    }
    this.stats[namespace].hits += 1;
    return {
      hit: true,
      stale: now >= env.staleAt,
      value: env.value
    };
  }

  public set<T>(
    namespace: CacheNamespace,
    rawKey: string,
    value: T,
    options?: {
      ttlMs?: number;
      staleMs?: number;
      workKey?: string;
      providerId?: string;
      now?: number;
    }
  ): void {
    const key = sanitizeCacheKey(rawKey);
    const now = options?.now ?? Date.now();
    const defaults = CACHE_TTLS_MS[namespace];
    const ttlMs = Math.max(1000, options?.ttlMs ?? defaults.ttlMs);
    const staleMs = Math.min(ttlMs, Math.max(500, options?.staleMs ?? defaults.staleMs));

    this.stores[namespace].set(key, {
      value,
      storedAt: now,
      staleAt: now + staleMs,
      expiresAt: now + ttlMs,
      workKey: options?.workKey ? sanitizeCacheKey(options.workKey).toLowerCase() : undefined,
      providerId: options?.providerId
    });
  }

  /**
   * Registra indisponibilidade negativa SOMENTE quando a avaliação for conclusiva.
   * Nunca bloqueia tentativas futuras após timeout ou erro transitório (inconclusive).
   */
  public setNegativeIfConclusive(
    scopedKey: string,
    reason: string,
    isConclusive: boolean,
    ttlMs = CACHE_TTLS_MS.negative.ttlMs
  ): void {
    if (!isConclusive) return;
    this.set('negative', scopedKey, { reason, recordedAt: Date.now() }, { ttlMs, staleMs: ttlMs });
  }

  /**
   * Deduplica requisições concorrentes em andamento para a mesma chave exata.
   */
  public dedupeInFlight<T>(namespace: CacheNamespace, rawKey: string, factory: () => Promise<T>): Promise<T> {
    const key = `${namespace}::${sanitizeCacheKey(rawKey)}`;
    const existing = this.inFlight.get(key) as Promise<T> | undefined;
    if (existing) return existing;

    const promise = factory().finally(() => {
      this.inFlight.delete(key);
    });
    this.inFlight.set(key, promise);
    return promise;
  }

  /**
   * Invalidação direcionada por obra (jamais limpa indiscriminadamente o catálogo inteiro).
   */
  public invalidateWork(canonicalSeriesId: string): number {
    const target = sanitizeCacheKey(canonicalSeriesId).toLowerCase();
    let removed = 0;
    const namespaces: CacheNamespace[] = ['metadata', 'candidates', 'negative'];
    for (const ns of namespaces) {
      const store = this.stores[ns];
      const toDelete: string[] = [];
      store.forEach((env, key) => {
        if (env.workKey === target || key.includes(target)) {
          toDelete.push(key);
        }
      });
      for (const key of toDelete) {
        store.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  /**
   * Invalidação direcionada por provedor específico.
   */
  public invalidateProvider(providerId: string): number {
    let removed = 0;
    const namespaces: CacheNamespace[] = ['candidates', 'validation', 'providerPerf', 'negative'];
    for (const ns of namespaces) {
      const store = this.stores[ns];
      const toDelete: string[] = [];
      store.forEach((env, key) => {
        if (env.providerId === providerId || key.includes(providerId)) {
          toDelete.push(key);
        }
      });
      for (const key of toDelete) {
        store.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  public delete(namespace: CacheNamespace, rawKey: string): void {
    this.stores[namespace].delete(sanitizeCacheKey(rawKey));
  }

  public clearAllForTest(): void {
    (Object.keys(this.stores) as CacheNamespace[]).forEach(ns => {
      this.stores[ns].clear();
      this.stats[ns] = { hits: 0, misses: 0 };
    });
    this.inFlight.clear();
  }

  public getStats(): Record<CacheNamespace, { size: number; hits: number; misses: number }> {
    return {
      metadata: { size: this.stores.metadata.size, ...this.stats.metadata },
      candidates: { size: this.stores.candidates.size, ...this.stats.candidates },
      validation: { size: this.stores.validation.size, ...this.stats.validation },
      providerPerf: { size: this.stores.providerPerf.size, ...this.stats.providerPerf },
      compatibility: { size: this.stores.compatibility.size, ...this.stats.compatibility },
      negative: { size: this.stores.negative.size, ...this.stats.negative }
    };
  }
}

export const smartStreamCache = new SmartStreamCache();
