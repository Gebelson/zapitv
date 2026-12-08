import { getDatabase } from '../database/client';
import { readSetting } from '../database/settings';

export const EMBED_MOVIES_SETTING_KEY = 'embed_movies_fallback';
export const EMBED_MOVIES_OFFICIAL_ORIGIN = 'https://myembed.biz';
export const EMBED_MOVIES_PROBE_TIMEOUT_MS = 5500;
export const EMBED_MOVIES_PROBE_CACHE_TTL_MS = 60_000;
const POLICY_CACHE_TTL_MS = 3_000;
const MAX_PROBE_CACHE_ENTRIES = 500;

export interface EmbedMoviesGlobalPolicy {
  configured: boolean;
  enabled: boolean;
  version: number;
  updatedAt: string | null;
}

export interface EmbedMoviesProbeParams {
  mediaType: 'movie' | 'series';
  id: string;
  season?: number;
  episode?: number;
}

export type EmbedMoviesProbeReason =
  | 'VERIFIED_REACHABLE'
  | 'DISABLED_BY_ADMIN'
  | 'INVALID_PARAMETERS'
  | 'UPSTREAM_HTTP_ERROR'
  | 'UPSTREAM_NETWORK_ERROR'
  | 'UPSTREAM_TIMEOUT'
  | 'FRAME_BLOCKED_BY_XFO'
  | 'FRAME_BLOCKED_BY_CSP'
  | 'SANDBOX_INCOMPATIBLE'
  | 'UPSTREAM_DECOY_OR_UNAVAILABLE';

export interface EmbedMoviesProbeResult {
  available: boolean;
  sandboxCompatible: boolean;
  provider: 'embedmovies';
  embedUrl: string | null;
  reason: EmbedMoviesProbeReason;
  httpStatus?: number;
  checkedAt: string;
  cached?: boolean;
}

let cachedPolicy: { value: EmbedMoviesGlobalPolicy; expiresAt: number } | null = null;
const probeCache = new Map<string, { result: EmbedMoviesProbeResult; expiresAt: number }>();

const SAFE_TMDB_ID_RE = /^[1-9]\d{0,9}$/;
const SAFE_IMDB_ID_RE = /^tt\d{7,10}$/;

export function invalidateEmbedMoviesPolicyCache(): void {
  cachedPolicy = null;
}

export function clearEmbedMoviesProbeCache(): void {
  probeCache.clear();
}

export async function readEmbedMoviesGlobalPolicy(options?: { bypassCache?: boolean }): Promise<EmbedMoviesGlobalPolicy> {
  const now = Date.now();
  if (!options?.bypassCache && cachedPolicy && cachedPolicy.expiresAt > now) {
    return cachedPolicy.value;
  }

  const fallbackDefault: EmbedMoviesGlobalPolicy = {
    configured: false,
    enabled: true,
    version: 0,
    updatedAt: null,
  };

  const connection = getDatabase();
  if (!connection) {
    cachedPolicy = { value: fallbackDefault, expiresAt: now + POLICY_CACHE_TTL_MS };
    return fallbackDefault;
  }

  try {
    const setting = await readSetting(connection, EMBED_MOVIES_SETTING_KEY);
    const enabled =
      setting && typeof setting.value === 'object' && setting.value !== null && typeof (setting.value as any).enabled === 'boolean'
        ? Boolean((setting.value as any).enabled)
        : true;
    const resolved: EmbedMoviesGlobalPolicy = {
      configured: Boolean(setting),
      enabled,
      version: setting?.version ?? 0,
      updatedAt:
        typeof setting?.updatedAt === 'number'
          ? new Date(setting.updatedAt).toISOString()
          : typeof setting?.updatedAt === 'string'
            ? setting.updatedAt
            : null,
    };
    cachedPolicy = { value: resolved, expiresAt: now + POLICY_CACHE_TTL_MS };
    return resolved;
  } catch {
    return fallbackDefault;
  }
}

export function validateEmbedMoviesProbeParams(input: {
  type?: unknown;
  id?: unknown;
  season?: unknown;
  episode?: unknown;
}): EmbedMoviesProbeParams | null {
  const rawType = typeof input.type === 'string' ? input.type.trim().toLowerCase() : '';
  const mediaType: 'movie' | 'series' | null =
    rawType === 'movie' || rawType === 'filme'
      ? 'movie'
      : rawType === 'series' || rawType === 'serie' || rawType === 'tv' || rawType === 'anime'
        ? 'series'
        : null;
  if (!mediaType) return null;

  const rawId = typeof input.id === 'string' ? input.id.trim() : typeof input.id === 'number' ? String(input.id) : '';
  if (!SAFE_TMDB_ID_RE.test(rawId) && !SAFE_IMDB_ID_RE.test(rawId)) {
    return null;
  }

  if (mediaType === 'movie') {
    return { mediaType, id: rawId };
  }

  const seasonNum = Number(input.season);
  const episodeNum = Number(input.episode);
  if (
    !Number.isSafeInteger(seasonNum) ||
    seasonNum < 1 ||
    seasonNum > 200 ||
    !Number.isSafeInteger(episodeNum) ||
    episodeNum < 1 ||
    episodeNum > 5000
  ) {
    return null;
  }

  return {
    mediaType,
    id: rawId,
    season: seasonNum,
    episode: episodeNum,
  };
}

export function buildOfficialEmbedMoviesUrl(params: EmbedMoviesProbeParams): string {
  if (params.mediaType === 'movie') {
    return `${EMBED_MOVIES_OFFICIAL_ORIGIN}/filme/${encodeURIComponent(params.id)}`;
  }
  return `${EMBED_MOVIES_OFFICIAL_ORIGIN}/serie/${encodeURIComponent(params.id)}/${params.season}/${params.episode}`;
}

export function inspectFrameHeadersCompatibility(headers: {
  xFrameOptions?: string | null;
  contentSecurityPolicy?: string | null;
}): { compatible: boolean; reason?: 'FRAME_BLOCKED_BY_XFO' | 'FRAME_BLOCKED_BY_CSP' } {
  const xfo = (headers.xFrameOptions || '').trim().toLowerCase();
  if (xfo && (xfo.includes('deny') || xfo.includes('sameorigin'))) {
    return { compatible: false, reason: 'FRAME_BLOCKED_BY_XFO' };
  }

  const csp = (headers.contentSecurityPolicy || '').trim();
  if (csp) {
    const match = csp.match(/(?:^|;)\s*frame-ancestors\s+([^;]+)/i);
    if (match) {
      const directiveValue = match[1].trim().toLowerCase();
      const tokens = directiveValue.split(/\s+/).filter(Boolean);
      const allowsExternalFrame = tokens.includes('*') || tokens.includes('https:') || tokens.includes('http:');
      if (!allowsExternalFrame) {
        return { compatible: false, reason: 'FRAME_BLOCKED_BY_CSP' };
      }
    }
  }

  return { compatible: true };
}

export function inspectEmbedUpstreamHtml(html: string): {
  compatible: boolean;
  reason?: 'SANDBOX_INCOMPATIBLE' | 'UPSTREAM_DECOY_OR_UNAVAILABLE';
} {
  const trimmed = (html || '').trim();
  if (!trimmed) {
    return { compatible: false, reason: 'UPSTREAM_DECOY_OR_UNAVAILABLE' };
  }

  // Rejeita explicitamente páginas com bloqueio/incompatibilidade anti-sandbox (Regra 11)
  const antiSandboxPatterns = [
    /sandbox\s+(?:is\s+not\s+allowed|not\s+supported|detected|blocked)/i,
    /(?:remove|disable)\s+(?:the\s+)?sandbox/i,
    /allow-popups.*required/i,
    /top\.location\s*(?:\.href)?\s*=\s*window\.location/i,
  ];
  if (antiSandboxPatterns.some((re) => re.test(trimmed))) {
    return { compatible: false, reason: 'SANDBOX_INCOMPATIBLE' };
  }

  if (trimmed.length < 80) {
    return { compatible: false, reason: 'UPSTREAM_DECOY_OR_UNAVAILABLE' };
  }

  // Rejeita páginas decoy, 404, estacionadas, desafios anti-bot, gravações CAM ou propaganda 1xBet explícita
  const decoyOrErrorPatterns = [
    /investidor\.blog/i,
    /<title[^>]*>\s*404\b/i,
    /p[áa]gina\s+n[ãa]o\s+encontrada/i,
    /just a moment\.\.\./i,
    /cf-browser-verification|challenge-platform/i,
    /conteudo\s+indispon[ií]vel|conte[úu]do\s+n[ãa]o\s+encontrado/i,
    /\b(?:hdcam|camrip|telesync|hdts|hdtc|telecine|dvdscr|workprint|gravado\s+no\s+cinema)\b/i,
    /\b(?:1xbet|1x-bet|onexbet|1xslot)\b/i,
  ];
  if (decoyOrErrorPatterns.some((re) => re.test(trimmed))) {
    return { compatible: false, reason: 'UPSTREAM_DECOY_OR_UNAVAILABLE' };
  }

  // Confirma assinatura mínima do wrapper de player oficial do EmbedMovies
  const hasPlayerSignature =
    /<iframe\b/i.test(trimmed) ||
    /id=["']video-player["']/i.test(trimmed) ||
    /playerflix/i.test(trimmed) ||
    /<video\b/i.test(trimmed);

  if (!hasPlayerSignature) {
    return { compatible: false, reason: 'UPSTREAM_DECOY_OR_UNAVAILABLE' };
  }

  return { compatible: true };
}

export async function probeEmbedMoviesUpstream(
  rawInput: { type?: unknown; id?: unknown; season?: unknown; episode?: unknown },
  deps?: {
    fetchImpl?: typeof fetch;
    readPolicyImpl?: () => Promise<EmbedMoviesGlobalPolicy>;
    bypassCache?: boolean;
  }
): Promise<EmbedMoviesProbeResult> {
  const checkedAt = new Date().toISOString();
  const readPolicy = deps?.readPolicyImpl ?? (() => readEmbedMoviesGlobalPolicy());
  const policy = await readPolicy();

  if (!policy.enabled) {
    return {
      available: false,
      sandboxCompatible: false,
      provider: 'embedmovies',
      embedUrl: null,
      reason: 'DISABLED_BY_ADMIN',
      checkedAt,
    };
  }

  const params = validateEmbedMoviesProbeParams(rawInput);
  if (!params) {
    return {
      available: false,
      sandboxCompatible: false,
      provider: 'embedmovies',
      embedUrl: null,
      reason: 'INVALID_PARAMETERS',
      checkedAt,
    };
  }

  const embedUrl = buildOfficialEmbedMoviesUrl(params);
  const cacheKey = `${params.mediaType}:${params.id}:${params.season || 0}:${params.episode || 0}`;
  const now = Date.now();

  if (!deps?.bypassCache) {
    const hit = probeCache.get(cacheKey);
    if (hit && hit.expiresAt > now) {
      return { ...hit.result, cached: true };
    }
  }

  const fetchImpl = deps?.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), EMBED_MOVIES_PROBE_TIMEOUT_MS);

  try {
    // Regra 20: nenhuma credencial, cookie, token ou dado do usuário é enviado ao provedor externo.
    const response = await fetchImpl(embedUrl, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'Accept': 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
        'Sec-Fetch-Dest': 'iframe',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'cross-site',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      },
    });

    if (!response.ok) {
      const result: EmbedMoviesProbeResult = {
        available: false,
        sandboxCompatible: false,
        provider: 'embedmovies',
        embedUrl: null,
        reason: 'UPSTREAM_HTTP_ERROR',
        httpStatus: response.status,
        checkedAt,
      };
      storeProbeCache(cacheKey, result, now);
      return result;
    }

    const headerCheck = inspectFrameHeadersCompatibility({
      xFrameOptions: response.headers.get('x-frame-options'),
      contentSecurityPolicy: response.headers.get('content-security-policy'),
    });
    if (!headerCheck.compatible) {
      const result: EmbedMoviesProbeResult = {
        available: false,
        sandboxCompatible: false,
        provider: 'embedmovies',
        embedUrl: null,
        reason: headerCheck.reason || 'FRAME_BLOCKED_BY_XFO',
        httpStatus: response.status,
        checkedAt,
      };
      storeProbeCache(cacheKey, result, now);
      return result;
    }

    const html = (await response.text()).slice(0, 64_000);
    const htmlCheck = inspectEmbedUpstreamHtml(html);
    if (!htmlCheck.compatible) {
      const result: EmbedMoviesProbeResult = {
        available: false,
        sandboxCompatible: false,
        provider: 'embedmovies',
        embedUrl: null,
        reason: htmlCheck.reason || 'UPSTREAM_DECOY_OR_UNAVAILABLE',
        httpStatus: response.status,
        checkedAt,
      };
      storeProbeCache(cacheKey, result, now);
      return result;
    }

    const result: EmbedMoviesProbeResult = {
      available: true,
      sandboxCompatible: true,
      provider: 'embedmovies',
      embedUrl,
      reason: 'VERIFIED_REACHABLE',
      httpStatus: response.status,
      checkedAt,
    };
    storeProbeCache(cacheKey, result, now);
    return result;
  } catch (err: any) {
    const isAbort = err?.name === 'AbortError' || /abort|timeout/i.test(String(err?.message || ''));
    const result: EmbedMoviesProbeResult = {
      available: false,
      sandboxCompatible: false,
      provider: 'embedmovies',
      embedUrl: null,
      reason: isAbort ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_NETWORK_ERROR',
      checkedAt,
    };
    storeProbeCache(cacheKey, result, now, 15_000);
    return result;
  } finally {
    clearTimeout(timeoutId);
  }
}

function storeProbeCache(key: string, result: EmbedMoviesProbeResult, now: number, ttlMs = EMBED_MOVIES_PROBE_CACHE_TTL_MS): void {
  if (probeCache.size >= MAX_PROBE_CACHE_ENTRIES) {
    for (const [k, entry] of probeCache) {
      if (entry.expiresAt <= now) probeCache.delete(k);
    }
    if (probeCache.size >= MAX_PROBE_CACHE_ENTRIES) {
      const firstKey = probeCache.keys().next().value;
      if (firstKey) probeCache.delete(firstKey);
    }
  }
  probeCache.set(key, { result, expiresAt: now + ttlMs });
}
