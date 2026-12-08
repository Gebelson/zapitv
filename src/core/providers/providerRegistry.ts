import { directMediaUrl } from '../playback/directMediaUrl';
import { seriesSeasonMappingService, DOCTOR_WHO_CANONICAL } from '../series/seriesSeasonMappingService';
import { StremioClient } from '../stremio/stremioClient';
import { StremioManifest, StremioStream } from '../stremio/stremioTypes';
import { sortStreamsByPtBrPriority } from '../audio/audioDetector';
import { audioPreferenceService } from '../audio/audioPreferenceService';
import { VERIFIED_OPEN_ITEMS } from '../catalog/verifiedCatalog';
import { streamValidator } from './streamValidator';
import { tmdbService } from '../tmdb/tmdbClient';
import { ContentType } from '../../../types';
import { subtitleService } from '../subtitles/subtitleService';
import { smartRankStreams } from '../subtitles/streamSubtitleDetector';
import { sourceSelectionService } from '../selection/sourceSelectionService';
import { canonicalIdentityService } from '../identity/canonicalIdentity';
import { sourceConfidenceEngine } from '../identity/sourceConfidenceEngine';
import { mediaLoadingTracker } from '../tracking/mediaLoadingTracker';
import { mediaSourceValidationService } from './mediaSourceValidationService';
import { ContentItem } from '../../../types';
import { filmesData } from '../../../constants';
import { bannedContentRegistry } from '../catalog/BannedContentRegistry';
import { playbackOptimizerService } from '../playback/PlaybackOptimizerService';
import { tvPerformanceService } from '../tv/tvPerformanceService';
import { LruCache } from '../cache/LruCache';
import { getRememberedSources, prioritizeRememberedSources, sourceContinuityStore } from './sourceMemory';
import { isSourceTechnicallyPlayable, isSourceTemporarilyProblematic } from './sourceReadiness';
import { evaluateSourceQualityEligibility } from '../quality/mediaQualityPolicy';
import { extractNonSecretUrlIdentityBasis } from './sourceIdentity';
import { isNonSeriesAnimeEntry, resolveCanonicalAnimeEntry, resolveCanonicalEpisodeCoordinates } from '../anime/animeSeasonNormalizer';
import { providerScheduler, parseRetryAfterMs } from '../stream-engine/providerScheduler';
import { classifyFailureCategory } from '../stream-engine/sourceStateMachine';
import type { ProviderHealthDimensions } from '../stream-engine/types';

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

export interface ProviderConfig {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  type: 'stremio-addon' | 'direct-stream' | 'test-fixture';
  priority: number;
  isPtBr: boolean;
  status: 'online' | 'offline' | 'checking' | 'error';
  latencyMs?: number;
  lastChecked?: string;
  errorMessage?: string;
  supportedMediaTypes?: ('movie' | 'series' | 'anime')[];
  requiresConfig?: boolean;
  configKey?: string;
  configDescription?: string;
  successRate?: number;
  recentErrorsCount?: number;
  healthState?: ProviderHealthState;
  deliveryCapacity?: DeliveryCapacity;
  healthDimensions?: ProviderHealthDimensions;
}

export type ProviderAttemptOutcome =
  | 'SUCCESS_WITH_STREAMS'
  | 'SUCCESS_EMPTY'
  | 'NETWORK_FAILURE'
  | 'HTTP_FAILURE'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'SKIPPED'
  | 'INVALID_RESPONSE';

export interface ProviderAttemptDetail {
  providerId: string;
  providerName: string;
  durationMs: number;
  outcome: ProviderAttemptOutcome;
  streamCount: number;
  camRejectedCount?: number;
  httpStatus?: number;
  isTimeout?: boolean;
  success?: boolean;
  error?: string;
}

export interface ResolveStreamsOptions {
  onProgressiveStreams?: (streams: StremioStream[]) => void;
  signal?: AbortSignal;
  forceRefresh?: boolean;
  bypassNegativeCache?: boolean;
  isRetryAttempt?: boolean;
  onProviderResult?: (detail: ProviderAttemptDetail) => void;
}

// TMDB/AniList IDs already contain a colon, but still need the episode suffix.
export function stremioEpisodeId(baseId: string, episode?: { season: number; episode: number }): string {
  if (!episode || !baseId) return baseId;
  const clean = baseId.trim();
  if (/:\d+:\d+$/.test(clean) || (clean.startsWith('kitsu:') && /:\d+$/.test(clean))) {
    return clean;
  }
  return `${clean}:${episode.season}:${episode.episode}`;
}

export function findCatalogEpisode(episodes: ContentItem['episodes'], requested?: { season: number; episode: number }) {
  const season = requested?.season ?? 1;
  const number = requested?.episode ?? 1;
  const matches = (episodes ?? []).filter(ep => (ep.season ?? 1) === season && ep.number === number);
  return matches.length && new Set(matches.map(ep => ep.videoUrl)).size === 1 ? matches[0] : undefined;
}

// Verificação passiva em cache de prontidão do Stremio Engine local (sem spawn de processos)
let localEngineCache = { active: false, lastCheck: 0 };
export async function isLocalStremioEngineOnline(): Promise<boolean> {
  const now = Date.now();
  if (now - localEngineCache.lastCheck < 15000) {
    return localEngineCache.active;
  }
  // No navegador em HTTPS (ex: Vercel), requisições HTTP para 127.0.0.1 são bloqueadas por Mixed Content
  if (typeof window !== 'undefined' && window.location.protocol === 'https:') {
    localEngineCache = { active: false, lastCheck: now };
    return false;
  }
  try {
    const res = await fetch("http://127.0.0.1:11470/stats.json", { signal: AbortSignal.timeout(500) });
    localEngineCache = { active: res.ok, lastCheck: now };
    return res.ok;
  } catch {
    localEngineCache = { active: false, lastCheck: now };
    return false;
  }
}

// Provedores pré-configurados de fábrica via Protocolo Oficial Stremio (Sem publicidade, sem iframes)
export const DEFAULT_PROVIDERS: ProviderConfig[] = [
  {
    id: 'zapitv-show-subtitle-pt-br',
    name: 'Show Subtitle PT-BR (Stremio Oficial)',
    url: '/api/stremio/show-subtitle-pt-br',
    enabled: true,
    type: 'stremio-addon',
    priority: 1,
    isPtBr: true,
    status: 'online'
  },
  {
    id: 'zapitv-mico-leao-dublado',
    name: 'Mico-Leão Dublado (Stremio Addon)',
    url: '/api/stremio/mico-leao-dublado',
    enabled: true,
    type: 'stremio-addon',
    priority: 2,
    isPtBr: true,
    status: 'online'
  },
  {
    id: 'froststream-http',
    name: 'FrostStream (HTTP Streams PT-BR)',
    url: 'https://froststream.cloutteam.com',
    enabled: true,
    type: 'stremio-addon',
    priority: 3,
    isPtBr: true,
    status: 'online'
  },
  {
    id: 'fenixflix-animes',
    name: 'FenixFlix (Animes Dublados PT-BR & Zeus)',
    url: 'https://fenixflix.fenixhub.online',
    enabled: true,
    type: 'stremio-addon',
    priority: 4,
    isPtBr: true,
    status: 'online'
  },
  {
    id: 'torrentio-brazuca',
    name: 'Torrentio Brazuca (Stremio Addon)',
    url: 'https://torrentio.strem.fun/brazuca',
    enabled: true,
    type: 'stremio-addon',
    priority: 5,
    isPtBr: true,
    status: 'online'
  },
  {
    id: 'torrentio-global',
    name: 'Torrentio Oficial (Áudio Original & Multi-Idioma)',
    url: 'https://torrentio.strem.fun',
    enabled: true,
    type: 'stremio-addon',
    priority: 6,
    isPtBr: false,
    status: 'online'
  },
  {
    id: 'zapitv-cinema-aberto',
    name: 'Cinema Aberto & Acervo Nacional PT-BR (Stremio Oficial)',
    url: '/api/stremio/cinema-aberto',
    enabled: true,
    type: 'stremio-addon',
    priority: 7,
    isPtBr: true,
    status: 'online'
  },
  {
    id: 'zapitv-archive-org',
    name: 'Internet Archive Cinema Aberto (Domínio Público HD)',
    url: '/api/stremio/archive-org-movies',
    enabled: true,
    type: 'stremio-addon',
    priority: 8,
    isPtBr: false,
    status: 'online'
  },
  {
    id: 'zapitv-wikimedia-commons',
    name: 'Wikimedia Commons Vídeos & Documentários (CC-BY)',
    url: '/api/stremio/wikimedia-commons',
    enabled: true,
    type: 'stremio-addon',
    priority: 9,
    isPtBr: false,
    status: 'online'
  },
  {
    id: 'zapitv-open-culture',
    name: 'Open Culture Cinema Clássico Restaurado',
    url: '/api/stremio/open-culture',
    enabled: true,
    type: 'stremio-addon',
    priority: 10,
    isPtBr: false,
    status: 'online'
  },
  {
    id: 'magnetflix-animes',
    name: 'Magnetflix (Animes e Séries PT-BR Backup)',
    url: 'https://magnetflix.flixbr.online/qualities=4k,1080p,720p,sd|audio=dublado,legendado|catalogs=populares_movie,populares_series,recentes_servidor_movie,recentes_servidor_series,emalta_movie,emalta_series',
    enabled: true,
    type: 'stremio-addon',
    priority: 11,
    isPtBr: true,
    status: 'online'
  },
  {
    id: 'zapitv-blender-open',
    name: 'Blender Open Movies & Séries Abertas (Creative Commons CC-BY)',
    url: '/api/stremio/blender-open',
    enabled: true,
    type: 'stremio-addon',
    priority: 9,
    isPtBr: true,
    status: 'online'
  },
  {
    id: 'zapitv-public-domain',
    name: 'Domínio Público Mundial (Stremio Oficial)',
    url: '/api/stremio/public-domain',
    enabled: true,
    type: 'stremio-addon',
    priority: 10,
    isPtBr: false,
    status: 'online'
  },
  {
    id: 'stremio-public-domain-web',
    name: 'Public Domain Movies (Stremio Community Addon)',
    url: 'https://public-domain-movies.strem.fun',
    enabled: false,
    type: 'stremio-addon',
    priority: 11,
    isPtBr: false,
    status: 'offline'
  },
  {
    id: 'stremio-cinemeta',
    name: 'Cinemeta (Stremio Oficial)',
    url: 'https://v3-cinemeta.strem.io',
    enabled: false,
    type: 'stremio-addon',
    priority: 12,
    isPtBr: false,
    status: 'online',
    deliveryCapacity: 'METADATA_ONLY'
  },
  {
    id: 'stremio-opensubtitles',
    name: 'OpenSubtitles v3 (Stremio Oficial)',
    url: 'https://opensubtitles-v3.strem.io',
    enabled: false,
    type: 'stremio-addon',
    priority: 13,
    isPtBr: true,
    status: 'online',
    deliveryCapacity: 'METADATA_ONLY'
  },
  {
    id: 'cinetorrent-pt',
    name: 'CineTorrent (Multi-Idioma & PT-BR)',
    url: 'https://150203dd784e-cinetorrent-addon.baby-beamup.club',
    enabled: false,
    type: 'stremio-addon',
    priority: 14,
    isPtBr: true,
    status: 'offline',
    supportedMediaTypes: ['movie'],
    requiresConfig: false,
    configDescription: 'Suporte a filmes com tags de áudio PT-BR e multi-idioma'
  },
  {
    id: 'thepiratebay-plus',
    name: 'ThePirateBay+',
    url: 'https://thepiratebay-plus.strem.fun',
    enabled: false,
    type: 'stremio-addon',
    priority: 15,
    isPtBr: false,
    status: 'offline',
    errorMessage: 'Domínio strem.fun offline (DNS unresolvable)',
    supportedMediaTypes: ['movie', 'series'],
    requiresConfig: false,
    configDescription: 'Provedor comunitário ThePirateBay+. Ativar quando o host estiver operacional'
  },
  {
    id: 'brazuca-torrents',
    name: 'Brazuca Torrents (PT-BR)',
    url: 'https://94c8cb9f702d-brazuca-torrents.baby-beamup.club',
    enabled: false,
    type: 'stremio-addon',
    priority: 16,
    isPtBr: true,
    status: 'offline',
    errorMessage: 'Instância Beamup temporariamente inativa (timeout)',
    supportedMediaTypes: ['movie', 'series'],
    requiresConfig: false,
    configDescription: 'Addon independente de torrents brasileiros (distinto do Torrentio Brazuca)'
  },
  {
    id: 'orion-addon',
    name: 'Orion (Orionoid Indexer & Debrid)',
    url: 'https://5a0d1888fa64-orion.baby-beamup.club',
    enabled: false,
    type: 'stremio-addon',
    priority: 17,
    isPtBr: false,
    status: 'offline',
    errorMessage: 'Requer chave de API gerada em panel.orionoid.com',
    supportedMediaTypes: ['movie', 'series', 'anime'],
    requiresConfig: true,
    configKey: '',
    configDescription: 'Requer chave de API gerada em panel.orionoid.com'
  },
  {
    id: 'my-cine',
    name: 'MY CINE (Debrid Streams)',
    url: 'https://mycine.alwaysdata.net',
    enabled: false,
    type: 'stremio-addon',
    priority: 18,
    isPtBr: true,
    status: 'offline',
    errorMessage: 'Serviço temporariamente indisponível no host AlwaysData',
    supportedMediaTypes: ['movie', 'series'],
    requiresConfig: false,
    configDescription: 'Addon proxy com links diretos/debrid'
  },
  {
    id: 'aiostreams',
    name: 'AIOStreams (Agregador Multi-Provedor)',
    url: 'https://aiostreams.elfhosted.com/stremio',
    enabled: false,
    type: 'stremio-addon',
    priority: 19,
    isPtBr: false,
    status: 'offline',
    errorMessage: 'Requer URL de manifesto personalizada (https://host/stremio/UUID/manifest.json)',
    supportedMediaTypes: ['movie', 'series', 'anime'],
    requiresConfig: true,
    configKey: '',
    configDescription: 'Requer URL de manifesto da sua instância AIOStreams'
  }
];

// Open Source Verified Sample Streams para testes de reprodução garantida e verificação
export const VERIFIED_TEST_STREAMS: Record<string, StremioStream[]> = {
  "sample-stream": [
    {
      name: "Tears of Steel HLS",
      title: "[ÁUDIO ORIGINAL INGLÊS / MULTI-ÁUDIO] Tears of Steel - 4K UHD HLS",
      url: "https://demo.unified-streaming.com/k8s/features/stable/video/tears-of-steel/tears-of-steel.ism/.m3u8",
      sourceType: "hls",
      isPtBr: false,
      isDubbed: false,
      quality: "4K",
      providerName: "Unified Streaming"
    },
    {
      name: "Sintel Direct MP4",
      title: "[DUBLADO PT-BR] Sintel - 1080p MP4",
      url: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/Sintel.mp4",
      sourceType: "mp4",
      isPtBr: true,
      isDubbed: true,
      quality: "1080p",
      providerName: "Google Open CDN"
    }
  ]
};

class ProviderRegistryService {
  private providers: ProviderConfig[] = [];
  private providerFailures = new Map<string, { count: number; cooldownUntil: number }>();
  private cache = new LruCache<string, { streams: StremioStream[]; timestamp: number }>(100, 5 * 60 * 1000);
  private negativeCache = new LruCache<string, { timestamp: number; reason: string; inconclusive: boolean }>(100, 15 * 1000); // 15s de expiração rápida para cache negativo
  private pending = new Map<string, Promise<StremioStream[]>>();
  private progressiveListeners = new Map<string, Set<(streams: StremioStream[]) => void>>();
  private providerResultListeners = new Map<string, Set<(detail: any) => void>>();
  private inFlightConsumers = new Map<string, Set<AbortSignal | null>>();
  private inFlightControllers = new Map<string, AbortController>();
  private cacheGeneration = 0;
  private readonly CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutos para mitigar expiração de tokens assinados
  private readonly STALE_TTL_MS = 2 * 60 * 1000; // 2 minutos de fresh (stale-while-revalidate após isso)

  private isCancelled(cacheKey: string): boolean {
    const consumers = this.inFlightConsumers.get(cacheKey);
    if (!consumers || consumers.size === 0) return false;
    return Array.from(consumers).every(s => s !== null && s.aborted);
  }

  public resetCircuitBreakers(): void {
    this.providerFailures.clear();
    providerScheduler.resetAllForTest();
  }

  public resetCircuitBreaker(id: string): void {
    this.providerFailures.delete(id);
    providerScheduler.resetProviderCircuit(id);
  }

  constructor() {
    this.loadProviders();
    this.resetCircuitBreakers();
  }

  private loadProviders() {
    try {
      const saved = localStorage.getItem('zapitv_providers_config');
      if (saved) {
        const parsed: ProviderConfig[] = JSON.parse(saved);
        const cleanParsed = parsed.filter(p => p.type !== ('vod-embed' as any) && !p.id.includes('embedplay') && !p.id.includes('playerflix') && !p.id.includes('videasy'));

        // Saneamento de dados corrompidos: se mais da metade tiver priority === 1, descarta o cache poluído
        const corruptedPriorities = cleanParsed.length > 3 && cleanParsed.filter(p => p.priority === 1).length >= (cleanParsed.length / 2);
        if (corruptedPriorities) {
          console.warn('[ProviderRegistry] Detectadas prioridades corrompidas no localStorage (priority: 1 massivo). Restaurando ordenação de fábrica.');
          localStorage.removeItem('zapitv_providers_config');
          this.providers = DEFAULT_PROVIDERS.map(p => ({ ...p }));
          return;
        }

        const map = new Map<string, ProviderConfig>();
        DEFAULT_PROVIDERS.forEach(p => map.set(p.id, { ...p }));
        cleanParsed.forEach(p => map.set(p.id, { ...(map.get(p.id) || {}), ...p }));
        this.providers = Array.from(map.values()).sort((a, b) => a.priority - b.priority);
        return;
      }
    } catch {
      // Ignora erro de storage
    }
    this.providers = DEFAULT_PROVIDERS.map(p => ({ ...p }));
  }

  public async syncProvidersWithBackend(): Promise<void> {
    try {
      const res = await fetch('/api/providers/config', { signal: AbortSignal.timeout(4000) });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.providers) && data.providers.length > 0) {
          const map = new Map<string, ProviderConfig>();
          this.providers.forEach(p => map.set(p.id, p));
          const backendAllPriorityOne = data.providers.length > 3 && data.providers.filter((p: any) => p.priority === 1).length >= (data.providers.length / 2);
          data.providers.forEach((p: ProviderConfig, idx: number) => {
            const existing = map.get(p.id);
            const factory = DEFAULT_PROVIDERS.find(d => d.id === p.id);
            const resolvedPriority = backendAllPriorityOne
              ? (factory?.priority ?? existing?.priority ?? (idx + 1))
              : (p.priority || factory?.priority || existing?.priority || (idx + 1));

            // Preserva chave de configuração local existente do usuário/admin
            const resolvedConfigKey = existing?.configKey || p.configKey;

            // Provedores estritamente de metadados nunca devem buscar streams
            const isMetadataOnly = p.deliveryCapacity === 'METADATA_ONLY' ||
              p.id === 'stremio-cinemeta' ||
              p.id === 'stremio-opensubtitles';

            let resolvedEnabled: boolean;
            if (isMetadataOnly) {
              resolvedEnabled = false;
            } else if (p.requiresConfig && !resolvedConfigKey) {
              // Requer configuração e não há chave nem local nem no backend
              resolvedEnabled = false;
            } else if (existing?.enabled !== undefined) {
              // Preserva a preferência operacional do cliente se já existente.
              // Não desativa silenciosamente um provedor funcional por causa de flutuações temporárias do backend.
              resolvedEnabled = existing.enabled;
            } else if (factory?.enabled !== undefined) {
              resolvedEnabled = factory.enabled;
            } else {
              resolvedEnabled = p.enabled !== false;
            }

            map.set(p.id, {
              ...(factory || {}),
              ...p,
              ...(existing || {}),
              name: p.name || existing?.name || factory?.name || p.id,
              url: existing?.url || p.url || factory?.url || '',
              configKey: resolvedConfigKey,
              priority: resolvedPriority,
              enabled: resolvedEnabled,
              status: (p.status as any) || existing?.status || factory?.status || 'online',
              healthState: p.healthState || existing?.healthState || factory?.healthState
            });
          });
          this.providers = Array.from(map.values()).sort((a, b) => a.priority - b.priority);
          this.saveProviders();
        }
      }
    } catch {}
  }

  public saveProviders() {
    if (typeof localStorage === 'undefined') return;
    try {
      localStorage.setItem('zapitv_providers_config', JSON.stringify(this.providers));
    } catch (e) {
      console.warn('Erro ao salvar provedores:', e);
    }
  }

  public getProviders(): ProviderConfig[] {
    return [...this.providers];
  }

  public getProvider(id: string): ProviderConfig | undefined {
    const target = id.toLowerCase().trim();
    return this.providers.find(p =>
      p.id.toLowerCase() === target ||
      p.id.toLowerCase().includes(target) ||
      p.name.toLowerCase().includes(target)
    );
  }

  public getEligibleProviders(type?: 'movie' | 'series' | 'anime'): ProviderConfig[] {
    return this.providers.filter(p => {
      if (!p.enabled) return false;
      if (p.requiresConfig && !p.configKey) return false;
      if (p.deliveryCapacity === 'METADATA_ONLY' || p.id === 'stremio-cinemeta' || p.id === 'stremio-opensubtitles') return false;
      if (p.healthState === 'DISABLED' || p.healthState === 'STREAM_ENDPOINT_UNREACHABLE' || p.status === 'offline') return false;
      if (type && p.supportedMediaTypes && p.supportedMediaTypes.length > 0) {
        if (!p.supportedMediaTypes.includes(type)) return false;
      }
      return true;
    });
  }

  public setProviderPriority(id: string, priority: number): void {
    const provider = this.getProvider(id);
    if (!provider) return;

    // Ajusta provedores existentes para evitar empates de prioridade
    this.providers.forEach(p => {
      if (p.id !== provider.id && p.priority >= priority) {
        p.priority += 1;
      }
    });
    provider.priority = priority;
    this.providers.sort((a, b) => a.priority - b.priority);
    this.saveProviders();
  }

  public resetProviderPriorities(): void {
    const defaultPriorityMap: Record<string, number> = {
      'zapitv-show-subtitle-pt-br': 1,
      'zapitv-mico-leao-dublado': 2,
      'froststream-http': 3,
      'fenixflix-animes': 4,
      'torrentio-brazuca': 5,
      'torrentio-global': 6,
      'magnetflix-animes': 7,
      'zapitv-cinema-aberto': 8,
      'zapitv-blender-open': 9,
      'zapitv-public-domain': 10
    };
    this.providers.forEach(p => {
      const def = defaultPriorityMap[p.id];
      if (def !== undefined) {
        p.priority = def;
      }
    });
    this.providers.sort((a, b) => a.priority - b.priority);
    this.saveProviders();
  }

  public addProvider(provider: ProviderConfig) {
    this.providers.push(provider);
    this.providers.sort((a, b) => a.priority - b.priority);
    this.saveProviders();
  }

  public updateProvider(id: string, updates: Partial<ProviderConfig>) {
    const idx = this.providers.findIndex(p => p.id === id);
    if (idx !== -1) {
      this.providers[idx] = { ...this.providers[idx], ...updates };
      this.providers.sort((a, b) => a.priority - b.priority);
      this.saveProviders();
    }
  }

  public removeProvider(id: string) {
    this.providers = this.providers.filter(p => p.id !== id);
    this.providers.sort((a, b) => a.priority - b.priority);
    this.saveProviders();
  }

  public setProviderConfigValue(id: string, configValue: string): void {
    const provider = this.getProvider(id);
    if (!provider) return;

    provider.configKey = configValue.trim();
    if (provider.id === 'orion-addon') {
      const apiKey = configValue.trim();
      if (apiKey) {
        provider.url = `https://5a0d1888fa64-orion.baby-beamup.club/${encodeURIComponent(apiKey)}`;
        provider.requiresConfig = false;
        provider.errorMessage = undefined;
      } else {
        provider.url = 'https://5a0d1888fa64-orion.baby-beamup.club';
        provider.requiresConfig = true;
        provider.enabled = false;
        provider.status = 'offline';
        provider.errorMessage = 'Requer chave de API gerada em panel.orionoid.com';
      }
    } else if (provider.id === 'aiostreams') {
      const customUrl = configValue.trim();
      if (customUrl) {
        provider.url = customUrl.replace(/\/manifest\.json$/, '');
        provider.requiresConfig = false;
        provider.errorMessage = undefined;
      } else {
        provider.url = 'https://aiostreams.elfhosted.com/stremio';
        provider.requiresConfig = true;
        provider.enabled = false;
        provider.status = 'offline';
        provider.errorMessage = 'Requer URL de manifesto personalizada (https://host/stremio/UUID/manifest.json)';
      }
    }
    this.saveProviders();
  }

  public async checkProviderHealth(id: string): Promise<ProviderConfig> {
    const provider = this.providers.find(p => p.id === id);
    if (!provider) throw new Error('Provedor não encontrado');

    const isMetadataOnlyProvider =
      provider.deliveryCapacity === 'METADATA_ONLY' ||
      provider.id === 'stremio-cinemeta' ||
      provider.id === 'stremio-opensubtitles';

    if (provider.requiresConfig && !provider.configKey) {
      this.updateProvider(id, {
        status: 'offline',
        latencyMs: undefined,
        lastChecked: new Date().toISOString(),
        errorMessage: provider.configDescription || 'Configuração obrigatória pendente',
        healthState: 'CONFIGURATION_REQUIRED',
        healthDimensions: {
          providerId: provider.id,
          providerName: provider.name,
          enabled: provider.enabled,
          configured: false,
          requiresConfiguration: true,
          isMetadataOnly: isMetadataOnlyProvider,
          isTorrentOnly: provider.deliveryCapacity === 'TORRENT_ONLY',
          manifestReachable: false,
          manifestValid: false,
          streamEndpointReachable: null,
          candidatesReturned: 0,
          technicallyCompatibleCount: 0,
          playbackConfirmedCount: 0,
          circuitState: providerScheduler.getCircuitSnapshot(provider.id).state,
          avgDiscoveryMs: 0,
          avgTtffMs: 0,
          bufferingRate: 0,
          lastCheckedAt: Date.now(),
          lastErrorCategory: 'HTTP_AUTH',
          lastErrorMessage: provider.configDescription || 'Configuração obrigatória pendente'
        }
      });
      return this.providers.find(p => p.id === id)!;
    }

    const startTime = Date.now();
    try {
      if (provider.type === 'stremio-addon') {
        const client = new StremioClient(provider.url);
        // 1. Validar manifest (esquema + recursos)
        const manifest = await client.getManifest({ totalTimeoutMs: 5000 });
        if (!manifest || typeof manifest !== 'object' || !manifest.id || !manifest.name) {
          throw Object.assign(new Error('Manifesto do add-on é inválido'), { kind: 'INVALID_MANIFEST' });
        }

        const manifestResources = Array.isArray((manifest as any).resources) ? (manifest as any).resources : [];
        const supportsStreamResource = manifestResources.length === 0 || manifestResources.some((r: any) =>
          r === 'stream' || (typeof r === 'object' && r && r.name === 'stream')
        );

        // Nunca corrompe provedores exclusivamente de metadados/legendas
        if (isMetadataOnlyProvider || !supportsStreamResource) {
          const latency = Date.now() - startTime;
          this.updateProvider(id, {
            status: 'online',
            latencyMs: latency,
            lastChecked: new Date().toISOString(),
            errorMessage: undefined,
            healthState: 'MANIFEST_VALID',
            deliveryCapacity: 'METADATA_ONLY',
            healthDimensions: {
              providerId: provider.id,
              providerName: provider.name,
              enabled: provider.enabled,
              configured: true,
              requiresConfiguration: Boolean(provider.requiresConfig),
              isMetadataOnly: true,
              isTorrentOnly: false,
              manifestReachable: true,
              manifestValid: true,
              streamEndpointReachable: null,
              candidatesReturned: 0,
              technicallyCompatibleCount: 0,
              playbackConfirmedCount: 0,
              circuitState: providerScheduler.getCircuitSnapshot(provider.id).state,
              avgDiscoveryMs: latency,
              avgTtffMs: 0,
              bufferingRate: 0,
              lastCheckedAt: Date.now()
            }
          });
          return this.providers.find(p => p.id === id)!;
        }

        let deliveryCapacity: DeliveryCapacity = 'NOT_TESTED';
        let healthState: ProviderHealthState = 'MANIFEST_VALID';
        let streamEndpointReachable = false;
        let candidatesReturned = 0;
        let technicallyCompatibleCount = 0;
        let streamErrorMessage: string | undefined;
        let streamErrorCategory: ProviderHealthDimensions['lastErrorCategory'];
        let streamHttpStatus: number | undefined;

        // 2. Testar endpoint /stream com item de teste
        const supportedTypes = (manifest.types || ['movie']) as ('movie' | 'series' | 'anime')[];
        const testType = supportedTypes.includes('movie') ? 'movie' : supportedTypes.includes('series') ? 'series' : 'anime';
        const testId = testType === 'movie' ? 'tt0050083' : 'tt0903747:1:1';

        try {
          const streamRes = await client.getStreams(testType, testId, { totalTimeoutMs: 5000 });
          streamEndpointReachable = true;
          healthState = 'STREAM_ENDPOINT_OPERATIONAL';
          if (streamRes && Array.isArray(streamRes.streams) && streamRes.streams.length > 0) {
            candidatesReturned = streamRes.streams.length;
            const directList = streamRes.streams.filter(s =>
              Boolean(
                s.url &&
                !s.url.includes('127.0.0.1:11470') &&
                !s.url.includes('localhost:11470') &&
                !s.url.includes('embed') &&
                !s.url.includes('iframe') &&
                (s.url.includes('.m3u8') || s.url.includes('.mp4') || s.url.includes('.webm') || s.url.includes('.mpd') || s.url.includes('/api/proxy') || s.sourceType === 'hls' || s.sourceType === 'mp4')
              )
            );
            technicallyCompatibleCount = directList.length;
            const hasDirect = directList.length > 0;
            const hasTorrent = streamRes.streams.some(s => Boolean(s.infoHash) || (s.url && (s.url.includes('127.0.0.1:11470') || s.url.includes('localhost:11470'))));
            if (hasDirect) {
              deliveryCapacity = 'DIRECT_HTTP_AVAILABLE';
            } else if (hasTorrent) {
              deliveryCapacity = 'TORRENT_ONLY';
            } else {
              // Nunca promover HTTP 200 ou payloads sem URL direta para PLAYABLE_SOURCE_CONFIRMED
              deliveryCapacity = 'NO_RESULT_FOR_TEST';
            }
          } else {
            deliveryCapacity = 'NO_RESULT_FOR_TEST';
          }
        } catch (streamErr: any) {
          streamEndpointReachable = false;
          streamHttpStatus = streamErr?.status;
          const classified = classifyFailureCategory({
            httpStatus: streamErr?.status,
            errorName: streamErr?.name,
            message: streamErr?.message
          });
          streamErrorCategory = classified.category;
          streamErrorMessage = streamErr?.message || 'Falha no endpoint /stream';
          if (streamErr?.kind === 'RATE_LIMITED' || streamErr?.status === 429) {
            healthState = 'RATE_LIMITED';
          } else if (streamErr?.kind === 'AUTH_REQUIRED' || streamErr?.status === 401 || streamErr?.status === 403) {
            healthState = 'AUTH_REQUIRED';
          } else if (classified.category === 'TIMEOUT') {
            healthState = 'TIMEOUT';
          } else {
            healthState = 'STREAM_ENDPOINT_UNREACHABLE';
          }
        }

        const latency = Date.now() - startTime;
        // Só marca 'online' se /stream respondeu operacionalmente; falha no /stream NUNCA é falso positivo 'online'!
        const finalStatus: ProviderConfig['status'] = streamEndpointReachable ? 'online' : 'error';
        this.updateProvider(id, {
          status: finalStatus,
          latencyMs: latency,
          lastChecked: new Date().toISOString(),
          errorMessage: streamEndpointReachable ? undefined : streamErrorMessage,
          healthState,
          deliveryCapacity,
          healthDimensions: {
            providerId: provider.id,
            providerName: provider.name,
            enabled: provider.enabled,
            configured: true,
            requiresConfiguration: Boolean(provider.requiresConfig),
            isMetadataOnly: false,
            isTorrentOnly: deliveryCapacity === 'TORRENT_ONLY',
            manifestReachable: true,
            manifestValid: true,
            streamEndpointReachable,
            candidatesReturned,
            technicallyCompatibleCount,
            playbackConfirmedCount: 0, // Só pode ser incrementado via confirmação real de frames no player!
            circuitState: providerScheduler.getCircuitSnapshot(provider.id).state,
            httpStatus: streamHttpStatus,
            avgDiscoveryMs: latency,
            avgTtffMs: 0,
            bufferingRate: 0,
            lastCheckedAt: Date.now(),
            lastErrorCategory: streamErrorCategory,
            lastErrorMessage: streamErrorMessage
          }
        });
      } else {
        const res = await fetch(provider.url, { signal: AbortSignal.timeout(6000) });
        const contentType = (res.headers.get('content-type') || '').toLowerCase();
        await res.body?.cancel().catch(() => {});
        const latency = Date.now() - startTime;
        const isHtml = contentType.includes('text/html');
        const okMedia = res.ok && !isHtml;
        this.updateProvider(id, {
          status: okMedia ? 'online' : 'error',
          latencyMs: latency,
          lastChecked: new Date().toISOString(),
          errorMessage: okMedia ? undefined : (isHtml ? 'Origem retornou HTML em vez de mídia' : `Status HTTP ${res.status}`),
          healthState: okMedia
            ? 'STREAM_ENDPOINT_OPERATIONAL'
            : (res.status === 429 ? 'RATE_LIMITED' : (res.status === 401 || res.status === 403 ? 'AUTH_REQUIRED' : 'STREAM_ENDPOINT_UNREACHABLE')),
          deliveryCapacity: okMedia ? 'DIRECT_HTTP_AVAILABLE' : 'NOT_TESTED',
          healthDimensions: {
            providerId: provider.id,
            providerName: provider.name,
            enabled: provider.enabled,
            configured: true,
            requiresConfiguration: Boolean(provider.requiresConfig),
            isMetadataOnly: false,
            isTorrentOnly: false,
            manifestReachable: res.ok,
            manifestValid: okMedia,
            streamEndpointReachable: okMedia,
            candidatesReturned: okMedia ? 1 : 0,
            technicallyCompatibleCount: okMedia ? 1 : 0,
            playbackConfirmedCount: 0,
            circuitState: providerScheduler.getCircuitSnapshot(provider.id).state,
            httpStatus: res.status,
            avgDiscoveryMs: latency,
            avgTtffMs: 0,
            bufferingRate: 0,
            lastCheckedAt: Date.now(),
            lastErrorCategory: okMedia ? undefined : classifyFailureCategory({ httpStatus: res.status, message: isHtml ? 'text/html' : undefined }).category
          }
        });
      }
    } catch (err: any) {
      const classified = classifyFailureCategory({
        httpStatus: err?.status,
        errorName: err?.name,
        message: err?.message
      });
      const healthState: ProviderHealthState =
        err?.status === 429 || err?.kind === 'RATE_LIMITED'
          ? 'RATE_LIMITED'
          : (err?.status === 401 || err?.status === 403 || err?.kind === 'AUTH_REQUIRED')
            ? 'AUTH_REQUIRED'
            : classified.category === 'TIMEOUT'
              ? 'TIMEOUT'
              : 'MANIFEST_UNREACHABLE';

      this.updateProvider(id, {
        status: 'error',
        latencyMs: Date.now() - startTime,
        lastChecked: new Date().toISOString(),
        errorMessage: err?.message || 'Falha de conexão',
        healthState,
        deliveryCapacity: isMetadataOnlyProvider ? 'METADATA_ONLY' : 'NOT_TESTED',
        healthDimensions: {
          providerId: provider.id,
          providerName: provider.name,
          enabled: provider.enabled,
          configured: !(provider.requiresConfig && !provider.configKey),
          requiresConfiguration: Boolean(provider.requiresConfig),
          isMetadataOnly: isMetadataOnlyProvider,
          isTorrentOnly: provider.deliveryCapacity === 'TORRENT_ONLY',
          manifestReachable: err?.kind === 'INVALID_MANIFEST',
          manifestValid: false,
          streamEndpointReachable: false,
          candidatesReturned: 0,
          technicallyCompatibleCount: 0,
          playbackConfirmedCount: 0,
          circuitState: providerScheduler.getCircuitSnapshot(provider.id).state,
          httpStatus: err?.status,
          avgDiscoveryMs: Date.now() - startTime,
          avgTtffMs: 0,
          bufferingRate: 0,
          lastCheckedAt: Date.now(),
          lastErrorCategory: classified.category,
          lastErrorMessage: err?.message || 'Falha de conexão'
        }
      });
    }

    return this.providers.find(p => p.id === id)!;
  }

  /**
   * Resolve todos os fluxos de reprodução para um item (filme ou série).
   */
  public resolveStreams(
    type: 'movie' | 'series' | 'anime',
    id: { tmdbId?: string | number; imdbId?: string; id?: string; title?: string; originalTitle?: string; year?: number },
    episode?: { season: number; episode: number },
    options?: ResolveStreamsOptions
  ): Promise<StremioStream[]> {
    const rawTargetId = id.id || '';
    const cleanId = rawTargetId.replace(/^tmdb-?/i, '');
    const tmdbStr = id.tmdbId ? String(id.tmdbId).replace(/^tmdb-?/i, '') : (/^\d+$/.test(cleanId) ? cleanId : '');
    const imdbStr = id.imdbId ? String(id.imdbId) : (rawTargetId.startsWith('tt') ? rawTargetId : '');
    const cleanTitle = (id.title || '').trim().toLowerCase();
    const cacheKey = JSON.stringify(['v8_canonical_identity', type, rawTargetId, tmdbStr, imdbStr, cleanTitle, id.year, episode?.season, episode?.episode]);

    if (options?.signal?.aborted) return Promise.resolve([]);
    // A new consumer cannot reuse the transport cancelled by the previous one.
    if (this.inFlightControllers.get(cacheKey)?.signal.aborted) {
      this.pending.delete(cacheKey);
      this.inFlightControllers.delete(cacheKey);
      this.inFlightConsumers.delete(cacheKey);
    }
    let onConsumerAbort: (() => void) | undefined;

    // 1. Registro de listeners (progressivo e telemetria de provedores) para este cacheKey
    const releaseListener = () => {
      const callback = options?.onProgressiveStreams;
      if (callback) {
        const listeners = this.progressiveListeners.get(cacheKey);
        listeners?.delete(callback);
        if (listeners?.size === 0) this.progressiveListeners.delete(cacheKey);
      }
      const providerCb = options?.onProviderResult;
      if (providerCb) {
        const pListeners = this.providerResultListeners.get(cacheKey);
        pListeners?.delete(providerCb);
        if (pListeners?.size === 0) this.providerResultListeners.delete(cacheKey);
      }
      const consumers = this.inFlightConsumers.get(cacheKey);
      if (consumers && options?.signal && !options.signal.aborted) {
        consumers.delete(options.signal);
        if (consumers.size === 0) this.inFlightConsumers.delete(cacheKey);
      }
      options?.signal?.removeEventListener('abort', releaseListener);
      if (onConsumerAbort && !options?.signal?.aborted) {
        options?.signal?.removeEventListener('abort', onConsumerAbort);
      }
    };

    if (options?.onProgressiveStreams) {
      if (!this.progressiveListeners.has(cacheKey)) {
        this.progressiveListeners.set(cacheKey, new Set());
      }
      this.progressiveListeners.get(cacheKey)!.add(options.onProgressiveStreams);
    }

    if (options?.onProviderResult) {
      if (!this.providerResultListeners.has(cacheKey)) {
        this.providerResultListeners.set(cacheKey, new Set());
      }
      this.providerResultListeners.get(cacheKey)!.add(options.onProviderResult);
    }

    if (options?.signal) {
      options.signal.addEventListener('abort', releaseListener, { once: true });
    }

    // 2. Cache inteligente com separação estrita de positivo vs negativo (Requisito 7)
    if (options?.forceRefresh || options?.bypassNegativeCache) {
      this.negativeCache.delete(cacheKey);
      if (options?.forceRefresh) {
        this.cache.delete(cacheKey);
      }
    } else {
      // 2.1 Cache positivo (5 minutos com revalidação de qualidade e prontidão técnica antes de servir!)
      const cached = this.cache.get(cacheKey);
      if (cached && cached.streams.length > 0) {
        const age = Date.now() - cached.timestamp;
        const stillPlayableCached = cached.streams.filter(s =>
          evaluateSourceQualityEligibility(s, {
            targetTitle: id.title,
            originalTitle: id.originalTitle,
            mediaType: type
          }).eligible && isSourceTechnicallyPlayable(s)
        );
        if (age < this.CACHE_TTL_MS && stillPlayableCached.length > 0) {
          options?.onProgressiveStreams?.(stillPlayableCached);
          if (options?.onProviderResult) {
            const providers = this.getEligibleProviders();
            for (const p of providers) {
              const count = stillPlayableCached.filter(s => s.providerId === p.id).length;
              options.onProviderResult({
                providerId: p.id,
                providerName: p.name,
                durationMs: 0,
                outcome: count > 0 ? 'SUCCESS_WITH_STREAMS' : 'SUCCESS_EMPTY',
                success: true,
                streamCount: count,
                isTimeout: false
              });
            }
          }
          // Se estiver na janela stale, dispara revalidação em segundo plano sem bloquear (forçando bypass do selectionCache)
          if (age >= this.STALE_TTL_MS && !this.pending.has(cacheKey)) {
            const bgRequest = this.resolveStreamsFresh(type, id, episode, cacheKey, this.cacheGeneration, { forceRefresh: true })
              .catch(() => [])
              .finally(() => {
                if (this.pending.get(cacheKey) === bgRequest) {
                  this.pending.delete(cacheKey);
                  this.inFlightConsumers.delete(cacheKey);
                  this.inFlightControllers.delete(cacheKey);
                }
              });
            this.pending.set(cacheKey, bgRequest);
          }
          releaseListener();
          return Promise.resolve(stillPlayableCached);
        } else if (stillPlayableCached.length === 0) {
          // Todas as fontes em cache expiraram ou falharam: invalida e busca tokens frescos!
          this.cache.delete(cacheKey);
        }
      }

      // 2.2 Cache negativo (expiração ultracurta de 15 segundos para evitar bloqueios)
      if (!options?.bypassNegativeCache) {
        const cachedNeg = this.negativeCache.get(cacheKey);
        if (cachedNeg && !cachedNeg.inconclusive && (Date.now() - cachedNeg.timestamp) < 15000) {
          if (options?.onProviderResult) {
            const providers = this.getEligibleProviders(type);
            for (const p of providers) {
              options.onProviderResult({
                providerId: p.id,
                providerName: p.name,
                durationMs: 0,
                outcome: 'SUCCESS_EMPTY',
                success: true,
                streamCount: 0,
                isTimeout: false
              });
            }
          }
          releaseListener();
          return Promise.resolve([]);
        }
      }
    }

    // Mantém sinais abortados até a operação compartilhada terminar, para que
    // todos os consumidores cancelados realmente interrompam a descoberta.
    let consumers = this.inFlightConsumers.get(cacheKey);
    if (!consumers) {
      consumers = new Set();
      this.inFlightConsumers.set(cacheKey, consumers);
    }
    consumers.add(options?.signal || null);

    let opController = this.inFlightControllers.get(cacheKey);
    if (!opController) {
      opController = new AbortController();
      this.inFlightControllers.set(cacheKey, opController);
    }

    if (options?.signal) {
      const sig = options.signal;
      onConsumerAbort = () => {
        if (this.isCancelled(cacheKey)) {
          opController?.abort();
        }
      };
      if (sig.aborted) {
        onConsumerAbort();
      } else {
        sig.addEventListener('abort', onConsumerAbort, { once: true });
      }
    }

    // 3. Deduplicação de requisições simultâneas em voo (in-flight deduplication)
    if (!options?.forceRefresh && !options?.bypassNegativeCache) {
      const existing = this.pending.get(cacheKey);
      if (existing) {
        return existing.finally(releaseListener);
      }
    }

    const currentOpController = opController;
    const request = this.resolveStreamsFresh(type, id, episode, cacheKey, this.cacheGeneration, options, currentOpController.signal).finally(() => {
      if (this.pending.get(cacheKey) === request) {
        this.pending.delete(cacheKey);
        this.inFlightConsumers.delete(cacheKey);
        this.inFlightControllers.delete(cacheKey);
      }
      releaseListener();
    });
    this.pending.set(cacheKey, request);
    return request;
  }

  public async resolveStreamsFresh(
    type: 'movie' | 'series' | 'anime',
    id: { tmdbId?: string | number; imdbId?: string; id?: string; title?: string; originalTitle?: string; year?: number },
    episode?: { season: number; episode: number },
    cacheKey?: string,
    generation?: number,
    options?: ResolveStreamsOptions,
    sharedSignal?: AbortSignal
  ): Promise<StremioStream[]> {
    const effectiveCacheKey = cacheKey || JSON.stringify(['v7_canonical_identity', type, id.id, id.tmdbId, id.imdbId, id.title, id.originalTitle, id.year, episode?.season, episode?.episode]);
    const effectiveGen = generation ?? this.cacheGeneration;
    const activeSignal = sharedSignal || options?.signal;

    // Só reseta circuit breakers em refresh explícito do usuário (NUNCA em retry automático de fase 2!)
    if (options?.forceRefresh && !options?.isRetryAttempt) {
      this.resetCircuitBreakers();
    }

    const providerOutcomes = new Map<string, ProviderAttemptOutcome>();

    const notifyProgressive = (currentStreams: StremioStream[]) => {
      const listeners = this.progressiveListeners.get(effectiveCacheKey);
      if (listeners && listeners.size > 0) {
        for (const cb of listeners) {
          try { cb(currentStreams); } catch {}
        }
      }
    };

    // Bloqueio total e imediato de conteúdos banidos (Big Buck Bunny, Caminandes, etc.)
    if (bannedContentRegistry.isBanned(id)) {
      return [];
    }

    const streams: StremioStream[] = [];
    const activeProviders = this.getEligibleProviders(type);

    // 0. Provedor de Cinema Aberto, Domínio Público e Obras Verificadas
    const rawTargetId = id.id || '';
    const cleanId = rawTargetId.replace(/^tmdb-?/i, '');
    let tmdbNum = id.tmdbId && /^\d+$/.test(String(id.tmdbId).replace(/^tmdb-?/i, ''))
      ? String(id.tmdbId).replace(/^tmdb-?/i, '')
      : (/^(?:tmdb-?)?\d+$/i.test(rawTargetId) ? cleanId : '');
    let imdbStr = id.imdbId ? String(id.imdbId) : '';

    // Fontes pré-verificadas anexadas diretamente ao item
    const directVerifiedStreams = (id as any).verifiedStreams as StremioStream[] | undefined;
    if (directVerifiedStreams && directVerifiedStreams.length > 0) {
      streams.push(...directVerifiedStreams.map(s => ({
        ...s,
        providerId: s.providerId || 'zapitv-verified',
        providerName: s.providerName || 'Acervo Oficial ZapiTV'
      })));
    }

    // Fontes locais pertencem exclusivamente ao item que as cadastrou. IDs externos
    // podem ser compartilhados por remakes, temporadas e registros incorretos.
    const openItem = VERIFIED_OPEN_ITEMS.find(item => item.id === rawTargetId &&
      (type === 'movie' ? item.type === ContentType.MOVIE : item.type !== ContentType.MOVIE));

    const catalogItem = !openItem ? filmesData.find(item => item.id === rawTargetId &&
      (type === 'movie' ? item.type === ContentType.MOVIE : item.type !== ContentType.MOVIE)) : null;

    if (!tmdbNum && (openItem?.tmdbId || catalogItem?.tmdbId)) {
      const candidateTmdb = String(openItem?.tmdbId || catalogItem?.tmdbId || '').replace(/^tmdb-?/i, '');
      if (/^\d+$/.test(candidateTmdb)) tmdbNum = candidateTmdb;
    }

    if (!imdbStr && (openItem?.imdbId || catalogItem?.imdbId)) {
      imdbStr = String(openItem?.imdbId || catalogItem?.imdbId || '');
    }

    const targetTitle = (id.title || catalogItem?.title || openItem?.title || '').trim();
    const originalTitle = (id.originalTitle || catalogItem?.originalTitle || openItem?.originalTitle || '').trim();
    const alternateTitles: string[] = [
      ...((id as any).alternateTitles || []),
      ...((id as any).knownAliases || [])
    ];

    // Resolução canônica para franquias de anime divididas por temporada entre AniList/Kitsu/TMDB
    if (type !== 'movie' && !isNonSeriesAnimeEntry({ id: rawTargetId, tmdbId: tmdbNum, imdbId: imdbStr, title: targetTitle, originalTitle, mediaFormat: 'series' })) {
      const canonicalAnime = resolveCanonicalAnimeEntry({
        id: rawTargetId,
        tmdbId: tmdbNum || undefined,
        imdbId: imdbStr || undefined,
        title: targetTitle,
        originalTitle,
        alternateTitles,
        mediaFormat: 'series'
      });
      if (canonicalAnime) {
        if (!tmdbNum && canonicalAnime.tmdbId) tmdbNum = canonicalAnime.tmdbId;
        if (!imdbStr && canonicalAnime.imdbId) imdbStr = canonicalAnime.imdbId;
        if (canonicalAnime.aliases) {
          for (const alias of canonicalAnime.aliases) {
            if (!alternateTitles.includes(alias)) alternateTitles.push(alias);
          }
        }
      }
    }
    const candidateIds = [rawTargetId, imdbStr, tmdbNum ? `tmdb-${tmdbNum}` : '', tmdbNum].filter(Boolean);
    for (const cid of candidateIds) {
      if (!alternateTitles.includes(cid)) alternateTitles.push(cid);
    }
    if (id.year && !alternateTitles.includes(String(id.year))) {
      alternateTitles.push(String(id.year));
    }
    if (id.year && targetTitle && !alternateTitles.includes(`${targetTitle} ${id.year}`)) {
      alternateTitles.push(`${targetTitle} ${id.year}`);
    }

    // 0. Extração imediata de fontes locais (0ms) sem aguardar requisições de rede
    if (openItem) {
      if ((type === 'series' || type === 'anime') && openItem.episodes && openItem.episodes.length > 0) {
        const epObj = findCatalogEpisode(openItem.episodes, episode);
        if (epObj?.videoUrl) {
          const directUrl = epObj.videoUrl;
          const proxyUrl = directUrl;
          const isPtBr = openItem.audioStatus === 'pt-br-original' || openItem.audioStatus === 'pt-br-dubbed';
          const isDubbed = openItem.audioStatus === 'pt-br-dubbed';
          streams.push({
            name: `${openItem.title} - Ep ${epObj.number}`,
            title: `[EPISÓDIO ${epObj.number}] ${epObj.title} (${isDubbed ? 'Dublado PT-BR' : 'Stream Otimizado'})`,
            url: proxyUrl,
            sourceType: epObj.videoUrl.includes('.m3u8') ? 'hls' : 'mp4',
            isPtBr,
            isDubbed,
            quality: epObj.quality || '1080p',
            providerName: 'Acervo ZapiTV Verificado',
            providerId: 'zapitv-verified'
          });
        }
      } else if (openItem.verifiedStreams && openItem.verifiedStreams.length > 0) {
        streams.push(...openItem.verifiedStreams.map(source => ({
          ...source, providerId: source.providerId || 'zapitv-verified'
        })));
      }
    }

    if (catalogItem) {
      if ((type === 'series' || type === 'anime') && catalogItem.episodes && catalogItem.episodes.length > 0) {
        const epObj = findCatalogEpisode(catalogItem.episodes, episode);
        if (epObj?.videoUrl && !epObj.videoUrl.includes('Caminandes') && !epObj.videoUrl.includes('Night_of_the_Living_Dead')) {
          const directUrl = epObj.videoUrl;
          const proxyUrl = directUrl;
          const isDubbed = catalogItem.audioStatus === 'pt-br-dubbed';
          streams.push({
            name: `${catalogItem.title} - T${episode?.season ?? 1}E${epObj.number}`,
            title: `[EPISÓDIO ${epObj.number}] ${epObj.title} (${isDubbed ? 'Dublado PT-BR' : 'Stream HD'})`,
            url: proxyUrl,
            sourceType: epObj.videoUrl.includes('.m3u8') ? 'hls' : 'mp4',
            isPtBr: catalogItem.audioStatus === 'pt-br-original' || isDubbed,
            isDubbed,
            quality: epObj.quality || '1080p',
            providerName: 'Acervo ZapiTV Séries',
            providerId: 'zapitv-series'
          });
        }
      } else if (catalogItem.verifiedStreams && catalogItem.verifiedStreams.length > 0) {
        const safeStreams = catalogItem.verifiedStreams.filter(s => 
          !s.url?.includes('Night_of_the_Living_Dead') && !s.url?.includes('Caminandes')
        );
        streams.push(...safeStreams.map(source => ({
          ...source, providerId: source.providerId || 'zapitv-catalog'
        })));
      } else if (catalogItem.videoUrl && !catalogItem.videoUrl.includes('Night_of_the_Living_Dead') && !catalogItem.videoUrl.includes('Caminandes')) {
        const directUrl = catalogItem.videoUrl;
        const isHls = directUrl.includes('.m3u8');
        const isMp4 = directUrl.includes('.mp4');
        if (isHls || isMp4) {
          const proxyUrl = directUrl;
          streams.push({
            name: `${catalogItem.title} - Stream Oficial`,
            title: `${catalogItem.title} (Stream Oficial)`,
            url: proxyUrl,
            sourceType: isHls ? 'hls' : 'mp4',
            isPtBr: catalogItem.audioStatus === 'pt-br-original' || catalogItem.audioStatus === 'pt-br-dubbed',
            isDubbed: catalogItem.audioStatus === 'pt-br-dubbed',
            quality: '1080p',
            providerName: 'Acervo ZapiTV Oficial',
            providerId: 'zapitv-catalog'
          });
        }
      }
    }

    // Se temos fontes locais verificadas (0ms), já ranqueia e emite imediatamente
    if (streams.length > 0) {
      const cleanLocal = streamValidator.filterCleanStreams(streams, targetTitle, originalTitle, alternateTitles, episode);
      const rankedLocal = sourceSelectionService.rankStreams(cleanLocal, {
        hasExternalPtSub: false,
        preferDubbed: true,
        identity: canonicalIdentityService.buildIdentity(openItem || catalogItem || {
          id: id.id || id.imdbId || String(id.tmdbId || ''),
          title: targetTitle,
          type: type === 'movie' ? ContentType.MOVIE : (type === 'anime' ? ContentType.ANIME : ContentType.SERIES),
          rating: 7.0,
          year: id.year || openItem?.year || catalogItem?.year || 0,
          originalTitle: id.originalTitle || openItem?.originalTitle || catalogItem?.originalTitle,
          image: openItem?.image || '',
          tmdbId: id.tmdbId ? String(id.tmdbId) : undefined,
          imdbId: imdbStr || id.imdbId,
          genres: openItem?.genres || [],
      alternateTitles,
      knownAliases: alternateTitles
        }, episode),
        cacheKey: `${effectiveCacheKey}_local`
      });
      if (rankedLocal.length > 0) {
        notifyProgressive(rankedLocal);
      }
    }

    const altIds: string[] = [];
    if (openItem?.imdbId && openItem.imdbId !== imdbStr && !altIds.includes(openItem.imdbId)) {
      altIds.push(openItem.imdbId);
    }
    if (catalogItem?.imdbId && catalogItem.imdbId !== imdbStr && !altIds.includes(catalogItem.imdbId)) {
      altIds.push(catalogItem.imdbId);
    }

    if (tmdbNum) {
      try {
        const resolved = await tmdbService.getImdbId(tmdbNum, type);
        if (resolved) {
          if (!imdbStr) {
            imdbStr = resolved;
          } else if (resolved !== imdbStr) {
            if (!altIds.includes(resolved)) altIds.push(resolved);
          }
        }
      } catch {
        // Ignora
      }
    }
    if (!imdbStr && rawTargetId.startsWith('tt')) {
      imdbStr = rawTargetId;
    }

    // Se temos IMDb mas não temos TMDB ID, resolve antecipadamente via TMDB respeitando o tipo
    if (!tmdbNum && imdbStr) {
      try {
        const found = await Promise.race([
          tmdbService.findByImdb(imdbStr, type),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 2500))
        ]);
        if (found?.tmdbId) {
          tmdbNum = String(found.tmdbId).replace(/^tmdb-?/i, '');
        }
      } catch {}
    }

    // Se ainda não temos TMDB ID, busca estrita por título no TMDB preservando tipo e ano
    if (!tmdbNum && targetTitle) {
      try {
        const searchResults = await Promise.race([
          tmdbService.searchMulti(targetTitle),
          new Promise<ContentItem[]>((resolve) => setTimeout(() => resolve([]), 2500))
        ]);
        if (searchResults && searchResults.length > 0) {
          const targetYear = id.year || openItem?.year || catalogItem?.year || 0;
          const normTarget = canonicalIdentityService.normalizeTitle(targetTitle);

          // 1. Filtra estritamente pelo tipo correto (Série vs Filme)
          const typeMatches = searchResults.filter(r => {
            const rIsMovie = r.type === ContentType.MOVIE || r.mediaFormat === 'movie';
            return type === 'movie' ? rIsMovie : !rIsMovie;
          });

          // 2. Compara título completo normalizado ou equivalência de todos os termos (NUNCA 1 palavra isolada)
          const validCandidates = typeMatches.filter(r => {
            const normTitle = canonicalIdentityService.normalizeTitle(r.title);
            const normOrig = r.originalTitle ? canonicalIdentityService.normalizeTitle(r.originalTitle) : '';
            const titleExact = normTitle === normTarget || normOrig === normTarget;
            if (!titleExact) {
              const tTokens = canonicalIdentityService.extractSignificantTokens(normTarget);
              const rTokens = canonicalIdentityService.extractSignificantTokens(normTitle);
              if (tTokens.length >= 2 && rTokens.length >= 2) {
                const allTokensMatch = tTokens.every(t => rTokens.includes(t)) && rTokens.every(t => tTokens.includes(t));
                if (!allTokensMatch) return false;
              } else {
                return false;
              }
            }
            // 3. Verifica ano de lançamento quando conhecido (diferença máxima de 1 ano)
            if (targetYear > 0 && r.year && r.year > 0 && Math.abs(r.year - targetYear) > 1) {
              return false;
            }
            return true;
          });

          // Se houver um candidato estritamente compatível, adota seus IDs
          const match = validCandidates[0];
          if (match) {
            if (match.tmdbId) {
              tmdbNum = String(match.tmdbId).replace(/^tmdb-?/i, '');
            } else if (match.id && !match.id.startsWith('open-') && !match.id.startsWith('local-')) {
              if (/^\d+$/.test(match.id)) {
                tmdbNum = match.id;
              }
            }
            if (match.imdbId && !imdbStr) {
              imdbStr = match.imdbId;
              if (!altIds.includes(match.imdbId)) altIds.push(match.imdbId);
            }
          } else {
            console.warn(`[ProviderRegistry] Busca de fallback por título '${targetTitle}' não encontrou resultado estritamente compatível com tipo='${type}' e ano=${targetYear}. Nenhuma correspondência forçada.`);
          }
        }
      } catch {
        // Ignora
      }
    }

    if (tmdbNum) {
      if (!altIds.includes(`tmdb:${tmdbNum}`)) altIds.push(`tmdb:${tmdbNum}`);
      if (!altIds.includes(tmdbNum)) altIds.push(tmdbNum);
      try {
        const moreAlt = await Promise.race([
          tmdbService.getAlternativeTitles(tmdbNum, type),
          new Promise<string[]>((resolve) => setTimeout(() => resolve([]), 2000))
        ]);
        for (const ma of moreAlt) {
          if (!alternateTitles.includes(ma)) alternateTitles.push(ma);
        }
      } catch {}
    }

    // Construir identidade canônica para validação estrita e consulta antecipada de legendas
    const itemTarget: ContentItem = openItem || {
      id: id.id || id.imdbId || String(id.tmdbId || ''),
      title: targetTitle,
      type: type === 'movie' ? ContentType.MOVIE : (type === 'anime' ? ContentType.ANIME : ContentType.SERIES),
      rating: 7.0,
      year: id.year || openItem?.year || catalogItem?.year || 0,
      originalTitle: id.originalTitle || openItem?.originalTitle || catalogItem?.originalTitle,
      image: openItem?.image || '',
      tmdbId: tmdbNum || (id.tmdbId ? String(id.tmdbId) : undefined),
      imdbId: imdbStr || id.imdbId,
      genres: openItem?.genres || [],
      alternateTitles,
      knownAliases: alternateTitles
    };

    const epCoords = episode && (type === 'series' || type === 'anime')
      ? resolveCanonicalEpisodeCoordinates(itemTarget, episode.season, episode.episode)
      : undefined;
    const enrichedEpisode = episode
      ? { ...episode, absoluteEpisode: epCoords?.absoluteNumber }
      : undefined;

    if (epCoords?.kitsuId && episode && (type === 'series' || type === 'anime')) {
      const kitsuSeasonEpId = `kitsu:${epCoords.kitsuId}:${episode.episode}`;
      if (!altIds.includes(kitsuSeasonEpId)) {
        altIds.unshift(kitsuSeasonEpId);
      }
    }

    const identity = canonicalIdentityService.buildIdentity(itemTarget, enrichedEpisode);

    const canonicalMediaType = (identity.canonicalId?.split(':')[0] as 'movie' | 'series' | 'anime') || type;
    const confirmedVersion = identity.canonicalId
      ? sourceContinuityStore.getConfirmedVersion({
          canonicalId: identity.canonicalId,
          mediaType: canonicalMediaType,
          season: episode?.season || 0,
          episode: episode?.episode || 0,
        })
      : null;

    // Small, bounded global hint; a database outage never blocks source discovery.
    const remembered = await Promise.race([
      getRememberedSources({
        canonicalId: identity.canonicalId || '',
        mediaType: canonicalMediaType,
        season: episode?.season || 0, episode: episode?.episode || 0,
      }),
      new Promise<Awaited<ReturnType<typeof getRememberedSources>>>(resolve => setTimeout(() => resolve([]), 400)),
    ]);

    // Consulta antecipada e paralela de legendas PT-BR enquanto os addons são consultados
    const ptSubPromise = Promise.race([
      subtitleService.hasPtBrSubtitles(itemTarget, episode?.season, episode?.episode),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1200))
    ]).catch(() => false);

    // 1. Consultar Provedores Stremio Add-on Habilitados em Paralelo (Protocolo Oficial Stremio v3)
    const stremioAddons = activeProviders.filter(p => p.type === 'stremio-addon' &&
      !['stremio-cinemeta', 'stremio-opensubtitles'].includes(p.id));
    const stremioType = type === 'movie' ? 'movie' : 'series';

    // Suporte canônico a Doctor Who Modern Continuity (Temporadas 14 e 15)
    const isDoctorWhoItem = seriesSeasonMappingService.isDoctorWho(itemTarget);
    let primaryId = imdbStr || tmdbNum || rawTargetId;
    let stremioId = episode && (type === 'series' || type === 'anime')
      ? `${primaryId}:${episode.season}:${episode.episode}`
      : primaryId;

    if (isDoctorWhoItem && episode && episode.season >= 14) {
      const prodSpecs = seriesSeasonMappingService.getProviderQuerySpecs(episode.season, episode.episode);
      if (prodSpecs.length > 0) {
        // Consulta primária com a identidade canônica da era 2024 (ex: tt30842880:1:1)
        stremioId = prodSpecs[0].stremioId;
        // Adiciona as demais especificações aos candidatos secundários
        for (let i = 1; i < prodSpecs.length; i++) {
          if (!altIds.includes(prodSpecs[i].stremioId)) {
            altIds.push(prodSpecs[i].stremioId);
          }
        }
      }
    }

    if (stremioId) {
      // Ordenação inteligente de provedores: prioridade oficial, PT-BR e score histórico de latência/estabilidade
      const sortedAddons = [...stremioAddons].sort((a, b) => {
        // Prioriza primeiro o provedor da última versão confirmada pelo usuário para continuidade imediata
        const confirmedA = confirmedVersion && confirmedVersion.providerId === a.id ? 1 : 0;
        const confirmedB = confirmedVersion && confirmedVersion.providerId === b.id ? 1 : 0;
        if (confirmedA !== confirmedB) return confirmedB - confirmedA;
        const memoryA = remembered.find(row => row.providerId === a.id)?.score || 0;
        const memoryB = remembered.find(row => row.providerId === b.id)?.score || 0;
        if (memoryA !== memoryB) return memoryB - memoryA;
        const scoreA = playbackOptimizerService.getProviderScore(a.id);
        const scoreB = playbackOptimizerService.getProviderScore(b.id);
        if (a.isPtBr !== b.isPtBr) return a.isPtBr ? -1 : 1;
        if (scoreA !== scoreB) return scoreB - scoreA;
        return (a.priority || 99) - (b.priority || 99);
      });

      mediaLoadingTracker.transition(rawTargetId, 'SEARCHING_SOURCES', {
        stremioId,
        stremioType,
        providerCount: sortedAddons.length
      });

      const executeAddon = async (addon: ProviderConfig): Promise<StremioStream[]> => {
        const startProviderTime = Date.now();
        let providerSuccess = false;
        let providerStreamCount = 0;
        let providerCamRejectedCount = 0;
        let providerError: string | undefined;
        let httpStatusCode: number | undefined;
        let retryAfterMs: number | undefined;
        let rawResponse: any = null;

        // Circuit breaker check (short-circuit em legacyBlocked ANTES de consumir sonda HALF_OPEN no scheduler!)
        const failureRecord = this.providerFailures.get(addon.id);
        const legacyBlocked = Boolean(failureRecord && failureRecord.cooldownUntil && Date.now() < failureRecord.cooldownUntil);
        if (legacyBlocked) {
          providerOutcomes.set(addon.id, 'SKIPPED');
          const detail: ProviderAttemptDetail = {
            providerId: addon.id,
            providerName: addon.name,
            durationMs: 0,
            outcome: 'SKIPPED',
            streamCount: 0,
            isTimeout: false,
            success: false,
            error: 'Provedor em cooldown temporário'
          };
          options?.onProviderResult?.(detail);
          return [];
        }
        const schedulerDecision = providerScheduler.checkGate(addon.id);
        if (!schedulerDecision.allowed) {
          providerOutcomes.set(addon.id, 'SKIPPED');
          const detail: ProviderAttemptDetail = {
            providerId: addon.id,
            providerName: addon.name,
            durationMs: 0,
            outcome: 'SKIPPED',
            streamCount: 0,
            isTimeout: false,
            success: false,
            error: schedulerDecision.reason === 'rate_limited'
              ? 'Provedor em pausa por rate-limit (HTTP 429)'
              : 'Circuit breaker aberto temporariamente'
          };
          options?.onProviderResult?.(detail);
          return [];
        }

        const isFireTv = tvPerformanceService.isFireTv();
        const addonTimeout = addon.id.includes('froststream')
          ? (isFireTv ? 8500 : 7000)
          : (isFireTv ? 6500 : 4500);

        try {
          const client = new StremioClient(addon.url);
          let primaryQueryId = stremioId;
          if (addon.id === 'fenixflix-animes' && type === 'anime' && !imdbStr && tmdbNum) {
            primaryQueryId = episode
              ? `tmdb:${tmdbNum}:${episode.season}:${episode.episode}`
              : `tmdb:${tmdbNum}`;
          }

          const hasMatchingStreams = (rawStreams: any[]): boolean => {
            if (!rawStreams || !Array.isArray(rawStreams) || rawStreams.length === 0) return false;
            for (const item of rawStreams) {
              const sTitle = (item.title || item.description || item.name || '').trim();
              const s = { ...item, title: sTitle };
              if (addon.id === 'fenixflix-animes' && /🐉\s*Malfoy/i.test(s.title || '')) continue;
              if (s.ytId || (s.url && (s.url.includes('youtube.com') || s.url.includes('youtu.be')))) continue;
              if (streamValidator.isStreamMatchingTargetTitle(s, targetTitle, originalTitle, alternateTitles, enrichedEpisode)) {
                const conf = sourceConfidenceEngine.evaluate(s, identity);
                if (conf.isMatch) {
                  return true;
                }
              }
            }
            return false;
          };

          const requestOpts = {
            signal: activeSignal,
            totalTimeoutMs: addonTimeout,
            preferProxy: addon.id.includes('froststream') || addon.id.includes('fenixflix'),
            allowDirectFallback: true
          };

          let res = await client.getStreams(stremioType, primaryQueryId, requestOpts).catch((err: any) => {
            providerError = err?.message || 'Falha na consulta primária';
            if (err && err.status) {
              httpStatusCode = err.status;
            }
            if (err && (err.retryAfterMs || err.retryAfter)) {
              retryAfterMs = typeof err.retryAfterMs === 'number'
                ? err.retryAfterMs
                : parseRetryAfterMs(String(err.retryAfter));
            }
            return null;
          });
          rawResponse = res;

          // Fallback para IDs secundários se o primeiro não retornou nada ou não correspondeu ao título solicitado
          const secondaryCandidates = (primaryQueryId === stremioId
            ? altIds
            : [stremioId, ...altIds.filter(a => a !== `tmdb:${tmdbNum}` && a !== tmdbNum)]).slice(0, 3);

          if ((!res || !res.streams || !hasMatchingStreams(res.streams)) && secondaryCandidates.length > 0 && !activeSignal?.aborted && !this.isCancelled(effectiveCacheKey)) {
            for (const altBase of secondaryCandidates) {
              const remainingBudget = addonTimeout - (Date.now() - startProviderTime);
              if (remainingBudget <= 0) {
                providerError = 'TIMEOUT: Orçamento total do provedor esgotado';
                break;
              }
              const altId = type === 'series' || type === 'anime'
                ? stremioEpisodeId(altBase, episode)
                : altBase;
              try {
                const altRes = await client.getStreams(stremioType, altId, {
                  signal: activeSignal,
                  totalTimeoutMs: Math.min(2500, remainingBudget),
                  preferProxy: addon.id.includes('froststream') || addon.id.includes('fenixflix'),
                  allowDirectFallback: true
                }).catch(() => null);
                if (altRes && Array.isArray(altRes.streams) && hasMatchingStreams(altRes.streams)) {
                  res = altRes;
                  rawResponse = altRes;
                  providerError = undefined;
                  httpStatusCode = undefined;
                  break;
                }
              } catch {}
            }
          }

          if ((!res || !res.streams || !hasMatchingStreams(res.streams)) && (type === 'anime' || type === 'series') && !activeSignal?.aborted && !this.isCancelled(effectiveCacheKey)) {
            const altType = stremioType === 'series' ? 'anime' : 'series';
            const supportsAltType = !addon.supportedMediaTypes || addon.supportedMediaTypes.length === 0 || addon.supportedMediaTypes.includes(altType);
            if (supportsAltType) {
              try {
                const altTypeRes = await client.getStreams(altType, stremioId, {
                  signal: activeSignal,
                  totalTimeoutMs: 2500,
                  preferProxy: addon.id.includes('froststream') || addon.id.includes('fenixflix'),
                  allowDirectFallback: true
                }).catch(() => null);
                if (altTypeRes && Array.isArray(altTypeRes.streams) && hasMatchingStreams(altTypeRes.streams)) {
                  res = altTypeRes;
                rawResponse = altTypeRes;
                }
              } catch {}
            }
          }

          if (res && Array.isArray(res.streams)) {
            const parsedStreams: StremioStream[] = [];
            for (const rawStream of res.streams) {
              const sTitle = (rawStream.title || rawStream.description || rawStream.name || '').trim();
              const s = { ...rawStream, title: sTitle };
              const sUrl = s.url || '';
              if (addon.id === 'fenixflix-animes' && /🐉\s*Malfoy/i.test(s.title || '')) continue;
              if (s.ytId || sUrl.includes('youtube.com') || sUrl.includes('youtu.be')) continue;
              
              const isHls = sUrl.includes('.m3u8') || s.sourceType === 'hls';
              const isDash = sUrl.includes('.mpd') || s.sourceType === 'dash';
              const isTorrent = Boolean(s.infoHash) || sUrl.includes('127.0.0.1:11470') || sUrl.includes('localhost:11470') || sUrl.includes('.torrent');
              const isDirectVideo = !isTorrent && (
                sUrl.includes('.mp4') || sUrl.includes('.webm') || sUrl.includes('.ogv') || sUrl.includes('.mkv') ||
                sUrl.includes('/api/proxy') || s.sourceType === 'mp4' || s.isDirectVideo === true ||
                Boolean(sUrl && (sUrl.startsWith('http://') || sUrl.startsWith('https://')) && !sUrl.includes('embed') && !sUrl.includes('iframe') && !sUrl.includes('.html'))
              );

              if (!isHls && !isDash && !isDirectVideo && !isTorrent) {
                continue;
              }

              if (sUrl.includes('embed') || sUrl.includes('iframe') || s.sourceType === ('embed' as any)) continue;

              const audioAnalysis = audioPreferenceService.analyzeAudio(s);
              const isDubbed = audioAnalysis.isDubbed;
              const isPtBr = audioAnalysis.isPtBr;

              if (isHls || isDash || isDirectVideo) {
                const candidate = addon.id === 'fenixflix-animes' && typeof window !== 'undefined' && window.location.protocol === 'https:'
                  ? sUrl.replace(/^http:/, 'https:') : sUrl;
                const url = directMediaUrl(candidate);
                if (!url) continue;
                parsedStreams.push({
                  ...s, url, providerName: addon.name, providerId: addon.id,
                  sourceType: isHls ? 'hls' : isDash ? 'dash' : 'mp4',
                  isDirectVideo: true,
                  ...(isDubbed ? { isDubbed: true } : {}),
                  ...(isPtBr ? { isPtBr: true } : {}),
                  behaviorHints: { ...(s.behaviorHints || {}), notWebReady: false }
                });
              } else if (isTorrent) {
                const engineOnline = await isLocalStremioEngineOnline();
                let streamQuality = s.quality;
                if (!streamQuality) {
                  const combinedText = `${s.name || ''} ${s.title || ''}`.toLowerCase();
                  if (combinedText.includes('2160p') || combinedText.includes('4k')) streamQuality = '2160p';
                  else if (combinedText.includes('1080p')) streamQuality = '1080p';
                  else if (combinedText.includes('720p')) streamQuality = '720p';
                  else if (combinedText.includes('480p')) streamQuality = '480p';
                }
                const engineUrl = s.url || `http://127.0.0.1:11470/${s.infoHash}/${s.fileIdx || 0}`;
                parsedStreams.push({
                  ...s,
                  url: engineUrl,
                  providerName: `${addon.name}${engineOnline ? '' : ' (Stremio)'}`,
                  providerId: addon.id,
                  sourceType: 'mp4',
                  isTorrent: true,
                  quality: streamQuality || '1080p',
                  ...(isDubbed ? { isDubbed: true } : {}),
                  ...(isPtBr ? { isPtBr: true } : {}),
                  behaviorHints: {
                    ...(s.behaviorHints || {}),
                    notWebReady: !engineOnline
                  }
                });
              }
            }

            if (parsedStreams.length > 0) {
              providerSuccess = true;
              providerStreamCount = parsedStreams.length;
              for (const ps of parsedStreams) {
                const qEval = evaluateSourceQualityEligibility(ps, {
                  targetTitle,
                  originalTitle,
                  mediaType: type
                });
                if (!qEval.eligible && (qEval.isProhibitedCam || qEval.isEmbeddedAd)) {
                  providerCamRejectedCount++;
                }
              }
              this.providerFailures.delete(addon.id);
              return parsedStreams;
            }
          }
        } catch (err: any) {
          providerError = err.message || 'Erro de comunicação';
          if (err && (err as any).status) {
            httpStatusCode = (err as any).status;
          }
        } finally {
          const duration = Date.now() - startProviderTime;
          const userAborted = Boolean(activeSignal?.aborted) ||
            this.isCancelled(effectiveCacheKey) ||
            providerError?.includes('cancelada pelo usuário') ||
            providerError?.includes('ABORTED') ||
            providerError?.includes('AbortError');

          let outcome: ProviderAttemptOutcome;
          let isTimeout = false;

          if (userAborted) {
            outcome = 'CANCELLED';
          } else if (
            providerError?.includes('TIMEOUT') ||
            (providerError && /timed? ?out/i.test(providerError))
          ) {
            outcome = 'TIMEOUT';
            isTimeout = true;
          } else if (httpStatusCode && httpStatusCode >= 400) {
            outcome = 'HTTP_FAILURE';
          } else if (providerError) {
            outcome = 'NETWORK_FAILURE';
          } else if (rawResponse && Array.isArray(rawResponse.streams)) {
            if (providerStreamCount > 0) {
              outcome = 'SUCCESS_WITH_STREAMS';
            } else {
              outcome = 'SUCCESS_EMPTY';
            }
          } else {
            outcome = 'INVALID_RESPONSE';
          }

          providerOutcomes.set(addon.id, outcome);

          // Resposta com 200 OK (com ou sem streams) ZERA as falhas e fecha o circuit breaker.
          // Cancelamento libera eventual sonda HALF_OPEN sem penalizar; falhas reais atualizam o breaker.
          if (userAborted) {
            providerScheduler.releaseHalfOpenProbe(addon.id);
          } else if (outcome === 'SUCCESS_WITH_STREAMS' || outcome === 'SUCCESS_EMPTY') {
            this.providerFailures.delete(addon.id);
            providerScheduler.recordSuccess(addon.id);
          } else if (httpStatusCode === 429 && !userAborted) {
            const effectiveCooldown = Math.max(5_000, Math.min(300_000, retryAfterMs || 30_000));
            const currentFailures = (this.providerFailures.get(addon.id)?.count || 0) + 1;
            this.providerFailures.set(addon.id, { count: currentFailures, cooldownUntil: Date.now() + effectiveCooldown });
            providerScheduler.recordRateLimit(addon.id, effectiveCooldown, providerError);
          } else if ((outcome === 'TIMEOUT' || outcome === 'NETWORK_FAILURE' || (httpStatusCode && httpStatusCode >= 500)) && !userAborted) {
            const currentFailures = (this.providerFailures.get(addon.id)?.count || 0) + 1;
            const cooldownUntil = currentFailures >= 4 ? Date.now() + 60000 : 0;
            this.providerFailures.set(addon.id, { count: currentFailures, cooldownUntil });
            const failureCat = classifyFailureCategory({
              httpStatus: httpStatusCode,
              message: providerError
            }).category;
            providerScheduler.recordFailure(addon.id, failureCat, providerError);
          } else {
            providerScheduler.releaseHalfOpenProbe(addon.id);
          }

          const providerQueryConcluded = outcome === 'SUCCESS_WITH_STREAMS' || outcome === 'SUCCESS_EMPTY';

          // Cancelamento voluntário pelo usuário JAMAIS penaliza a reputação do provedor!
          if (!userAborted && outcome !== 'CANCELLED') {
            playbackOptimizerService.recordProviderResult(addon.id, duration, providerQueryConcluded);
            mediaLoadingTracker.recordProviderAttempt(rawTargetId, {
              providerId: addon.id,
              providerName: addon.name,
              durationMs: duration,
              success: providerQueryConcluded,
              streamCount: providerStreamCount,
              error: providerError
            });
          }
          const attemptDetail: ProviderAttemptDetail = {
            providerId: addon.id,
            providerName: addon.name,
            durationMs: duration,
            outcome,
            streamCount: providerStreamCount,
            camRejectedCount: providerCamRejectedCount > 0 ? providerCamRejectedCount : undefined,
            httpStatus: httpStatusCode,
            isTimeout,
            success: providerQueryConcluded,
            error: providerError
          };
          options?.onProviderResult?.(attemptDetail);
          const prListeners = this.providerResultListeners.get(effectiveCacheKey);
          if (prListeners && prListeners.size > 0) {
            for (const cb of prListeners) {
              if (cb !== options?.onProviderResult) {
                try { cb(attemptDetail); } catch {}
              }
            }
          }
        }
        return [];
      };

      // Execução paralela com concorrência controlada (máx 8) e saída rápida inteligente
      const CONCURRENCY_LIMIT = 8;
      const collectedFromAddons: StremioStream[] = [];
      let activeIndex = 0;
      let stopSpawning = false;

      const runWorker = async () => {
        while (activeIndex < sortedAddons.length && !stopSpawning) {
          if (this.isCancelled(effectiveCacheKey) || activeSignal?.aborted) return;
          const currentIndex = activeIndex++;
          const addon = sortedAddons[currentIndex];
          const result = await executeAddon(addon);
          if (Array.isArray(result) && result.length > 0) {
            collectedFromAddons.push(...result);
            // Emite progresso em tempo real assim que novas fontes forem descobertas
            const combinedInterim = [...streams, ...collectedFromAddons];
            const cleanInterim = streamValidator.filterCleanStreams(combinedInterim, targetTitle, originalTitle, alternateTitles, enrichedEpisode)
              .filter(s => sourceConfidenceEngine.evaluate(s, identity).isMatch);
            if (cleanInterim.length > 0) {
              const engineOnline = localEngineCache.active;
              const hasWebReady = cleanInterim.some(s => (!s.isTorrent && !s.url?.includes('127.0.0.1:11470') && !s.url?.includes('localhost:11470')) || engineOnline);
              if (hasWebReady) {
                const rankedInterim = sourceSelectionService.rankStreams(cleanInterim, {
                  hasExternalPtSub: false,
                  preferDubbed: true,
                  identity,
                  bypassCache: true
                });
                notifyProgressive(prioritizeRememberedSources(rankedInterim, remembered, confirmedVersion));
              }
            }
            // Descoberta progressiva real (P0):
            // O primeiro stream reproduzível já foi emitido acima para início imediato do vídeo.
            // Os workers em segundo plano continuam ativos para formar uma fila de contingência segura.
            // Só interrompe novas requisições se já atingimos pelo menos 6 fontes tecnicamente prontas da mesma obra.
            if (!options?.isRetryAttempt) {
              const engineOnline = localEngineCache.active;
              const readySources = cleanInterim.filter(s => isSourceTechnicallyPlayable(s) && (!s.isTorrent || engineOnline));
              if (readySources.length >= 6) {
                stopSpawning = true;
              }
            }
          }
        }
      };

      // Give a known provider a short head start; then continue bounded parallel discovery.
      const workers: Promise<void>[] = [];
      if (sortedAddons.length > 0 && remembered.some(row => row.providerId === sortedAddons[0].id)) {
        workers.push(runWorker());
        await Promise.race([workers[0], new Promise<void>(resolve => setTimeout(resolve, 400))]);
      }
      workers.push(...Array.from(
        { length: Math.min(CONCURRENCY_LIMIT - workers.length, sortedAddons.length - workers.length) },
        () => runWorker()
      ));

      let timer: any = null;
      let interval: any = null;
      await Promise.race([
        Promise.all(workers).then(() => {
          // Workers concluídos normalmente
        }),
        new Promise<void>((resolve) => {
          interval = setInterval(() => {
            if (this.isCancelled(effectiveCacheKey) || activeSignal?.aborted) {
              if (interval) clearInterval(interval);
              resolve();
              return;
            }
            if (!options?.isRetryAttempt) {
              const engineOnline = localEngineCache.active;
              const cleanInterim = streamValidator.filterCleanStreams([...streams, ...collectedFromAddons], targetTitle, originalTitle, alternateTitles, enrichedEpisode)
                .filter(s => sourceConfidenceEngine.evaluate(s, identity).isMatch);
              const readySources = cleanInterim.filter(s => isSourceTechnicallyPlayable(s) && (!s.isTorrent || engineOnline));
              // Só encerra a espera antecipadamente se atingimos uma reserva robusta de pelo menos 6 fontes
              if (readySources.length >= 6) {
                if (interval) clearInterval(interval);
                timer = setTimeout(resolve, 300);
              }
            }
          }, 60);
        })
      ]);
      if (interval) clearInterval(interval);
      if (timer) clearTimeout(timer);

      // Se todos os provedores foram pulados por cooldown, reseta os circuit breakers imediatamente
      // para evitar indisponibilidade generalizada prolongada
      const allSkipped = sortedAddons.length > 0 && Array.from(providerOutcomes.values()).every(o => o === 'SKIPPED');
      if (allSkipped) {
        this.resetCircuitBreakers();
      }

      streams.push(...collectedFromAddons);
    }

    // 2. Fallback para Test Streams se explicitamente solicitado
    // Fontes de demonstração nunca participam da resolução de conteúdo publicado.

    // 3. Filtrar rigorosamente streams de domínios estacionados / ParkLogic / Embeds / YouTube e conteúdos trocados
    mediaLoadingTracker.transition(rawTargetId, 'VALIDATING_SOURCES', {
      rawStreamCount: streams.length
    });

    const cleanStreams = streamValidator.filterCleanStreams(streams, targetTitle, originalTitle, alternateTitles, enrichedEpisode).filter(s => {
      const conf = sourceConfidenceEngine.evaluate(s, identity);
      if (!conf.isMatch) return false;
      if (s.ytId) return false;
      const u = (s.url || '').toLowerCase();
      const t = (s.title || '').toLowerCase();
      // O catálogo do FenixFlix mistura Naruto clássico com Shippuden (Zeus)
      // e até outra série (Malfoy) sob o mesmo IMDb. A fonte Shinsu usa o
      // caminho explícito do clássico e entrega HLS com áudio AAC.
      if (imdbStr === 'tt0409591' && s.providerId === 'fenixflix-animes' &&
          !/🌪️\s*Hypex|💥\s*Figgs|🔋\s*Atlas|🚗\s*Arthur/i.test(s.title || '') &&
          !/\/naruto-classico-dublado\/\d+\.mp4\/index\.m3u8(?:\?|$)/i.test(s.url || '')) {
        return false;
      }
      if (typeof window !== 'undefined' && window.location.protocol === 'https:') {
        if (u.startsWith('http://')) return false;
        if (/localhost|127\.0\.0\.1|%5b%3a%3a1%5d|\[::1\]/.test(u)) return false;
      }
      if (!u.includes('.m3u8') && !u.includes('.mp4') && (u.includes('embedplay') || u.includes('playerflix') || u.includes('videasy') || u.includes('superflix'))) return false;

      // BLINDAGEM CONTRA SUBSTITUIÇÃO INDEVIDA POR CLÁSSICOS/MOCKS DE DOMÍNIO PÚBLICO OU BLENDER
      const isNightLivingDead = u.includes('night_of_the_living_dead') || t.includes('night of the living dead') || t.includes('noite dos mortos-vivos');
      if (isNightLivingDead && rawTargetId !== 'open-night-living-dead-1968' && id.imdbId !== 'tt0063350') {
        return false;
      }
      // BLOQUEIO TOTAL E IRRESTRITO DE QUALQUER FONTE DE CONTEÚDO BANIDO (BIG BUCK BUNNY, CAMINANDES, ETC.)
      if (bannedContentRegistry.isBannedStream(s)) {
        return false;
      }

      return true;
    });

    // 4. Aguardar o resultado da consulta antecipada de legendas PT-BR
    let hasExternalPtSub = false;
    try {
      hasExternalPtSub = await ptSubPromise;
    } catch {
      hasExternalPtSub = false;
    }

    // 3.1 Deduplicação inteligente preservando streams diferenciados por query ID (ex: ?id=A vs ?id=B) ou bingeGroup
    const seenStreamKeys = new Set<string>();
    const deduplicatedStreams: StremioStream[] = [];
    for (const s of cleanStreams) {
      const hashKey = s.infoHash ? `hash:${s.infoHash.toLowerCase()}:${s.fileIdx || 0}` : '';
      const urlBasis = s.url ? extractNonSecretUrlIdentityBasis(s.url) : '';
      const binge = String((s.behaviorHints as any)?.bingeGroup || '').toLowerCase();
      const urlKey = s.url
        ? (urlBasis.includes('<ephemeral>')
            ? `ephem:${s.providerId || ''}:${binge}:${(s.name || '').toLowerCase()}:${(s.title || '').toLowerCase()}:${s.url.trim().toLowerCase()}`
            : `url:${urlBasis || s.url.trim().toLowerCase().split('?')[0]}`)
        : '';
      const primaryKey = hashKey || urlKey;

      if (primaryKey) {
        if (seenStreamKeys.has(primaryKey)) {
          continue;
        }
        seenStreamKeys.add(primaryKey);
      }
      deduplicatedStreams.push(s);
    }

    mediaLoadingTracker.transition(rawTargetId, 'SELECTING_AUDIO', {
      cleanStreamsCount: deduplicatedStreams.length,
      hasExternalPtSub
    });

    // 5. Ordenar rigorosamente pela hierarquia inteligente (bypass do selectionCache em refresh/retry para nunca descartar tokens frescos!)
    const sorted = prioritizeRememberedSources(sourceSelectionService.rankStreams(deduplicatedStreams, {
      hasExternalPtSub,
      preferDubbed: true,
      identity,
      cacheKey: `${effectiveCacheKey}_hasPt${hasExternalPtSub}`,
      bypassCache: Boolean(options?.forceRefresh || options?.bypassNegativeCache || options?.isRetryAttempt)
    }), remembered, confirmedVersion);
    // O MP4 Arthur usa E-AC-3, que pode tocar sem som no navegador. O HLS
    // Shinsu do clássico contém AAC e deve ser tentado primeiro.
    if (imdbStr === 'tt0409591') {
      sorted.sort((a, b) =>
        Number(b.providerId === 'fenixflix-animes' && /\/naruto-classico-dublado\/\d+\.mp4\/index\.m3u8(?:\?|$)/i.test(b.url || '')) -
        Number(a.providerId === 'fenixflix-animes' && /\/naruto-classico-dublado\/\d+\.mp4\/index\.m3u8(?:\?|$)/i.test(a.url || ''))
      );
    }
    
    // 6. Enriquecer fontes validadas no MediaSourceValidationService (apenas top candidatos para evitar sobrecarga)
    const topCandidates = sorted.slice(0, 15);
    for (const s of topCandidates) {
      mediaSourceValidationService.validateSource(s, {
        mediaId: rawTargetId,
        mediaTitle: targetTitle,
        mediaType: type,
        season: episode?.season,
        episode: episode?.episode,
        canonicalIdentity: identity,
        hasExternalPtSub
      }).catch(() => {});
    }

    // Armazenar no cache positivo se encontrou fontes válidas, ou no cache negativo se vazio (Requisito 7)
    if (effectiveGen === this.cacheGeneration) {
      if (sorted.length > 0) {
        this.cache.set(effectiveCacheKey, { streams: sorted, timestamp: Date.now() });
        this.negativeCache.delete(effectiveCacheKey);
      } else {
        const isCancelledOp = this.isCancelled(effectiveCacheKey) || Boolean(activeSignal?.aborted);
        if (!isCancelledOp) {
          const hadTechnicalFailures = Array.from(providerOutcomes.values()).some(
            o => o === 'TIMEOUT' || o === 'NETWORK_FAILURE' || o === 'HTTP_FAILURE' ||
              o === 'INVALID_RESPONSE' || o === 'SKIPPED' || o === 'CANCELLED'
          );
          this.negativeCache.set(effectiveCacheKey, {
            timestamp: Date.now(),
            reason: hadTechnicalFailures ? 'Falha técnica temporária de infraestrutura' : 'Nenhuma fonte reproduzível encontrada',
            inconclusive: hadTechnicalFailures
          });
        }
      }
    }

    notifyProgressive(sorted);

    return sorted;
  }

  /**
   * Invalida o cache de fontes de uma obra ou limpa todo o cache.
   */
  public invalidateCache(target?: { id?: string; tmdbId?: string | number; imdbId?: string; title?: string }): void {
    if (!target) {
      this.clearCache();
      return;
    }
    const candidates = [
      target.id ? String(target.id) : '',
      target.imdbId ? String(target.imdbId) : '',
      target.tmdbId ? String(target.tmdbId) : '',
      target.title ? String(target.title).toLowerCase().trim() : ''
    ].filter(Boolean);

    for (const key of Array.from(this.cache.keys())) {
      const lowerKey = key.toLowerCase();
      if (candidates.some(c => lowerKey.includes(c.toLowerCase()))) {
        this.cache.delete(key);
      }
    }
    for (const key of Array.from(this.negativeCache.keys())) {
      const lowerKey = key.toLowerCase();
      if (candidates.some(c => lowerKey.includes(c.toLowerCase()))) {
        this.negativeCache.delete(key);
      }
    }
    sourceSelectionService.clearRankingCache();
  }

  /**
   * Limpa todos os caches de provedores e ranqueamento inteligente.
   */
  /**
   * Descoberta dinâmica sob demanda quando fontes falham durante a reprodução.
   * Executa busca limpa em todos os provedores elegíveis descartando URLs problemáticas.
   */
  public async discoverMoreSources(
    type: 'movie' | 'series' | 'anime',
    id: { tmdbId?: string | number; imdbId?: string; id?: string; title?: string; originalTitle?: string; year?: number },
    episode?: { season: number; episode: number },
    excludeUrls: string[] = []
  ): Promise<StremioStream[]> {
    const rawStreams = await this.resolveStreamsFresh(type, id, episode, undefined, undefined, {
      forceRefresh: true,
      bypassNegativeCache: true,
      isRetryAttempt: true
    });

    const excludeSet = new Set(excludeUrls.map(u => (u || '').toLowerCase().trim()));
    return rawStreams.filter(s => {
      const u = (s.url || '').toLowerCase().trim();
      return !excludeSet.has(u) && !isSourceTemporarilyProblematic(u);
    });
  }

  public clearCache(): void {
    this.cacheGeneration++;
    this.cache.clear();
    this.negativeCache.clear();
    this.pending.clear();
    this.progressiveListeners.clear();
    this.providerResultListeners.clear();
    sourceSelectionService.clearRankingCache();
  }
}

export const providerRegistry = new ProviderRegistryService();
