/**
 * ZAPITV — Authorized Add-ons Registry & Security Policy (Backend)
 * 
 * Centraliza e governa os add-ons Stremio autorizados para o proxy de metadados,
 * garantindo proteção estrita contra SSRF, isolamento de mídia e controle administrativo.
 */

export type DeliveryCapacity =
  | 'METADATA_ONLY'
  | 'TORRENT_ONLY'
  | 'DIRECT_HTTP_AVAILABLE'
  | 'PLAYABLE_SOURCE_CONFIRMED'
  | 'NO_RESULT_FOR_TEST'
  | 'NOT_TESTED';

export type ProviderHealthState =
  | 'CONFIGURATION_REQUIRED'
  | 'DISABLED'
  | 'MANIFEST_UNREACHABLE'
  | 'MANIFEST_VALID'
  | 'STREAM_ENDPOINT_UNREACHABLE'
  | 'STREAM_ENDPOINT_OPERATIONAL'
  | 'RATE_LIMITED'
  | 'AUTH_REQUIRED'
  | 'TIMEOUT'
  | 'TEMPORARILY_UNAVAILABLE';

export interface AddonHealthProbeDimensions {
  measured: boolean;
  manifestReachable: boolean;
  manifestValid: boolean;
  streamEndpointReachable: boolean | null;
  candidatesReturned: number;
  technicallyCompatibleCount: number;
  playbackConfirmedCount: number;
  httpStatus?: number;
  retryAfterMs?: number;
  latencyMs?: number;
  lastErrorCategory?: string;
  lastErrorMessage?: string;
}

export interface AuthorizedAddonDefinition {
  id: string;
  name: string;
  baseUrl: string;
  origin: string;
  supportedTypes: ('movie' | 'series' | 'anime')[];
  supportedResources: ('manifest' | 'catalog' | 'meta' | 'stream' | 'subtitles')[];
  requiresConfig: boolean;
  preferredMethod: 'direct' | 'proxy_fallback' | 'proxy_direct';
  corsSupport: 'full' | 'partial' | 'none';
  timeoutPolicy: {
    directTimeoutMs: number;
    maxBudgetMs: number;
  };
  healthState: ProviderHealthState;
  deliveryCapacity: DeliveryCapacity;
  lastChecked?: string;
  priority?: number;
  failureCount: number;
  circuitBreakerUntil?: number;
  rateLimitedUntil?: number;
  healthDimensions?: AddonHealthProbeDimensions;
}

export const FACTORY_AUTHORIZED_ADDONS: AuthorizedAddonDefinition[] = [
  {
    id: 'zapitv-show-subtitle-pt-br',
    name: 'Show Subtitle PT-BR (Stremio Oficial)',
    baseUrl: '/api/stremio/show-subtitle-pt-br',
    origin: 'internal',
    supportedTypes: ['movie', 'series', 'anime'],
    supportedResources: ['manifest', 'stream', 'subtitles'],
    requiresConfig: false,
    preferredMethod: 'direct',
    corsSupport: 'full',
    timeoutPolicy: { directTimeoutMs: 3000, maxBudgetMs: 5000 },
    healthState: 'STREAM_ENDPOINT_OPERATIONAL',
    deliveryCapacity: 'DIRECT_HTTP_AVAILABLE',
    failureCount: 0
  },
  {
    id: 'zapitv-mico-leao-dublado',
    name: 'Mico-Leão Dublado (Stremio Addon)',
    baseUrl: '/api/stremio/mico-leao-dublado',
    origin: 'internal',
    supportedTypes: ['movie', 'series', 'anime'],
    supportedResources: ['manifest', 'stream', 'subtitles'],
    requiresConfig: false,
    preferredMethod: 'direct',
    corsSupport: 'full',
    timeoutPolicy: { directTimeoutMs: 3000, maxBudgetMs: 5000 },
    healthState: 'STREAM_ENDPOINT_OPERATIONAL',
    deliveryCapacity: 'DIRECT_HTTP_AVAILABLE',
    failureCount: 0
  },
  {
    id: 'froststream-http',
    name: 'FrostStream (HTTP Streams PT-BR)',
    baseUrl: 'https://froststream.cloutteam.com',
    origin: 'https://froststream.cloutteam.com',
    supportedTypes: ['movie', 'series', 'anime'],
    supportedResources: ['manifest', 'catalog', 'meta', 'stream'],
    requiresConfig: false,
    preferredMethod: 'proxy_fallback',
    corsSupport: 'partial',
    timeoutPolicy: { directTimeoutMs: 3000, maxBudgetMs: 8500 },
    healthState: 'STREAM_ENDPOINT_OPERATIONAL',
    deliveryCapacity: 'DIRECT_HTTP_AVAILABLE',
    failureCount: 0
  },
  {
    id: 'fenixflix-animes',
    name: 'FenixFlix (Animes Dublados PT-BR & Zeus)',
    baseUrl: 'https://fenixflix.fenixhub.online',
    origin: 'https://fenixflix.fenixhub.online',
    supportedTypes: ['anime', 'series', 'movie'],
    supportedResources: ['manifest', 'catalog', 'meta', 'stream'],
    requiresConfig: false,
    preferredMethod: 'proxy_fallback',
    corsSupport: 'partial',
    timeoutPolicy: { directTimeoutMs: 2500, maxBudgetMs: 7000 },
    healthState: 'STREAM_ENDPOINT_OPERATIONAL',
    deliveryCapacity: 'DIRECT_HTTP_AVAILABLE',
    failureCount: 0
  },
  {
    id: 'torrentio-brazuca',
    name: 'Torrentio Brazuca (Stremio Addon)',
    baseUrl: 'https://torrentio.strem.fun/brazuca',
    origin: 'https://torrentio.strem.fun',
    supportedTypes: ['movie', 'series', 'anime'],
    supportedResources: ['manifest', 'stream'],
    requiresConfig: false,
    preferredMethod: 'direct',
    corsSupport: 'full',
    timeoutPolicy: { directTimeoutMs: 3000, maxBudgetMs: 6500 },
    healthState: 'STREAM_ENDPOINT_OPERATIONAL',
    deliveryCapacity: 'TORRENT_ONLY',
    failureCount: 0
  },
  {
    id: 'torrentio-global',
    name: 'Torrentio Oficial (Áudio Original & Multi-Idioma)',
    baseUrl: 'https://torrentio.strem.fun',
    origin: 'https://torrentio.strem.fun',
    supportedTypes: ['movie', 'series', 'anime'],
    supportedResources: ['manifest', 'stream'],
    requiresConfig: false,
    preferredMethod: 'direct',
    corsSupport: 'full',
    timeoutPolicy: { directTimeoutMs: 3000, maxBudgetMs: 6500 },
    healthState: 'STREAM_ENDPOINT_OPERATIONAL',
    deliveryCapacity: 'TORRENT_ONLY',
    failureCount: 0
  },
  {
    id: 'zapitv-cinema-aberto',
    name: 'Cinema Aberto & Acervo Nacional PT-BR (Stremio Oficial)',
    baseUrl: '/api/stremio/cinema-aberto',
    origin: 'internal',
    supportedTypes: ['movie'],
    supportedResources: ['manifest', 'catalog', 'meta', 'stream'],
    requiresConfig: false,
    preferredMethod: 'direct',
    corsSupport: 'full',
    timeoutPolicy: { directTimeoutMs: 3000, maxBudgetMs: 5000 },
    healthState: 'STREAM_ENDPOINT_OPERATIONAL',
    deliveryCapacity: 'DIRECT_HTTP_AVAILABLE',
    failureCount: 0
  },
  {
    id: 'zapitv-archive-org',
    name: 'Internet Archive Cinema Aberto (Domínio Público HD)',
    baseUrl: '/api/stremio/archive-org-movies',
    origin: 'internal',
    supportedTypes: ['movie'],
    supportedResources: ['manifest', 'catalog', 'meta', 'stream'],
    requiresConfig: false,
    preferredMethod: 'direct',
    corsSupport: 'full',
    timeoutPolicy: { directTimeoutMs: 3000, maxBudgetMs: 5000 },
    healthState: 'STREAM_ENDPOINT_OPERATIONAL',
    deliveryCapacity: 'DIRECT_HTTP_AVAILABLE',
    failureCount: 0
  },
  {
    id: 'zapitv-wikimedia-commons',
    name: 'Wikimedia Commons Vídeos & Documentários (CC-BY)',
    baseUrl: '/api/stremio/wikimedia-commons',
    origin: 'internal',
    supportedTypes: ['movie'],
    supportedResources: ['manifest', 'catalog', 'meta', 'stream'],
    requiresConfig: false,
    preferredMethod: 'direct',
    corsSupport: 'full',
    timeoutPolicy: { directTimeoutMs: 3000, maxBudgetMs: 5000 },
    healthState: 'STREAM_ENDPOINT_OPERATIONAL',
    deliveryCapacity: 'DIRECT_HTTP_AVAILABLE',
    failureCount: 0
  },
  {
    id: 'zapitv-open-culture',
    name: 'Open Culture Cinema Clássico Restaurado',
    baseUrl: '/api/stremio/open-culture',
    origin: 'internal',
    supportedTypes: ['movie'],
    supportedResources: ['manifest', 'catalog', 'meta', 'stream'],
    requiresConfig: false,
    preferredMethod: 'direct',
    corsSupport: 'full',
    timeoutPolicy: { directTimeoutMs: 3000, maxBudgetMs: 5000 },
    healthState: 'STREAM_ENDPOINT_OPERATIONAL',
    deliveryCapacity: 'DIRECT_HTTP_AVAILABLE',
    failureCount: 0
  },
  {
    id: 'magnetflix-animes',
    name: 'Magnetflix (Animes e Séries PT-BR Backup)',
    baseUrl: 'https://magnetflix.flixbr.online/qualities=4k,1080p,720p,sd|audio=dublado,legendado|catalogs=populares_movie,populares_series,recentes_servidor_movie,recentes_servidor_series,emalta_movie,emalta_series',
    origin: 'https://magnetflix.flixbr.online',
    supportedTypes: ['anime', 'series', 'movie'],
    supportedResources: ['manifest', 'catalog', 'meta', 'stream'],
    requiresConfig: false,
    preferredMethod: 'direct',
    corsSupport: 'full',
    timeoutPolicy: { directTimeoutMs: 3000, maxBudgetMs: 6500 },
    healthState: 'STREAM_ENDPOINT_OPERATIONAL',
    deliveryCapacity: 'TORRENT_ONLY',
    failureCount: 0
  },
  {
    id: 'zapitv-blender-open',
    name: 'Blender Open Movies & Séries Abertas (Creative Commons CC-BY)',
    baseUrl: '/api/stremio/blender-open',
    origin: 'internal',
    supportedTypes: ['movie', 'series', 'anime'],
    supportedResources: ['manifest', 'catalog', 'meta', 'stream'],
    requiresConfig: false,
    preferredMethod: 'direct',
    corsSupport: 'full',
    timeoutPolicy: { directTimeoutMs: 3000, maxBudgetMs: 5000 },
    healthState: 'STREAM_ENDPOINT_OPERATIONAL',
    deliveryCapacity: 'DIRECT_HTTP_AVAILABLE',
    failureCount: 0
  },
  {
    id: 'zapitv-public-domain',
    name: 'Domínio Público Mundial (Stremio Oficial)',
    baseUrl: '/api/stremio/public-domain',
    origin: 'internal',
    supportedTypes: ['movie'],
    supportedResources: ['manifest', 'catalog', 'meta', 'stream'],
    requiresConfig: false,
    preferredMethod: 'direct',
    corsSupport: 'full',
    timeoutPolicy: { directTimeoutMs: 3000, maxBudgetMs: 5000 },
    healthState: 'STREAM_ENDPOINT_OPERATIONAL',
    deliveryCapacity: 'DIRECT_HTTP_AVAILABLE',
    failureCount: 0
  },
  {
    id: 'stremio-public-domain-web',
    name: 'Public Domain Movies (Stremio Community Addon)',
    baseUrl: 'https://public-domain-movies.strem.fun',
    origin: 'https://public-domain-movies.strem.fun',
    supportedTypes: ['movie'],
    supportedResources: ['manifest', 'catalog', 'meta', 'stream'],
    requiresConfig: false,
    preferredMethod: 'direct',
    corsSupport: 'full',
    timeoutPolicy: { directTimeoutMs: 3000, maxBudgetMs: 6000 },
    healthState: 'STREAM_ENDPOINT_OPERATIONAL',
    deliveryCapacity: 'DIRECT_HTTP_AVAILABLE',
    failureCount: 0
  },
  {
    id: 'stremio-cinemeta',
    name: 'Cinemeta (Stremio Oficial)',
    baseUrl: 'https://v3-cinemeta.strem.io',
    origin: 'https://v3-cinemeta.strem.io',
    supportedTypes: ['movie', 'series', 'anime'],
    supportedResources: ['manifest', 'catalog', 'meta'],
    requiresConfig: false,
    preferredMethod: 'direct',
    corsSupport: 'full',
    timeoutPolicy: { directTimeoutMs: 3000, maxBudgetMs: 6000 },
    healthState: 'MANIFEST_VALID',
    deliveryCapacity: 'METADATA_ONLY',
    failureCount: 0
  },
  {
    id: 'stremio-opensubtitles',
    name: 'OpenSubtitles v3 (Stremio Oficial)',
    baseUrl: 'https://opensubtitles-v3.strem.io',
    origin: 'https://opensubtitles-v3.strem.io',
    supportedTypes: ['movie', 'series', 'anime'],
    supportedResources: ['manifest', 'subtitles'],
    requiresConfig: false,
    preferredMethod: 'direct',
    corsSupport: 'full',
    timeoutPolicy: { directTimeoutMs: 3000, maxBudgetMs: 6000 },
    healthState: 'MANIFEST_VALID',
    deliveryCapacity: 'METADATA_ONLY',
    failureCount: 0
  },
  {
    id: 'cinetorrent-pt',
    name: 'CineTorrent (Multi-Idioma & PT-BR)',
    baseUrl: 'https://150203dd784e-cinetorrent-addon.baby-beamup.club',
    origin: 'https://150203dd784e-cinetorrent-addon.baby-beamup.club',
    supportedTypes: ['movie'],
    supportedResources: ['manifest', 'stream'],
    requiresConfig: false,
    preferredMethod: 'proxy_fallback',
    corsSupport: 'partial',
    timeoutPolicy: { directTimeoutMs: 2500, maxBudgetMs: 6500 },
    healthState: 'STREAM_ENDPOINT_UNREACHABLE',
    deliveryCapacity: 'TORRENT_ONLY',
    failureCount: 4
  },
  {
    id: 'thepiratebay-plus',
    name: 'ThePirateBay+ (Acervo Internacional P2P)',
    baseUrl: 'https://thepiratebay-plus.strem.fun',
    origin: 'https://thepiratebay-plus.strem.fun',
    supportedTypes: ['movie', 'series'],
    supportedResources: ['manifest', 'stream'],
    requiresConfig: false,
    preferredMethod: 'direct',
    corsSupport: 'full',
    timeoutPolicy: { directTimeoutMs: 2500, maxBudgetMs: 6000 },
    healthState: 'STREAM_ENDPOINT_UNREACHABLE',
    deliveryCapacity: 'TORRENT_ONLY',
    failureCount: 4
  },
  {
    id: 'brazuca-torrents',
    name: 'Brazuca Torrents (Lançamentos e Clássicos PT-BR)',
    baseUrl: 'https://94c8cb9f702d-brazuca-torrents.baby-beamup.club',
    origin: 'https://94c8cb9f702d-brazuca-torrents.baby-beamup.club',
    supportedTypes: ['movie', 'series', 'anime'],
    supportedResources: ['manifest', 'stream'],
    requiresConfig: false,
    preferredMethod: 'proxy_fallback',
    corsSupport: 'partial',
    timeoutPolicy: { directTimeoutMs: 2500, maxBudgetMs: 6500 },
    healthState: 'STREAM_ENDPOINT_UNREACHABLE',
    deliveryCapacity: 'TORRENT_ONLY',
    failureCount: 4
  },
  {
    id: 'orion-addon',
    name: 'Orion (Metadados Rápidos e Streams)',
    baseUrl: 'https://5a0d1888fa64-orion.baby-beamup.club',
    origin: 'https://5a0d1888fa64-orion.baby-beamup.club',
    supportedTypes: ['movie', 'series'],
    supportedResources: ['manifest', 'stream'],
    requiresConfig: true,
    preferredMethod: 'proxy_fallback',
    corsSupport: 'partial',
    timeoutPolicy: { directTimeoutMs: 2500, maxBudgetMs: 6000 },
    healthState: 'CONFIGURATION_REQUIRED',
    deliveryCapacity: 'NOT_TESTED',
    failureCount: 0
  },
  {
    id: 'my-cine',
    name: 'MY CINE (Cinema Europeu e Clássicos)',
    baseUrl: 'https://mycine.alwaysdata.net',
    origin: 'https://mycine.alwaysdata.net',
    supportedTypes: ['movie'],
    supportedResources: ['manifest', 'catalog', 'meta', 'stream'],
    requiresConfig: false,
    preferredMethod: 'proxy_fallback',
    corsSupport: 'none',
    timeoutPolicy: { directTimeoutMs: 2500, maxBudgetMs: 6500 },
    healthState: 'STREAM_ENDPOINT_UNREACHABLE',
    deliveryCapacity: 'DIRECT_HTTP_AVAILABLE',
    failureCount: 4
  },
  {
    id: 'aiostreams',
    name: 'AIOStreams (Instâncias Personalizadas)',
    baseUrl: 'https://aiostreams.elfhosted.com/stremio',
    origin: 'https://aiostreams.elfhosted.com',
    supportedTypes: ['movie', 'series', 'anime'],
    supportedResources: ['manifest', 'stream'],
    requiresConfig: true,
    preferredMethod: 'direct',
    corsSupport: 'full',
    timeoutPolicy: { directTimeoutMs: 3000, maxBudgetMs: 6500 },
    healthState: 'CONFIGURATION_REQUIRED',
    deliveryCapacity: 'NOT_TESTED',
    failureCount: 0
  }
];

export function isAddonEligibleForStreams(addon: AuthorizedAddonDefinition): boolean {
  if (addon.deliveryCapacity === 'METADATA_ONLY') return false;
  if (!addon.supportedResources.includes('stream')) return false;
  if (addon.healthState === 'DISABLED' || addon.healthState === 'CONFIGURATION_REQUIRED' || addon.healthState === 'STREAM_ENDPOINT_UNREACHABLE') return false;
  if (addon.requiresConfig) return false;
  return true;
}

class AuthorizedAddonsRegistry {
  private static instance: AuthorizedAddonsRegistry | null = null;
  private addons: Map<string, AuthorizedAddonDefinition> = new Map();
  private adminApprovedOrigins: Set<string> = new Set();
  private ephemeralCircuits: Map<string, { failureCount: number; circuitBreakerUntil?: number; rateLimitedUntil?: number }> = new Map();

  private constructor() {
    for (const addon of FACTORY_AUTHORIZED_ADDONS) {
      this.addons.set(addon.id, { ...addon });
    }
  }

  public static getInstance(): AuthorizedAddonsRegistry {
    if (!AuthorizedAddonsRegistry.instance) {
      AuthorizedAddonsRegistry.instance = new AuthorizedAddonsRegistry();
    }
    return AuthorizedAddonsRegistry.instance;
  }

  /**
   * Retorna todas as origens HTTPS autorizadas (fábrica + aprovadas por administrador)
   */
  public getAuthorizedOrigins(): Set<string> {
    const origins = new Set<string>();
    for (const addon of this.addons.values()) {
      if (addon.origin && addon.origin !== 'internal' && addon.origin.startsWith('https://')) {
        origins.add(addon.origin);
      }
    }
    for (const adminOrigin of this.adminApprovedOrigins) {
      origins.add(adminOrigin);
    }
    return origins;
  }

  /**
   * Aprovação administrativa explícita de uma nova origem de metadados
   */
  public approveOrigin(origin: string): boolean {
    try {
      const parsed = new URL(origin);
      if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) {
        return false;
      }
      this.adminApprovedOrigins.add(parsed.origin);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Remove origem aprovada
   */
  public revokeOrigin(origin: string): void {
    this.adminApprovedOrigins.delete(origin);
  }

  public getAllAddons(): AuthorizedAddonDefinition[] {
    return Array.from(this.addons.values());
  }

  public getAddon(id: string): AuthorizedAddonDefinition | undefined {
    return this.addons.get(id);
  }

  public registerAddon(addon: AuthorizedAddonDefinition): void {
    this.addons.set(addon.id, { ...addon });
  }

  public updateAddonConfig(id: string, updates: Partial<AuthorizedAddonDefinition>): void {
    const addon = this.addons.get(id);
    if (addon) {
      const nextBaseUrl = updates.baseUrl || addon.baseUrl;
      let nextOrigin = updates.origin || addon.origin;
      if (updates.baseUrl && !updates.origin) {
        try {
          nextOrigin = updates.baseUrl.startsWith('http') ? new URL(updates.baseUrl).origin : 'internal';
        } catch {}
      }
      Object.assign(addon, updates, { baseUrl: nextBaseUrl, origin: nextOrigin });
    } else if (updates.baseUrl) {
      let computedOrigin = 'internal';
      try {
        computedOrigin = updates.origin || (updates.baseUrl.startsWith('http') ? new URL(updates.baseUrl).origin : 'internal');
      } catch {}
      this.addons.set(id, {
        id,
        name: updates.name || id,
        baseUrl: updates.baseUrl,
        supportedTypes: updates.supportedTypes || ['movie', 'series', 'anime'],
        supportedResources: updates.supportedResources || ['manifest', 'stream'],
        requiresConfig: Boolean(updates.requiresConfig),
        preferredMethod: updates.preferredMethod || 'direct',
        corsSupport: updates.corsSupport || 'full',
        timeoutPolicy: updates.timeoutPolicy || { directTimeoutMs: 3000, maxBudgetMs: 6000 },
        healthState: updates.healthState || 'MANIFEST_VALID',
        deliveryCapacity: updates.deliveryCapacity || 'NOT_TESTED',
        failureCount: 0,
        ...updates,
        origin: computedOrigin
      });
    }
  }

  public async loadPersistedConfig(db?: any): Promise<void> {
    try {
      if (!db) {
        const { getDatabase } = await import('../database/client');
        db = getDatabase();
      }
      if (!db) return;
      const { readSetting } = await import('../database/settings');
      const setting = await readSetting(db, 'providers_config');
      if (setting && Array.isArray(setting.value)) {
        for (const item of setting.value) {
          if (item && item.id) {
            this.updateAddonConfig(item.id, item);
          }
        }
      }
    } catch {}
  }

  public resetCircuitBreakers(): void {
    this.ephemeralCircuits.clear();
    for (const addon of this.addons.values()) {
      addon.failureCount = 0;
      addon.circuitBreakerUntil = undefined;
      if (addon.healthState === 'TEMPORARILY_UNAVAILABLE') {
        addon.healthState = 'STREAM_ENDPOINT_OPERATIONAL';
      }
    }
  }

  public resetAddonCircuitBreaker(id: string): void {
    this.ephemeralCircuits.delete(id);
    const addon = this.addons.get(id);
    if (addon) {
      addon.failureCount = 0;
      addon.circuitBreakerUntil = undefined;
      if (addon.healthState === 'TEMPORARILY_UNAVAILABLE') {
        addon.healthState = 'STREAM_ENDPOINT_OPERATIONAL';
      }
    }
  }

  public updateAddonHealth(
    id: string,
    health: ProviderHealthState,
    capacity?: DeliveryCapacity,
    failureIncrement = false,
    dimensions?: Partial<AddonHealthProbeDimensions>
  ): void {
    const addon = this.addons.get(id);
    // Nunca fabrica origens `.test` artificiais para IDs desconhecidos (proteção SSRF/allowlist);
    // rastreia estado de circuit breaker isoladamente em ephemeralCircuits sem poluir getAuthorizedOrigins().
    if (!addon) {
      const eph = this.ephemeralCircuits.get(id) || { failureCount: 0 };
      if (health === 'RATE_LIMITED') {
        const waitMs = Math.min(300_000, Math.max(5_000, dimensions?.retryAfterMs ?? 45_000));
        eph.rateLimitedUntil = Date.now() + waitMs;
      }
      if (failureIncrement) {
        eph.failureCount += 1;
        if (eph.failureCount >= 4) {
          eph.circuitBreakerUntil = Date.now() + 60_000;
        }
      } else {
        eph.failureCount = 0;
        eph.circuitBreakerUntil = undefined;
        if (health !== 'RATE_LIMITED') eph.rateLimitedUntil = undefined;
      }
      this.ephemeralCircuits.set(id, eph);
      return;
    }

    const isMetadataOnly = addon.deliveryCapacity === 'METADATA_ONLY' || !addon.supportedResources.includes('stream');
    addon.healthState = health;
    // Jamais corrompe METADATA_ONLY em capacidade de stream
    if (capacity && !(isMetadataOnly && capacity !== 'METADATA_ONLY')) {
      addon.deliveryCapacity = capacity;
    }
    addon.lastChecked = new Date().toISOString();

    if (dimensions) {
      addon.healthDimensions = {
        measured: true,
        manifestReachable: false,
        manifestValid: false,
        streamEndpointReachable: isMetadataOnly ? null : false,
        candidatesReturned: 0,
        technicallyCompatibleCount: 0,
        playbackConfirmedCount: addon.healthDimensions?.playbackConfirmedCount || 0,
        ...addon.healthDimensions,
        ...dimensions
      };
    }

    if (health === 'RATE_LIMITED') {
      const waitMs = Math.min(300_000, Math.max(5_000, dimensions?.retryAfterMs ?? 45_000));
      addon.rateLimitedUntil = Date.now() + waitMs;
    }

    if (failureIncrement) {
      addon.failureCount += 1;
      // Circuit breaker: após 4 falhas consecutivas de rede/timeout/5xx, resfria por 60 segundos
      if (addon.failureCount >= 4) {
        addon.circuitBreakerUntil = Date.now() + 60_000;
        if (health !== 'RATE_LIMITED' && health !== 'AUTH_REQUIRED' && health !== 'CONFIGURATION_REQUIRED') {
          addon.healthState = 'TEMPORARILY_UNAVAILABLE';
        }
      }
    } else {
      addon.failureCount = 0;
      addon.circuitBreakerUntil = undefined;
      if (health !== 'RATE_LIMITED') {
        addon.rateLimitedUntil = undefined;
      }
    }
  }

  public getAddonDimensions(addon: AuthorizedAddonDefinition): AddonHealthProbeDimensions {
    if (addon.healthDimensions) {
      return addon.healthDimensions;
    }
    const isMetadataOnly = addon.deliveryCapacity === 'METADATA_ONLY' || !addon.supportedResources.includes('stream');
    return {
      measured: Boolean(addon.lastChecked),
      manifestReachable: Boolean(addon.lastChecked) && addon.healthState !== 'MANIFEST_UNREACHABLE',
      manifestValid: Boolean(addon.lastChecked) && (addon.healthState === 'MANIFEST_VALID' || addon.healthState === 'STREAM_ENDPOINT_OPERATIONAL'),
      streamEndpointReachable: isMetadataOnly || addon.requiresConfig ? null : (Boolean(addon.lastChecked) && addon.healthState === 'STREAM_ENDPOINT_OPERATIONAL'),
      candidatesReturned: 0,
      technicallyCompatibleCount: 0,
      playbackConfirmedCount: 0
    };
  }

  public isCircuitBreakerOpen(id: string): boolean {
    const addon = this.addons.get(id);
    if (!addon) {
      const eph = this.ephemeralCircuits.get(id);
      if (!eph || !eph.circuitBreakerUntil) return false;
      if (Date.now() < eph.circuitBreakerUntil) return true;
      eph.circuitBreakerUntil = undefined;
      eph.failureCount = 0;
      return false;
    }
    if (!addon.circuitBreakerUntil) return false;
    if (Date.now() < addon.circuitBreakerUntil) {
      return true;
    }
    // Cooldown expirado: reseta circuito para permitir nova tentativa (half-open)
    addon.circuitBreakerUntil = undefined;
    addon.failureCount = 0;
    return false;
  }

  public isRateLimited(id: string): boolean {
    const addon = this.addons.get(id);
    if (!addon) {
      const eph = this.ephemeralCircuits.get(id);
      if (!eph || !eph.rateLimitedUntil) return false;
      if (Date.now() < eph.rateLimitedUntil) return true;
      eph.rateLimitedUntil = undefined;
      return false;
    }
    if (!addon.rateLimitedUntil) return false;
    if (Date.now() < addon.rateLimitedUntil) return true;
    addon.rateLimitedUntil = undefined;
    return false;
  }
}

export const authorizedAddonsRegistry = AuthorizedAddonsRegistry.getInstance();
