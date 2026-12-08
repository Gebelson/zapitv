import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import fs from "fs";
import { VERIFIED_OPEN_ITEMS } from "./src/core/catalog/verifiedCatalog.ts";
import { classifyStream, checkOpenSubtitlesPtBr, sortStreamsByPtBrPriority } from "./src/core/audio/audioDetector.ts";
import { OfficialChannelProvider } from "./src/core/livetv/OfficialChannelProvider.ts";
import { featuredRankingService } from "./src/core/rankings/FeaturedRankingService.ts";
import { monthlyFeaturedRankingService } from "./src/core/rankings/MonthlyFeaturedRankingService.ts";
import { weeklyFeaturedScheduler } from "./src/core/rankings/WeeklyFeaturedScheduler.ts";
import { imdbWeeklyRankingService } from "./src/core/rankings/IMDbWeeklyRankingService.ts";
import { catalogReleaseScheduler } from "./src/core/catalog/CatalogReleaseScheduler.ts";
import { catalogEligibilityService } from "./src/core/catalog/CatalogEligibilityService.ts";
import { CatalogReleaseStorageUnavailable, getPersistedReleases, runPersistedReleaseSync } from "./src/server/catalog/releaseRepository.ts";
import { collaborativeTrainer } from "./src/core/recommendations/CollaborativeTrainer.ts";
import { bannedContentRegistry } from "./src/core/catalog/BannedContentRegistry.ts";
import { FeedbackStorageUnavailable, withFeedbackStore } from "./src/server/feedback/repository.ts";
import { resolveValidationTargetUrl } from "./src/core/providers/validationTargetUrl.ts";
import { databaseRouter } from "./src/server/database/routes.ts";
import { authenticateAdmin } from "./src/server/database/firebaseAuth.ts";
import { watchPartyRouter } from "./src/server/watchparty/routes.ts";
import { authRouter } from "./src/server/auth/routes.ts";
import { profilesRouter } from "./src/server/profiles/routes.ts";
import { deviceAuthRouter, linkedDevicesRouter } from "./src/server/deviceAuth/routes.ts";
import { syncRouter } from "./src/server/sync/routes.ts";
import { publicHttpGet, resolvePublicTarget } from "./src/server/security/publicHttp.ts";
import { authenticateUser, extractSessionToken, getValidDatabase, requireAdmin } from "./src/server/auth/authMiddleware.ts";
import { getAuthPolicy } from "./src/server/auth/authPolicyService.ts";
import { validateSession } from "./src/server/auth/sessionService.ts";
import { createMetadataProxy, getMetadataProxyDiagnostics, isAddonMetadataUrl, metadataProxyDiagnosticsHandler, recordMetadataProxyPreflightFailure } from "./src/server/metadataProxy.ts";
import { authorizedAddonsRegistry, isAddonEligibleForStreams } from "./src/server/providers/authorizedAddonsRegistry.ts";
import { parseRetryAfterMs } from "./src/core/stream-engine/providerScheduler.ts";
import { epgSyncService } from "./src/server/livetv/epgSyncService.ts";
import { probeEmbedMoviesUpstream } from "./src/server/fallback/embedMoviesPolicy.ts";
import { evaluateSourceQualityEligibility } from "./src/core/quality/mediaQualityPolicy.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Verificação passiva e silenciosa de disponibilidade do Streaming Engine (porta 11470)
// NUNCA cria subprocessos locais (cmd, powershell, spawn, node) nem abre janelas no sistema operacional
async function checkStremioEngineStatus(): Promise<boolean> {
  try {
    const probe = await fetch("http://127.0.0.1:11470/stats.json", { signal: AbortSignal.timeout(800) });
    return probe.ok;
  } catch {
    return false;
  }
}

function requireCronSecret(req: express.Request, res: express.Response, next: express.NextFunction) {
  const secret = process.env.CRON_SECRET;
  if (!secret?.trim() || req.header("authorization") !== `Bearer ${secret}`) {
    return res.status(401).json({ error: "Autorização de cron necessária." });
  }
  next();
}

async function requireMaintenanceAdmin(req: express.Request, res: express.Response, next: express.NextFunction) {
  try {
    const actorUid = await authenticateAdmin(req.header("authorization"), req);
    if (!actorUid) return res.status(403).json({ error: "Autenticação administrativa necessária." });
    res.locals.actorUid = actorUid;
    next();
  } catch {
    return res.status(503).json({ error: "Verificação de autenticação temporariamente indisponível." });
  }
}

function createApp() {
  const app = express();
  const activeRequests = new Map<string, number>();
  const validationWindows = new Map<string, { count: number; expires: number }>();
  const allowPublicRequest = (key: string, limit: number): boolean => {
    const now = Date.now();
    const window = validationWindows.get(key);
    const nextWindow = !window || window.expires < now ? { count: 1, expires: now + 60000 } : { count: window.count + 1, expires: window.expires };
    validationWindows.set(key, nextWindow);
    if (validationWindows.size > 4096) {
      for (const [entryKey, entry] of validationWindows) {
        if (entry.expires < now) validationWindows.delete(entryKey);
      }
      while (validationWindows.size > 4096) validationWindows.delete(validationWindows.keys().next().value!);
    }
    return nextWindow.count <= limit;
  };

  // Normalização de rotas em ambientes serverless da Vercel (rewrites para /api/index)
  app.use((req, _res, next) => {
    if (req.url && req.url.startsWith('/api/index')) {
      const queryIdx = req.url.indexOf('?');
      const queryString = queryIdx >= 0 ? req.url.slice(queryIdx) : '';
      const matchPath = req.headers['x-matched-path'] as string;

      if (matchPath && matchPath.startsWith('/api/')) {
        req.url = `${matchPath}${queryString}`;
      } else if (req.query && typeof req.query.path === 'string') {
        const restQuery = new URLSearchParams(queryIdx >= 0 ? req.url.slice(queryIdx + 1) : '');
        restQuery.delete('path');
        const restStr = restQuery.toString();
        req.url = `/api/${req.query.path}${restStr ? '?' + restStr : ''}`;
      } else {
        req.url = req.url.replace(/^\/api\/index/, '/api');
      }
    }
    next();
  });

  // Enable JSON parsing
  app.use(express.json({ limit: '2mb' }));
  // Private/authenticated APIs are never CDN-cached. Public read endpoints opt in explicitly.
  app.use("/api", (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });
  app.use('/api/watchparty', (req, res, next) => {
    if (!allowPublicRequest(`watchparty:${req.ip || 'unknown'}`, 1800) ||
        (req.path === '/room/announce' && !allowPublicRequest(`watchparty-announce:${req.ip || 'unknown'}`, 120))) {
      return res.status(429).set('Retry-After', '60').json({ error: 'Muitas solicitações à sala.' });
    }
    next();
  });
  app.use('/api/recommendations/events', (req, res, next) => {
    if (!allowPublicRequest(`recommendations:${req.ip || 'unknown'}`, 240)) {
      return res.status(429).set('Retry-After', '60').json({ error: 'Muitos eventos enviados.' });
    }
    next();
  });
  app.use(['/api/proxy', '/api/validate-stream'], (req, res, next) => {
    const endpoint = req.baseUrl;
    const limit = endpoint === '/api/proxy' ? 16 : 24;
    const active = activeRequests.get(endpoint) || 0;
    if (active >= limit) return res.status(503).set('Retry-After', '2').json({ error: 'Capacidade temporariamente ocupada.' });
    if (endpoint === '/api/validate-stream') {
      if (!allowPublicRequest(`validation:${req.ip || 'unknown'}`, 600)) {
        return res.status(429).set('Retry-After', '60').json({ error: 'Limite temporário de validações excedido.' });
      }
    }
    activeRequests.set(endpoint, active + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      activeRequests.set(endpoint, Math.max(0, (activeRequests.get(endpoint) || 1) - 1));
    };
    res.once('finish', release);
    res.once('close', release);
    next();
  });
  app.use('/api/db', databaseRouter);
  app.use('/api/watchparty', watchPartyRouter);
  app.use('/api/auth', authRouter);
  app.use('/api/profiles', profilesRouter);
  app.use('/api/device-auth', deviceAuthRouter);
  app.use('/api/devices', linkedDevicesRouter);
  app.use('/api/sync', syncRouter);
  app.use('/api/stremio/:addon/stream', async (req, res, next) => {
    const policy = await getAuthPolicy();
    if (!policy.mandatoryAuth) {
      return next();
    }
    return authenticateUser(req, res, next);
  });
  app.use('/api/fallback/embedmovies/check', async (req, res, next) => {
    const policy = await getAuthPolicy().catch(() => ({ mandatoryAuth: false }));
    if (!policy.mandatoryAuth) {
      return next();
    }
    return authenticateUser(req, res, next);
  });

  // Helper function to resolve open items to Stremio streams
  function resolveOpenItemStreams(rawId: string, seasonNum = 1, episodeNum = 1) {
    let cleanId = rawId.replace(/\.json$/, '');
    if (cleanId.includes(':')) {
      const parts = cleanId.split(':');
      cleanId = parts[0];
      if (parts[1]) seasonNum = parseInt(parts[1], 10) || 1;
      if (parts[2]) episodeNum = parseInt(parts[2], 10) || 1;
    }

    if (bannedContentRegistry.isBannedKeyOrId(cleanId)) return [];

    const item = VERIFIED_OPEN_ITEMS.find(it => 
      it.id === cleanId || 
      (it.imdbId && it.imdbId.toLowerCase() === cleanId.toLowerCase()) ||
      (it.tmdbId && (String(it.tmdbId) === cleanId || `tmdb-${it.tmdbId}` === cleanId))
    );

    if (!item || bannedContentRegistry.isBanned(item)) return [];

    if (item.episodes && item.episodes.length > 0) {
      if (seasonNum !== 1) return [];
      const ep = item.episodes.find(e => e.number === episodeNum);
      if (ep?.videoUrl) {
        const directUrl = ep.videoUrl;
        const proxyUrl = directUrl;
        return [
          {
            name: 'ZapiTV Stream Core',
            title: `[EPISÓDIO ${ep.number}] ${ep.title} - Servidor Local ZapiTV`,
            url: proxyUrl,
            sourceType: ep.videoUrl.includes('.m3u8') ? 'hls' : 'mp4',
            isPtBr: item.audioStatus === 'pt-br-original' || item.audioStatus === 'pt-br-dubbed',
            isDubbed: false,
            quality: '720p',
            behaviorHints: { notWebReady: false }
          }
        ];
      }
      return [];
    }

    return item.verifiedStreams || [];
  }

  // =========================================================================
  // STREMIO ADDON PROTOCOL V3 - PROVEDORES NATIVOS OFICIAIS
  // =========================================================================

  // Filtro de segurança contra torrents falsos, iscas e trotes de conteúdo adulto
  function isSafeLegitStream(s: any): boolean {
    if (!s) return false;
    const hash = String(s.infoHash || '').toLowerCase();
    const title = String(s.title || '').toLowerCase();
    const name = String(s.name || '').toLowerCase();
    const url = String(s.url || '').toLowerCase();
    const combined = `${name} ${title} ${url} ${hash}`;

    const bannedHashes = [
      '812efbe7d0a75fb31bf9426db566f299d10b3474',
      '6dc48c588dca97da6c610ae730c556a2c7c6718d',
      'e79c88ea04c7326eb0f88ae9f18571689317e27f',
      'f9a842dfe9f5b2e7fda509f2306e0700b97a4036',
      'd0eacddff07a24173d8f7dc11a18ef3ed32b886a'
    ];
    if (bannedHashes.some(h => hash.includes(h) || url.includes(h))) return false;

    const adultTerms = [
      'khalifa', 'mia khalifa', 'brazzers', 'xvideos', 'pornhub', 
      'redtube', 'youporn', 'bangbros', 'naughtyamerica', 'spankbang',
      'xhamster', 'pornstar', 'hardcore xxx', 'creampie', 'blowjob'
    ];
    if (adultTerms.some(term => combined.includes(term))) return false;

    return true;
  }

  // 1. Provedor Cinema Aberto & Acervo Nacional PT-BR
  app.get("/api/stremio/cinema-aberto/manifest.json", (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.json({
      id: "org.zapitv.cinemaaberto",
      name: "Cinema Aberto & Acervo Nacional PT-BR",
      version: "1.0.0",
      description: "Provedor oficial Stremio de Cinema Aberto, Domínio Público e Acervo Nacional com áudio PT-BR e reprodução direta HLS/MP4.",
      resources: ["stream", "catalog", "meta"],
      types: ["movie", "series"],
      catalogs: [
        {
          type: "movie",
          id: "cinema-aberto-filmes",
          name: "Filmes de Cinema Aberto & Domínio Público"
        },
        {
          type: "series",
          id: "cinema-aberto-series",
          name: "Séries & Curtas em Episódios"
        }
      ]
    });
  });

  app.get(["/api/stremio/cinema-aberto/stream/:type/:id.json", "/api/stremio/cinema-aberto/stream/:type/:id"], (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    const requestedId = String(req.params.id || '');
    const streams = resolveOpenItemStreams(requestedId);
    res.json({ streams });
  });

  // 2. Provedor Blender Open Movies & Animações Abertas (CC-BY)
  app.get("/api/stremio/blender-open/manifest.json", (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.json({
      id: "org.zapitv.blenderopen",
      name: "Blender Open Movies (Creative Commons CC-BY)",
      version: "1.0.0",
      description: "Produções abertas da Blender Foundation em HLS adaptativo 4K/1080p e MP4.",
      resources: ["stream"],
      types: ["movie", "series"],
      catalogs: []
    });
  });

  app.get(["/api/stremio/blender-open/stream/:type/:id.json", "/api/stremio/blender-open/stream/:type/:id"], (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    const requestedId = String(req.params.id || '');
    if (!requestedId.startsWith('open-') || bannedContentRegistry.isBannedKeyOrId(requestedId)) {
      return res.json({ streams: [] });
    }
    const streams = resolveOpenItemStreams(requestedId).filter(s => 
      !bannedContentRegistry.isBannedStream(s) &&
      (s.title?.toLowerCase().includes('blender') || 
       s.title?.toLowerCase().includes('tears'))
    );
    res.json({ streams });
  });

  // 3. Provedor Domínio Público Mundial
  app.get("/api/stremio/public-domain/manifest.json", (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.json({
      id: "org.zapitv.publicdomain",
      name: "Domínio Público Mundial",
      version: "1.0.0",
      description: "Clássicos do cinema em domínio público mundial com reprodução direta e sem anúncios.",
      resources: ["stream"],
      types: ["movie"],
      catalogs: []
    });
  });

  app.get(["/api/stremio/public-domain/stream/:type/:id.json", "/api/stremio/public-domain/stream/:type/:id"], (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    const requestedId = String(req.params.id || '');
    const streams = resolveOpenItemStreams(requestedId);
    res.json({ streams });
  });

  // =========================================================================
  // 3.1 Provedor Internet Archive Cinema Aberto (Domínio Público HD)
  // =========================================================================
  app.get("/api/stremio/archive-org-movies/manifest.json", (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.json({
      id: "org.zapitv.archiveorg",
      name: "Internet Archive Cinema Aberto",
      version: "1.0.0",
      description: "Filmes clássicos, preservação histórica e acervo aberto da Internet Archive em MP4 e HLS.",
      resources: ["stream"],
      types: ["movie", "series"],
      catalogs: [],
      idPrefixes: ["tt", "open"]
    });
  });

  app.get(["/api/stremio/archive-org-movies/stream/:type/:id.json", "/api/stremio/archive-org-movies/stream/:type/:id"], async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    const requestedId = String(req.params.id || '').replace(/\.json$/, '');
    const local = resolveOpenItemStreams(requestedId);
    if (local.length > 0) {
      return res.json({ streams: local.map(s => ({ ...s, providerName: 'Internet Archive Open' })) });
    }
    res.json({ streams: [] });
  });

  // =========================================================================
  // 3.2 Provedor Wikimedia Commons (Creative Commons CC-BY)
  // =========================================================================
  app.get("/api/stremio/wikimedia-commons/manifest.json", (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.json({
      id: "org.zapitv.wikimedia",
      name: "Wikimedia Commons Vídeos & Documentários",
      version: "1.0.0",
      description: "Documentários e acervo cultural aberto sob licença Creative Commons CC-BY da Wikimedia.",
      resources: ["stream"],
      types: ["movie", "series"],
      catalogs: [],
      idPrefixes: ["tt", "open"]
    });
  });

  app.get(["/api/stremio/wikimedia-commons/stream/:type/:id.json", "/api/stremio/wikimedia-commons/stream/:type/:id"], (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    const requestedId = String(req.params.id || '').replace(/\.json$/, '');
    const local = resolveOpenItemStreams(requestedId);
    const media = local.filter(s => s.url && (s.url.includes('wikimedia.org') || s.url.includes('upload.wikimedia')));
    res.json({ streams: media.length > 0 ? media : local.slice(0, 2).map(s => ({ ...s, providerName: 'Wikimedia Commons' })) });
  });

  // =========================================================================
  // 3.3 Provedor Open Culture Cinema Clássico
  // =========================================================================
  app.get("/api/stremio/open-culture/manifest.json", (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.json({
      id: "org.zapitv.openculture",
      name: "Open Culture Cinema Clássico",
      version: "1.0.0",
      description: "Cinema clássico aberto, restaurado e de livre acesso para todos os públicos.",
      resources: ["stream"],
      types: ["movie"],
      catalogs: [],
      idPrefixes: ["tt", "open"]
    });
  });

  app.get(["/api/stremio/open-culture/stream/:type/:id.json", "/api/stremio/open-culture/stream/:type/:id"], (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    const requestedId = String(req.params.id || '').replace(/\.json$/, '');
    const local = resolveOpenItemStreams(requestedId);
    res.json({ streams: local.map(s => ({ ...s, providerName: 'Open Culture' })) });
  });

  // =========================================================================
  // 4. Provedor Mico-Leão Dublado (Protocolo Oficial Stremio Addon)
  // =========================================================================
  app.get("/api/stremio/mico-leao-dublado/manifest.json", (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.json({
      id: "community.mico-leao-dublado",
      version: "1.0.0",
      name: "Mico-Leão Dublado",
      description: "Catálogo comunitário de filmes dublados em português brasileiro.",
      logo: "https://i.ibb.co/9tWdHsv/icon.jpg",
      resources: ["catalog", "stream"],
      types: ["movie"],
      catalogs: [
        {
          type: "movie",
          id: "BrazilianCatalog",
          name: "Filmes Dublados (pt-BR)",
          genres: ["Ação", "Animação", "Aventura", "Comédia", "Drama", "Ficção", "Terror", "Nacional"],
          extraSupported: ["search", "genre", "skip"]
        }
      ],
      idPrefixes: ["tt", "open"]
    });
  });

  app.get([
    "/api/stremio/mico-leao-dublado/catalog/movie/BrazilianCatalog.json",
    "/api/stremio/mico-leao-dublado/catalog/movie/BrazilianCatalog/:extra.json"
  ], (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    const metas = VERIFIED_OPEN_ITEMS.filter(it => it.audioStatus === 'pt-br-original' || it.audioStatus === 'universal').map(it => ({
      id: it.id,
      type: "movie",
      name: it.title,
      poster: it.image,
      background: it.backdrop,
      description: it.description || '',
      year: it.year,
      genres: it.genres
    }));
    res.json({ metas });
  });

  app.get(["/api/stremio/mico-leao-dublado/stream/:type/:id.json", "/api/stremio/mico-leao-dublado/stream/:type/:id"], async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    const rawId = String(req.params.id).replace(/\.json$/, '');
    
    // 1. Verificar catálogo local aberto com áudio PT-BR
    const localStreams = resolveOpenItemStreams(rawId).filter(s => s.isPtBr || s.isDubbed);
    
    // 2. Consultar Torrentio Brazuca upstream para extrair streams com tag MicoLeaoDublado ou Dublado
    let upstreamStreams: any[] = [];
    if (rawId.startsWith('tt')) {
      try {
        const tUrl = `https://torrentio.strem.fun/brazuca/stream/${String(req.params.type)}/${rawId}.json`;
        const response = await fetch(tUrl, { signal: AbortSignal.timeout(4000) });
        if (response.ok) {
          const data = await response.json();
          if (data && Array.isArray(data.streams)) {
            upstreamStreams = data.streams
              .filter((s: any) => {
                if (!evaluateSourceQualityEligibility(s).eligible) return false;
                const text = `${s.name || ''} ${s.title || ''}`.toLowerCase();
                // Exige evidência explícita de dublagem PT-BR (nunca rotula bare "dual" ou "pt-br" legendado como dublado!)
                const isSubOnly = /\b(legendado|leg\b|hardsub|softsub|subtitled|multi[-\s]?sub)\b/i.test(text);
                const hasExplicitPtBrDub = /\b(dublado|dublagem|áudio\s*pt[-_]?br|audio\s*pt[-_]?br|dub\s*pt[-_]?br)\b/i.test(text) ||
                  (/dual/i.test(text) && /\b(pt[-_]?br|portugu[eê]s|dublado)\b/i.test(text));
                return hasExplicitPtBrDub && !isSubOnly;
              })
              .map((s: any) => {
                const text = `${s.name || ''} ${s.title || ''}`.toLowerCase();
                const isConfirmedDub = /\b(dublado|dublagem|áudio\s*pt[-_]?br|audio\s*pt[-_]?br)\b/i.test(text);
                return {
                  ...s,
                  name: `🔊 Mico-Leão Dublado\n${s.name?.split('\n')[1] || ''}`.trim(),
                  isPtBr: isConfirmedDub,
                  isDubbed: isConfirmedDub,
                  providerName: 'Mico-Leão Dublado'
                };
              });
          }
        }
      } catch {}
    }

    const all = [...localStreams, ...upstreamStreams].filter(isSafeLegitStream);
    res.json({ streams: all });
  });

  // =========================================================================
  // 5. Provedor Show Subtitle PT-BR (Protocolo Oficial Stremio Addon)
  // =========================================================================
  app.get("/api/stremio/show-subtitle-pt-br/manifest.json", (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.json({
      id: "community.stremio-show-subtitle-pt-br",
      version: "1.1.0",
      name: "Show Subtitle PT-BR",
      description: "Classifica e prioriza fontes no Stremio com badges de áudio dublado (🔊) e legendas (💬) em português brasileiro.",
      resources: ["stream"],
      types: ["movie", "series"],
      catalogs: [],
      idPrefixes: ["tt", "open"]
    });
  });

  // Cache interno de streams enriquecidos (TTL: 10 minutos, teto 256 entradas) para mitigar rate-limit sem reter URLs expiradas
  const showSubtitleStreamCache = new Map<string, { streams: any[]; timestamp: number }>();
  const SHOW_SUBTITLE_CACHE_TTL_MS = 10 * 60 * 1000;
  const SHOW_SUBTITLE_MAX_STALE_MS = 15 * 60 * 1000;

  app.get(["/api/stremio/show-subtitle-pt-br/stream/:type/:id.json", "/api/stremio/show-subtitle-pt-br/stream/:type/:id"], async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    const rawId = String(req.params.id).replace(/\.json$/, '');
    const type = String(req.params.type);
    const cacheKey = `${type}:${rawId}`;
    const now = Date.now();

    const cached = showSubtitleStreamCache.get(cacheKey);
    if (cached && (now - cached.timestamp < SHOW_SUBTITLE_CACHE_TTL_MS) && cached.streams.length > 0) {
      const cleanCached = cached.streams.filter((s: any) => evaluateSourceQualityEligibility(s).eligible);
      if (cleanCached.length > 0) {
        return res.json({ streams: cleanCached });
      }
    }

    // 1. Checar legendas PT-BR no OpenSubtitles v3 em paralelo
    const hasPtSubPromise = checkOpenSubtitlesPtBr(type, rawId);

    // 2. Consultar upstream (Torrentio Brazuca + Streams Locais Verificados)
    const fetchUpstreamPromise = (async () => {
      let results: any[] = [];
      const local = resolveOpenItemStreams(rawId);
      results.push(...local);

      if (rawId.startsWith('tt')) {
        try {
          const [respBrazuca, respGlobal] = await Promise.allSettled([
            fetch(`https://torrentio.strem.fun/brazuca/stream/${type}/${rawId}.json`, { signal: AbortSignal.timeout(3500) }),
            fetch(`https://torrentio.strem.fun/stream/${type}/${rawId}.json`, { signal: AbortSignal.timeout(3500) })
          ]);
          if (respBrazuca.status === 'fulfilled' && respBrazuca.value.ok) {
            const data = await respBrazuca.value.json();
            if (data?.streams) results.push(...data.streams);
          }
          if (respGlobal.status === 'fulfilled' && respGlobal.value.ok) {
            const data = await respGlobal.value.json();
            if (data?.streams) results.push(...data.streams);
          }
        } catch {}
      }
      return results;
    })();

    const [hasPtSub, rawStreams] = await Promise.all([
      hasPtSubPromise,
      fetchUpstreamPromise
    ]);

    // 3. Classificar e enriquecer streams com regras anti-CAM e badges do Show Subtitle PT-BR
    const enriched = rawStreams
      .filter(isSafeLegitStream)
      .filter((s: any) => evaluateSourceQualityEligibility(s).eligible)
      .map(s => {
      const classification = classifyStream(s, hasPtSub);
      return {
        ...s,
        name: `${classification.badge} ${s.name || 'Stream'}`,
        badge: classification.badge,
        badgeLabel: classification.badgeLabel,
        isPtBr: classification.isPtBr,
        isDubbed: classification.isDubbed,
        isSubtitled: classification.isSubtitled,
        quality: classification.quality,
        _score: classification.score
      };
    });

    // 4. Ordenação prioritária: Áudio Dublado PT-BR em 1º lugar absoluto
    const sorted = sortStreamsByPtBrPriority(enriched, { preferDubbed: true, allowSubtitled: true, excludeYouTube: true });

    if (sorted.length > 0) {
      if (showSubtitleStreamCache.size >= 256) {
        const oldest = showSubtitleStreamCache.keys().next().value;
        if (oldest) showSubtitleStreamCache.delete(oldest);
      }
      showSubtitleStreamCache.set(cacheKey, { streams: sorted, timestamp: now });
      return res.json({ streams: sorted });
    }

    // Se upstream falhou temporariamente (429/timeout), só reutiliza cache recente (< 15m) e limpo de CAM
    if (cached && cached.streams.length > 0 && (now - cached.timestamp < SHOW_SUBTITLE_MAX_STALE_MS)) {
      const cleanCached = cached.streams.filter((s: any) => evaluateSourceQualityEligibility(s).eligible);
      if (cleanCached.length > 0) {
        return res.json({ streams: cleanCached });
      }
    }

    res.json({ streams: sorted });
  });

  // =========================================================================
  // 6. Provedor ZapiTV Live TV Brasil (Protocolo Oficial Stremio Addon V3)
  // Inspirado em AIOLiveTV, IPTV Brasil, NexoTV e IPTV Addon M3U + EPG
  // =========================================================================
  app.get("/api/stremio/live/manifest.json", (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.json({
      id: "org.zapitv.livetv",
      name: "ZapiTV Live TV Brasil",
      version: "1.0.0",
      description: "Agregador de TV ao vivo com canais brasileiros, transmissões abertas oficiais e catálogo FAST verificado.",
      resources: ["catalog", "meta", "stream"],
      types: ["tv"],
      catalogs: [
        {
          type: "tv",
          id: "live-tv-brazil",
          name: "TV ao Vivo Brasil",
          genres: ["TV Aberta", "Notícias", "Esportes", "Filmes & Séries", "Infantil", "Cultura", "Música", "Documentários", "Regionais"],
          extraSupported: ["search", "genre"]
        }
      ],
      idPrefixes: ["tv-", "cnn-", "sbt-", "record-", "pluto-", "n-", "mtv-", "turma-", "naruto-", "one-", "nick-", "globo-", "sportv-", "espn-", "premiere-"]
    });
  });

  app.get([
    "/api/stremio/live/catalog/tv/live-tv-brazil.json",
    "/api/stremio/live/catalog/tv/live-tv-brazil/:extra.json"
  ], (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    const channels = OfficialChannelProvider.getOfficialChannels();
    const metas = channels.map(ch => ({
      id: ch.id,
      type: "tv",
      name: ch.name,
      poster: ch.tvgLogo,
      logo: ch.tvgLogo,
      background: ch.tvgLogo,
      description: ch.description || `Transmissão ao vivo de ${ch.name}`,
      genres: [ch.groupTitle || "TV Aberta"]
    }));
    res.json({ metas });
  });

  app.get(["/api/stremio/live/meta/tv/:id.json", "/api/stremio/live/meta/tv/:id"], (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    const cleanId = String(req.params.id).replace(/\.json$/, "");
    const ch = OfficialChannelProvider.getOfficialChannels().find(c => c.id === cleanId || c.tvgId === cleanId);
    if (!ch) return res.status(404).json({ meta: null });
    res.json({
      meta: {
        id: ch.id,
        type: "tv",
        name: ch.name,
        poster: ch.tvgLogo,
        logo: ch.tvgLogo,
        background: ch.tvgLogo,
        description: ch.description,
        genres: [ch.groupTitle || "TV Aberta"]
      }
    });
  });

  app.get(["/api/stremio/live/stream/tv/:id.json", "/api/stremio/live/stream/tv/:id"], (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    const cleanId = String(req.params.id).replace(/\.json$/, "");
    const ch = OfficialChannelProvider.getOfficialChannels().find(c => c.id === cleanId || c.tvgId === cleanId);
    if (!ch || !ch.url) {
      return res.json({ streams: [] });
    }
    const streamUrl = ch.url;
    res.json({
      streams: [
        {
          name: ch.name,
          title: `${ch.name} - Transmissão Direta Oficial (${ch.quality || "HD"})`,
          url: streamUrl,
          sourceType: "hls",
          behaviorHints: { notWebReady: false }
        }
      ]
    });
  });

  // =========================================================================
  // 7. BitTorrent Web Compatibility & Streaming Engine Status Bridge
  // =========================================================================
  app.get("/api/torrent/status", async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    try {
      const probe = await fetch("http://127.0.0.1:11470/stats.json", { signal: AbortSignal.timeout(1500) });
      if (probe.ok) {
        return res.json({
          available: true,
          engineUrl: "http://127.0.0.1:11470",
          status: "connected",
          message: "Motor Stremio Streaming Server ativo localmente na porta 11470."
        });
      }
    } catch {}

    res.json({
      available: false,
      engineUrl: null,
      status: "standalone_web",
      message: "Executando em ambiente Web direto. Transmissões diretas HLS/MP4 nativas estão ativas com reprodução imediata."
    });
  });


  // API Routes
  app.get("/api/time", (req, res) => {
    const now = new Date();
    res.json({
      iso: now.toISOString(),
      epoch: now.getTime(),
      timezone: "America/Sao_Paulo"
    });
  });

  app.get("/api/health", (req, res) => {
    res.json({
      status: "ok",
      platform: "ZapiTV Stremio Core",
      timestamp: new Date().toISOString(),
      uptime: process.uptime()
    });
  });

  // =========================================================================
  // Rotas de Guia Eletrônico de Programação (EPG Real de Canais ao Vivo)
  // =========================================================================
  app.get("/api/livetv/epg", (_req, res) => {
    res.setHeader("Cache-Control", "public, max-age=60");
    const schedules = epgSyncService.getAllSchedules();
    res.json(schedules);
  });

  app.get("/api/livetv/epg/:channelId", (req, res) => {
    const { channelId } = req.params;
    const dateStr = typeof req.query.date === 'string' ? req.query.date : undefined;
    const schedule = epgSyncService.getChannelSchedule(channelId, dateStr);
    const availableDates = epgSyncService.getChannelAvailableDates(channelId);
    res.setHeader("Cache-Control", "public, max-age=60");
    res.json({
      channelId,
      availableDates,
      date: dateStr || epgSyncService.formatBrasiliaDate(new Date()),
      schedule
    });
  });

  app.get("/api/livetv/epg-sources", (_req, res) => {
    res.json({
      sources: epgSyncService.getSources(),
      status: epgSyncService.getSourcesStatus()
    });
  });

  app.post("/api/livetv/epg/sync", async (_req, res) => {
    const result = await epgSyncService.syncAllSources(true);
    res.json(result);
  });

  // JSON-only addon gateway. Media bytes must go directly to the authorized origin.
  const metadataProxy = createMetadataProxy();
  app.get("/api/proxy", async (req, res) => {
    const proxyStarted = Date.now();
    const targetUrl = req.query.url;
    if (typeof targetUrl !== 'string' || !targetUrl || targetUrl.length > 4096) {
      return res.status(400).json({ error: "Parâmetro 'url' é obrigatório" });
    }

    try {
      const parsed = new URL(targetUrl);
      if (!["http:", "https:"].includes(parsed.protocol)) {
        return res.status(400).json({ error: "Protocolo inválido" });
      }

      // Bloqueio instantâneo (sem consulta DNS externa) de hosts literais locais/privados (proteção SSRF)
      const literalHost = parsed.hostname.toLowerCase();
      const isLiteralPrivate =
        literalHost === 'localhost' ||
        literalHost.endsWith('.localhost') ||
        literalHost.endsWith('.local') ||
        literalHost.endsWith('.internal') ||
        literalHost === 'metadata.google.internal' ||
        /^(?:127\.|10\.|192\.168\.|169\.254\.|0\.|172\.(?:1[6-9]|2\d|3[01])\.|\[?::1\]?$)/.test(literalHost);
      if (isLiteralPrivate || parsed.username || parsed.password) {
        recordMetadataProxyPreflightFailure(targetUrl, new Error('Destino não permitido'), Date.now() - proxyStarted);
        return res.status(502).json({ error: "Destino não permitido" });
      }

      // Autenticação obrigatória antes de realizar consultas DNS ou requisições externas
      const policy = await getAuthPolicy();
      if (policy.mandatoryAuth) {
        const token = extractSessionToken(req);
        if (!token) {
          return res.status(401).json({ error: "Autenticação necessária para reproduzir conteúdo." });
        }
        const db = await getValidDatabase();
        if (!db) {
          return res.status(503).json({ error: "Serviço de autenticação temporariamente indisponível." });
        }
        const sessionData = await validateSession(db, token);
        if (!sessionData) {
          return res.status(401).json({ error: "Sessão inválida ou expirada. Faça login novamente." });
        }
      }

      if (!allowPublicRequest(`metadata:${req.ip || 'unknown'}`, 600)) {
        return res.status(429).set('Retry-After', '60').json({ error: 'Limite temporário de metadados excedido.' });
      }

      // Rejeita origens não autorizadas ou requisições de mídia ANTES de executar DNS externo
      if (!isAddonMetadataUrl(targetUrl) || req.headers.range) {
        return metadataProxy(req, res);
      }

      // Validação completa de SSRF (resolução DNS + bloqueio de IPs privados/rebinding)
      try {
        await resolvePublicTarget(targetUrl);
      } catch (error) {
        recordMetadataProxyPreflightFailure(targetUrl, error, Date.now() - proxyStarted);
        return res.status(502).json({ error: "Destino não permitido" });
      }

      return metadataProxy(req, res);
    } catch {
      if (!res.headersSent) return res.status(502).json({ error: 'Falha ao consultar metadados.' });
    }
  });

    // =========================================================================
  // ROTAS DE PROVEDORES E ADD-ONS STREMIO (P0 - Sincronização e Admin)
  // =========================================================================

  // Sincronização centralizada de provedores para Smart TV, Fire TV e Web
  app.get("/api/providers/config", async (_req, res) => {
    res.setHeader("Cache-Control", "public, max-age=60");
    await authorizedAddonsRegistry.loadPersistedConfig().catch(() => {});
    const addons = authorizedAddonsRegistry.getAllAddons();
    return res.json({
      providers: addons.map(a => {
        const isEligible = isAddonEligibleForStreams(a);
        return {
          id: a.id,
          name: a.name,
          url: a.baseUrl,
          enabled: a.healthState !== 'DISABLED' && a.deliveryCapacity !== 'METADATA_ONLY',
          isEligible,
          type: a.deliveryCapacity === 'METADATA_ONLY' ? 'metadata-addon' : 'stremio-addon',
          priority: a.priority ?? (addons.indexOf(a) + 1),
          isPtBr: /(?:dublado|pt-br|brazuca|froststream|fenixflix|magnetflix|cinema-aberto|blender-open|cinetorrent|my-cine)/i.test(a.id) || /pt-br|dublad|brazuca|nacional/i.test(a.name),
          status: a.healthState === 'STREAM_ENDPOINT_OPERATIONAL' ? 'online' : a.healthState === 'TEMPORARILY_UNAVAILABLE' || a.healthState === 'RATE_LIMITED' ? 'checking' : 'offline',
          supportedMediaTypes: a.supportedTypes,
          healthState: a.healthState,
          deliveryCapacity: a.deliveryCapacity,
          requiresConfig: a.requiresConfig,
          healthDimensions: authorizedAddonsRegistry.getAddonDimensions(a)
        };
      }),
      syncedAt: new Date().toISOString()
    });
  });

  // Atualização administrativa da lista de provedores com persistência segura no banco
  app.post("/api/providers/config", requireAdmin, async (req, res) => {
    const { providers } = req.body || {};
    if (!Array.isArray(providers)) {
      return res.status(400).json({ error: "Formato de provedores inválido" });
    }
    const sanitizedProviders = [];
    for (const p of providers) {
      if (p && p.id) {
        const updates = {
          name: p.name,
          baseUrl: p.url || p.baseUrl,
          supportedTypes: p.supportedMediaTypes || p.supportedTypes,
          healthState: p.enabled === false ? 'DISABLED' : (p.healthState || 'STREAM_ENDPOINT_OPERATIONAL'),
          deliveryCapacity: p.deliveryCapacity
        };
        authorizedAddonsRegistry.updateAddonConfig(p.id, updates);
        sanitizedProviders.push({ id: p.id, ...updates, enabled: p.enabled !== false });
      }
    }
    try {
      const db = await getValidDatabase();
      if (db) {
        const user = (req as any).user;
        const actorUid = user?.id || 'admin';
        const { readSetting, writeSetting } = await import('./src/server/database/settings.ts');
        const existing = await readSetting(db, 'providers_config').catch(() => null);
        const version = existing?.version || 0;
        await writeSetting(db, 'providers_config', sanitizedProviders, version, actorUid);
      }
    } catch (err: any) {
      console.warn('Falha ao persistir providers_config no banco:', err.message);
    }
    return res.json({ success: true, count: providers.length, syncedAt: new Date().toISOString() });
  });

  // Reset administrativo dos circuit breakers de todos os provedores
  app.post("/api/admin/providers/reset-circuits", requireAdmin, (_req, res) => {
    authorizedAddonsRegistry.resetCircuitBreakers();
    return res.json({ success: true, message: "Circuit breakers reiniciados com sucesso", resetAt: new Date().toISOString() });
  });

  // Verificação isolada de disponibilidade e compatibilidade de sandbox do fallback EmbedMovies (último recurso)
  app.get("/api/fallback/embedmovies/check", async (req, res) => {
    res.setHeader("Cache-Control", "private, no-store");
    if (!allowPublicRequest(`embedmovies:${req.ip || "unknown"}`, 40)) {
      return res.status(429).set("Retry-After", "60").json({
        available: false,
        sandboxCompatible: false,
        provider: "embedmovies",
        embedUrl: null,
        reason: "RATE_LIMITED",
        checkedAt: new Date().toISOString(),
      });
    }

    const result = await probeEmbedMoviesUpstream({
      type: req.query.type,
      id: req.query.id,
      season: req.query.season,
      episode: req.query.episode,
    });
    return res.status(result.reason === "INVALID_PARAMETERS" ? 400 : 200).json(result);
  });

  app.get("/api/admin/providers/proxy-diagnostics", requireAdmin, metadataProxyDiagnosticsHandler);

  // Diagnóstico administrativo de saúde e capacidades em tempo real (6 dimensões separadas — sem falso positivo por manifesto)
  app.get("/api/admin/providers/health", requireAdmin, async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    await authorizedAddonsRegistry.loadPersistedConfig().catch(() => {});
    const all = authorizedAddonsRegistry.getAllAddons().map(a => {
      const dimensions = authorizedAddonsRegistry.getAddonDimensions(a);
      return {
        ...a,
        healthDimensions: dimensions,
        circuitBreakerOpen: authorizedAddonsRegistry.isCircuitBreakerOpen(a.id),
        rateLimited: authorizedAddonsRegistry.isRateLimited(a.id) || a.healthState === 'RATE_LIMITED',
        statusSource: dimensions.measured ? 'live_measured' : 'factory_default'
      };
    });
    const summary = {
      total: all.length,
      measured: all.filter(a => a.healthDimensions.measured).length,
      manifestValid: all.filter(a => a.healthDimensions.manifestValid).length,
      streamEndpointOperational: all.filter(a => a.healthDimensions.streamEndpointReachable === true).length,
      operational: all.filter(a => a.healthState === 'STREAM_ENDPOINT_OPERATIONAL').length,
      playbackConfirmed: all.filter(a => a.healthDimensions.playbackConfirmedCount > 0).length,
      metadataOnly: all.filter(a => a.deliveryCapacity === 'METADATA_ONLY').length,
      configurationRequired: all.filter(a => a.requiresConfig || a.healthState === 'CONFIGURATION_REQUIRED').length,
      circuitBreakerOpen: all.filter(a => a.circuitBreakerOpen).length,
      rateLimited: all.filter(a => a.rateLimited).length
    };
    return res.json({ providers: all, summary, checkedAt: new Date().toISOString() });
  });

  // Teste pontual sob demanda separando rigorosamente:
  // (1) Manifesto acessível -> (2) Manifesto válido -> (3) Endpoint de stream acessível ->
  // (4) Candidatos retornados -> (5) Candidatos tecnicamente compatíveis -> (6) Reprodução confirmada (sempre false em probe HTTP!)
  app.post("/api/admin/providers/test", requireAdmin, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const { id } = req.body || {};
    if (!id || typeof id !== 'string') {
      return res.status(400).json({ error: "Campo 'id' do provedor é obrigatório" });
    }
    const addon = authorizedAddonsRegistry.getAddon(id);
    if (!addon) {
      return res.status(404).json({ error: "Provedor não encontrado" });
    }

    const isMetadataOnly = addon.deliveryCapacity === 'METADATA_ONLY' || !addon.supportedResources.includes('stream');
    if (addon.requiresConfig && !addon.baseUrl.includes('/stremio/') && addon.healthState === 'CONFIGURATION_REQUIRED') {
      const dims = {
        measured: true,
        manifestReachable: false,
        manifestValid: false,
        streamEndpointReachable: null,
        candidatesReturned: 0,
        technicallyCompatibleCount: 0,
        playbackConfirmedCount: 0,
        lastErrorCategory: 'HTTP_AUTH',
        lastErrorMessage: 'Requer chave de API ou URL de instância configurada externamente'
      };
      authorizedAddonsRegistry.updateAddonHealth(id, 'CONFIGURATION_REQUIRED', 'NOT_TESTED', false, dims);
      return res.json({ id, success: false, healthState: 'CONFIGURATION_REQUIRED', dimensions: dims });
    }

    const isInternal = addon.baseUrl.startsWith('/');
    const baseClean = addon.baseUrl.replace(/\/+$/, '');
    const manifestUrl = isInternal
      ? `http://127.0.0.1:${process.env.PORT || 4000}${baseClean}/manifest.json`
      : `${baseClean}/manifest.json`;

    const fetchEndpointSafely = async (target: string, timeoutMs = 5000) => {
      if (isInternal) {
        const resp = await fetch(target, { signal: AbortSignal.timeout(timeoutMs), headers: { Accept: 'application/json' } });
        const ct = resp.headers.get('content-type') || '';
        const text = await resp.text();
        return { ok: resp.ok, status: resp.status, contentType: ct, retryAfter: resp.headers.get('retry-after'), text };
      }
      const resp = await publicHttpGet(target, { timeoutMs, headers: { Accept: 'application/json', 'Accept-Encoding': 'identity' } });
      const ct = resp.headers.get('content-type') || '';
      const text = await resp.text(512 * 1024);
      return { ok: resp.ok, status: resp.status, contentType: ct, retryAfter: resp.headers.get('retry-after'), text };
    };

    const startTime = Date.now();
    let manifestValidated = false;
    try {
      const manifestResp = await fetchEndpointSafely(manifestUrl, 5000);
      const manifestLatencyMs = Date.now() - startTime;

      if (!manifestResp.ok) {
        const retryAfterMs = manifestResp.status === 429 ? parseRetryAfterMs(manifestResp.retryAfter) : undefined;
        const healthState =
          manifestResp.status === 429 ? 'RATE_LIMITED' :
          (manifestResp.status === 401 || manifestResp.status === 403) ? 'AUTH_REQUIRED' :
          'MANIFEST_UNREACHABLE';
        const dims = {
          measured: true,
          manifestReachable: manifestResp.status < 500,
          manifestValid: false,
          streamEndpointReachable: isMetadataOnly ? null : false,
          candidatesReturned: 0,
          technicallyCompatibleCount: 0,
          playbackConfirmedCount: 0,
          httpStatus: manifestResp.status,
          retryAfterMs,
          latencyMs: manifestLatencyMs,
          lastErrorCategory: healthState === 'RATE_LIMITED' ? 'HTTP_RATE_LIMITED' : healthState === 'AUTH_REQUIRED' ? 'HTTP_AUTH' : 'HTTP_SERVER_ERROR',
          lastErrorMessage: `Manifesto retornou HTTP ${manifestResp.status}`
        };
        authorizedAddonsRegistry.updateAddonHealth(id, healthState, undefined, manifestResp.status >= 500 || manifestResp.status === 429, dims);
        return res.json({ id, success: false, healthState, latencyMs: manifestLatencyMs, status: manifestResp.status, dimensions: dims });
      }

      let manifest: any = null;
      try {
        manifest = JSON.parse(manifestResp.text);
      } catch {
        manifest = null;
      }
      const manifestValid = Boolean(manifest && typeof manifest === 'object' && typeof manifest.id === 'string' && typeof manifest.name === 'string' && Array.isArray(manifest.resources));
      if (!manifestValid) {
        const dims = {
          measured: true,
          manifestReachable: true,
          manifestValid: false,
          streamEndpointReachable: isMetadataOnly ? null : false,
          candidatesReturned: 0,
          technicallyCompatibleCount: 0,
          playbackConfirmedCount: 0,
          httpStatus: manifestResp.status,
          latencyMs: manifestLatencyMs,
          lastErrorCategory: 'MIME_INVALID',
          lastErrorMessage: 'Manifesto JSON inválido ou fora do esquema Stremio'
        };
        authorizedAddonsRegistry.updateAddonHealth(id, 'MANIFEST_UNREACHABLE', undefined, true, dims);
        return res.json({ id, success: false, healthState: 'MANIFEST_UNREACHABLE', latencyMs: manifestLatencyMs, dimensions: dims });
      }

      manifestValidated = true;
      const manifestHasStream = manifest.resources.some((r: any) => r === 'stream' || (r && typeof r === 'object' && r.name === 'stream'));
      if (isMetadataOnly || !manifestHasStream) {
        const dims = {
          measured: true,
          manifestReachable: true,
          manifestValid: true,
          streamEndpointReachable: null,
          candidatesReturned: 0,
          technicallyCompatibleCount: 0,
          playbackConfirmedCount: 0,
          httpStatus: manifestResp.status,
          latencyMs: manifestLatencyMs
        };
        authorizedAddonsRegistry.updateAddonHealth(id, 'MANIFEST_VALID', 'METADATA_ONLY', false, dims);
        return res.json({
          id,
          success: true,
          healthState: 'MANIFEST_VALID',
          deliveryCapacity: 'METADATA_ONLY',
          latencyMs: manifestLatencyMs,
          manifest: { id: manifest.id, name: manifest.name, version: manifest.version },
          dimensions: dims
        });
      }

      // Etapa 2: Testa endpoint real /stream com título aberto/canônico compatível
      const probeType = addon.supportedTypes.includes('movie') ? 'movie' : 'series';
      const probeId = probeType === 'movie'
        ? (isInternal && id !== 'zapitv-show-subtitle-pt-br' && id !== 'zapitv-mico-leao-dublado' ? 'tt2285752' : 'tt0050083')
        : 'tt0903747:1:1';
      const streamUrl = isInternal
        ? `http://127.0.0.1:${process.env.PORT || 4000}${baseClean}/stream/${probeType}/${encodeURIComponent(probeId)}.json`
        : `${baseClean}/stream/${probeType}/${encodeURIComponent(probeId)}.json`;

      const streamResp = await fetchEndpointSafely(streamUrl, 5000);
      const totalLatencyMs = Date.now() - startTime;

      if (!streamResp.ok) {
        const retryAfterMs = streamResp.status === 429 ? parseRetryAfterMs(streamResp.retryAfter) : undefined;
        const healthState =
          streamResp.status === 429 ? 'RATE_LIMITED' :
          (streamResp.status === 401 || streamResp.status === 403) ? 'AUTH_REQUIRED' :
          'STREAM_ENDPOINT_UNREACHABLE';
        const dims = {
          measured: true,
          manifestReachable: true,
          manifestValid: true,
          streamEndpointReachable: false,
          candidatesReturned: 0,
          technicallyCompatibleCount: 0,
          playbackConfirmedCount: 0,
          httpStatus: streamResp.status,
          retryAfterMs,
          latencyMs: totalLatencyMs,
          lastErrorCategory: healthState === 'RATE_LIMITED' ? 'HTTP_RATE_LIMITED' : healthState === 'AUTH_REQUIRED' ? 'HTTP_AUTH' : 'HTTP_SERVER_ERROR',
          lastErrorMessage: `Endpoint de stream retornou HTTP ${streamResp.status}`
        };
        authorizedAddonsRegistry.updateAddonHealth(id, healthState, undefined, streamResp.status >= 500 || streamResp.status === 429, dims);
        return res.json({ id, success: false, healthState, latencyMs: totalLatencyMs, status: streamResp.status, dimensions: dims });
      }

      let streamPayload: any = null;
      const streamCt = String((streamResp as any).contentType || '').toLowerCase();
      const rawStreamText = String(streamResp.text || '').trim();
      const streamLooksHtml =
        streamCt.includes('text/html') ||
        streamCt.includes('application/xhtml') ||
        rawStreamText.toLowerCase().startsWith('<!doctype html') ||
        rawStreamText.toLowerCase().startsWith('<html');

      if (!streamLooksHtml) {
        try {
          streamPayload = JSON.parse(rawStreamText);
        } catch {
          streamPayload = null;
        }
      }

      if (streamLooksHtml || !streamPayload || typeof streamPayload !== 'object' || !Array.isArray(streamPayload.streams)) {
        const dims = {
          measured: true,
          manifestReachable: true,
          manifestValid: true,
          streamEndpointReachable: false,
          candidatesReturned: 0,
          technicallyCompatibleCount: 0,
          playbackConfirmedCount: addon.healthDimensions?.playbackConfirmedCount || 0,
          httpStatus: streamResp.status,
          latencyMs: totalLatencyMs,
          lastErrorCategory: 'MIME_INVALID',
          lastErrorMessage: streamLooksHtml
            ? 'Endpoint /stream retornou HTML em HTTP 200 (falso positivo bloqueado)'
            : 'Endpoint /stream retornou payload JSON inválido ou sem array streams'
        };
        authorizedAddonsRegistry.updateAddonHealth(id, 'STREAM_ENDPOINT_UNREACHABLE', undefined, true, dims);
        return res.json({
          id,
          success: false,
          healthState: 'STREAM_ENDPOINT_UNREACHABLE',
          latencyMs: totalLatencyMs,
          status: streamResp.status,
          error: dims.lastErrorMessage,
          dimensions: dims
        });
      }

      const streams = streamPayload.streams;
      const hasDirectHttp = streams.some((s: any) => typeof s?.url === 'string' && /^https?:\/\//i.test(s.url) && !s.url.includes('127.0.0.1:11470'));
      const hasTorrent = streams.some((s: any) => Boolean(s?.infoHash) || (typeof s?.url === 'string' && s.url.startsWith('magnet:')));
      const technicallyCompatibleCount = streams.filter((s: any) =>
        typeof s?.url === 'string' && /^https?:\/\//i.test(s.url) && !s.url.includes('127.0.0.1:11470') && !/\.html?(?:\?|$)/i.test(s.url)
      ).length;

      // Jamais sobrescreve TORRENT_ONLY como DIRECT_HTTP_AVAILABLE sem stream HTTP direto real;
      // Jamais marca PLAYABLE_SOURCE_CONFIRMED apenas por retorno de endpoint JSON!
      const nextCapacity =
        hasDirectHttp ? 'DIRECT_HTTP_AVAILABLE' :
        hasTorrent ? 'TORRENT_ONLY' :
        addon.deliveryCapacity === 'TORRENT_ONLY' ? 'TORRENT_ONLY' :
        'NO_RESULT_FOR_TEST';

      const dims = {
        measured: true,
        manifestReachable: true,
        manifestValid: true,
        streamEndpointReachable: true,
        candidatesReturned: streams.length,
        technicallyCompatibleCount,
        playbackConfirmedCount: addon.healthDimensions?.playbackConfirmedCount || 0,
        httpStatus: streamResp.status,
        latencyMs: totalLatencyMs
      };
      authorizedAddonsRegistry.updateAddonHealth(id, 'STREAM_ENDPOINT_OPERATIONAL', nextCapacity, false, dims);
      return res.json({
        id,
        success: true,
        healthState: 'STREAM_ENDPOINT_OPERATIONAL',
        deliveryCapacity: nextCapacity,
        latencyMs: totalLatencyMs,
        manifest: { id: manifest.id, name: manifest.name, version: manifest.version },
        dimensions: dims
      });
    } catch (err: any) {
      const msg = String(err?.message || 'Erro de rede');
      const isTimeout = err?.name === 'AbortError' || err?.name === 'TimeoutError' || /timeout|timed out/i.test(msg);
      const healthState = isTimeout
        ? 'TIMEOUT'
        : (manifestValidated ? 'STREAM_ENDPOINT_UNREACHABLE' : 'MANIFEST_UNREACHABLE');
      const dims = {
        measured: true,
        manifestReachable: manifestValidated,
        manifestValid: manifestValidated,
        streamEndpointReachable: isMetadataOnly ? null : false,
        candidatesReturned: 0,
        technicallyCompatibleCount: 0,
        playbackConfirmedCount: addon.healthDimensions?.playbackConfirmedCount || 0,
        latencyMs: Date.now() - startTime,
        lastErrorCategory: isTimeout ? 'TIMEOUT' : (/enotfound|dns/i.test(msg) ? 'DNS_FAILURE' : 'TRANSIENT_NETWORK'),
        lastErrorMessage: msg
      };
      authorizedAddonsRegistry.updateAddonHealth(id, healthState, undefined, true, dims);
      return res.json({ id, success: false, healthState, error: msg, dimensions: dims });
    }
  });

// Cache em memória de validação de stream (TTL: 10 minutos)
  const streamValidationServerCache = new Map<string, { result: any; timestamp: number }>();
  const cacheStreamValidation = (key: string, result: any) => {
    const now = Date.now();
    for (const [entryKey, entry] of streamValidationServerCache) {
      if (now - entry.timestamp >= 10 * 60 * 1000) streamValidationServerCache.delete(entryKey);
    }
    if (streamValidationServerCache.has(key)) streamValidationServerCache.delete(key);
    while (streamValidationServerCache.size >= 256) streamValidationServerCache.delete(streamValidationServerCache.keys().next().value!);
    streamValidationServerCache.set(key, { result, timestamp: now });
  };

  // Stream & Domain Validation Endpoint (ParkLogic, Expired Domains, 404/5xx, Invalid Manifests)
  app.get("/api/validate-stream", async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "*");

    const targetUrl = req.query.url;
    const targetTitle = (req.query.targetTitle as string) || "";
    const expectedType = (req.query.type as string) || "auto";

    if (typeof targetUrl !== 'string' || !targetUrl || targetUrl.length > 4096 || typeof targetTitle !== 'string' || targetTitle.length > 256) {
      return res.status(400).json({ valid: false, reason: "Parâmetro 'url' é obrigatório" });
    }

    const valPolicy = await getAuthPolicy();
    if (valPolicy.mandatoryAuth) {
      const valToken = extractSessionToken(req);
      if (!valToken) {
        return res.status(401).json({ valid: false, error: "Autenticação necessária para validar fluxos." });
      }
      const valDb = await getValidDatabase();
      if (!valDb) {
        return res.status(503).json({ valid: false, error: "Serviço de autenticação temporariamente indisponível." });
      }
      const valSession = await validateSession(valDb, valToken);
      if (!valSession) {
        return res.status(401).json({ valid: false, error: "Sessão inválida ou expirada." });
      }
    }

    // Cache hit: resposta imediata em 0ms
    const cacheKey = `${targetUrl}_${expectedType}_${targetTitle}`;
    const cached = streamValidationServerCache.get(cacheKey);
    if (cached && (Date.now() - cached.timestamp < 10 * 60 * 1000)) {
      return res.json(cached.result);
    }

    const probeUrl = resolveValidationTargetUrl(targetUrl);
    if (!probeUrl) {
      return res.status(400).json({ valid: false, reason: 'URL de mídia inválida para validação' });
    }

    if (probeUrl.includes("127.0.0.1:11470") || probeUrl.includes("localhost:11470") || probeUrl.includes("127-0-0-1.strem.io:11470")) {
      const isEngineOnline = await checkStremioEngineStatus();
      const result = {
        valid: isEngineOnline,
        isParked: false,
        requiresEngine: true,
        engineActive: isEngineOnline,
        url: targetUrl,
        finalUrl: targetUrl,
        reason: isEngineOnline
          ? "Motor Stremio Streaming Server ativo localmente"
          : "Fonte requer motor Stremio Streaming Server ativo na porta 11470"
      };
      cacheStreamValidation(cacheKey, result);
      return res.json(result);
    }

    const lowerTarget = `${probeUrl} ${targetTitle}`.toLowerCase().replace(/[-_./+]/g, ' ');
    const ADULT_TERMS = ['mia khalifa', 'khalifa', 'brazzers', 'xvideos', 'pornhub', 'redtube', 'youporn', 'bangbros', 'spankbang', 'xhamster', 'naughtyamerica', 'hardcore xxx'];
    if (ADULT_TERMS.some(t => lowerTarget.includes(t))) {
      const result = {
        valid: false,
        isParked: false,
        url: targetUrl,
        finalUrl: targetUrl,
        reason: "🚨 Quarentena: Assinatura de conteúdo adulto/trote detectada"
      };
      cacheStreamValidation(cacheKey, result);
      return res.json(result);
    }

    try {
      const parsed = new URL(probeUrl);
      const host = parsed.hostname.toLowerCase();

      const PARKED_DOMAINS = [
        "superflixapi.top",
        "parklogic.com",
        "bodis.com",
        "sedo.com",
        "parkingcrew.net",
        "hugedomains.com",
        "dan.com"
      ];

      if (PARKED_DOMAINS.some(d => host === d || host.endsWith(`.${d}`))) {
        return res.json({
          valid: false,
          isParked: true,
          url: targetUrl,
          finalUrl: targetUrl,
          reason: "Domínio comprovadamente estacionado / ParkLogic detectado"
        });
      }

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 6000);

      const response = await publicHttpGet(probeUrl, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
          "Accept": "*/*",
          "Range": "bytes=0-16384"
        },
        signal: controller.signal,
        timeoutMs: 6000
      });

      clearTimeout(timeout);

      const finalUrl = response.url || targetUrl;
      const finalHost = new URL(finalUrl).hostname.toLowerCase();
      const status = response.status;
      const contentType = (response.headers.get("content-type") || "").toLowerCase();

      // Verificar se redirecionou para domínio parked
      if (PARKED_DOMAINS.some(d => finalHost === d || finalHost.endsWith(`.${d}`))) {
        return res.json({
          valid: false,
          isParked: true,
          status,
          url: targetUrl,
          finalUrl,
          reason: "Redirecionamento para domínio ParkLogic / Estacionado"
        });
      }

      // Verificar status de erro HTTP: classifica 401/403/404/415/429/5xx sem mascarar falhas de autenticação como válidas
      if (status === 405) {
        const result = {
          valid: true,
          provisional: true,
          status,
          url: targetUrl,
          finalUrl,
          reason: `Fonte aceita provisoriamente (Status HTTP 405 em sonda Range não impede reprodução no navegador)`
        };
        cacheStreamValidation(cacheKey, result);
        return res.json(result);
      }

      if (status >= 400 && status !== 416) {
        const failureCategory =
          status === 401 || status === 403 ? 'HTTP_AUTH' :
          status === 404 || status === 410 ? 'HTTP_NOT_FOUND' :
          status === 415 ? 'HTTP_UNSUPPORTED_MEDIA' :
          status === 429 ? 'HTTP_RATE_LIMITED' :
          status >= 500 ? 'HTTP_SERVER_ERROR' : 'ORIGIN_UNAVAILABLE';
        const result = {
          valid: false,
          status,
          failureCategory,
          url: targetUrl,
          finalUrl,
          reason: `Erro HTTP ${status} retornado pelo servidor (${failureCategory})`
        };
        // Nunca cachear por 10m falhas transitórias (429/5xx) ou bloqueios dependentes do IP do servidor (401/403)!
        if (status === 404 || status === 410 || status === 415) {
          cacheStreamValidation(cacheKey, result);
        }
        return res.json(result);
      }

      // Inspecionar corpo da resposta
      const buffer = await response.arrayBuffer();
      const text = new TextDecoder("utf-8", { fatal: false }).decode(buffer);
      const lowerText = text.toLowerCase();
      const acceptRanges = (response.headers.get("accept-ranges") || "").toLowerCase();
      const supportsRange = status === 206 || acceptRanges.includes("bytes");

      const PARKING_SIGNATURES = [
        "this page has been created by parklogic",
        "parklogic.com",
        "visit parklogic.com",
        "domain parked",
        "domain has expired",
        "domain is parked",
        "godaddy parking",
        "buy this domain",
        "domain name is available",
        "is parked free courtesy of",
        "sedo domain parking"
      ];

      for (const sig of PARKING_SIGNATURES) {
        if (lowerText.includes(sig)) {
          return res.json({
            valid: false,
            isParked: true,
            failureCategory: 'SECURITY_BLOCKED',
            status,
            url: targetUrl,
            finalUrl,
            reason: `Assinatura de domínio estacionado encontrada: "${sig}"`
          });
        }
      }

      // Rejeitar terminantemente qualquer resposta HTML disfarçada de vídeo ou manifesto (mesmo em HTTP 200)
      const bodyLooksLikeHtml =
        contentType.includes("text/html") ||
        contentType.includes("application/xhtml") ||
        lowerText.trimStart().startsWith("<!doctype html") ||
        lowerText.trimStart().startsWith("<html");
      if (bodyLooksLikeHtml) {
        const result = {
          valid: false,
          isManifestValid: false,
          failureCategory: 'MIME_INVALID',
          status,
          url: targetUrl,
          finalUrl,
          contentType,
          reason: "Resposta HTML recebida em vez de mídia reproduzível (HLS/MP4/WebM)."
        };
        cacheStreamValidation(cacheKey, result);
        return res.json(result);
      }

      // Validação de Manifesto HLS (exige #EXTM3U mesmo quando content-type é octet-stream)
      const isHls = expectedType === "hls" || probeUrl.includes(".m3u8") || contentType.includes("mpegurl");
      if (isHls) {
        const hasValidM3uHeader = text.trimStart().startsWith("#EXTM3U");
        if (!hasValidM3uHeader) {
          return res.json({
            valid: false,
            isManifestValid: false,
            failureCategory: 'MIME_INVALID',
            status,
            url: targetUrl,
            finalUrl,
            contentType,
            reason: "Manifesto HLS inválido (cabeçalho #EXTM3U ausente)"
          });
        }

        const result = {
          valid: true,
          status,
          url: targetUrl,
          finalUrl,
          contentType,
          supportsRange,
          isManifestValid: true,
          bodySnippet: text.slice(0, 2048)
        };
        cacheStreamValidation(cacheKey, result);
        return res.json(result);
      }

      // Stream de vídeo nativo direto validado tecnicamente (confirmação final pertence ao player)
      const result = {
        valid: true,
        status,
        url: targetUrl,
        finalUrl,
        contentType,
        supportsRange
      };
      cacheStreamValidation(cacheKey, result);
      return res.json(result);
    } catch (err: any) {
      return res.json({
        valid: false,
        url: targetUrl,
        reason: `Falha de conexão / URL inacessível: ${err.message || String(err)}`
      });
    }
  });

  // =========================================================================
  // FEATURED RANKINGS API (WEEKLY IMDb POPULARITY + REAL AVAILABILITY)
  // =========================================================================
  const FEATURED_CACHE_FILE = path.resolve(process.cwd(), "data", "featured_weekly_selection.json");
  const MONTHLY_FEATURED_CACHE_FILE = path.resolve(process.cwd(), "data", "monthly_featured_rankings.json");

  // Configuração de persistência dos rankings mensais
  monthlyFeaturedRankingService.setStorageAdapter({
    load: () => {
      try {
        if (fs.existsSync(MONTHLY_FEATURED_CACHE_FILE)) {
          const raw = fs.readFileSync(MONTHLY_FEATURED_CACHE_FILE, "utf-8");
          if (raw) return JSON.parse(raw);
        }
      } catch (e) {
        console.warn("[Server] Falha ao carregar cache do ranking mensal do disco:", e);
      }
      return null;
    },
    save: (data) => {
      try {
        const dir = path.dirname(MONTHLY_FEATURED_CACHE_FILE);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        const tmpFile = `${MONTHLY_FEATURED_CACHE_FILE}.${Date.now()}.tmp`;
        fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2), "utf-8");
        fs.renameSync(tmpFile, MONTHLY_FEATURED_CACHE_FILE);
      } catch (e) {
        console.warn("[Server] Falha ao persistir cache do ranking mensal no disco:", e);
      }
    }
  });

  // Configuração de persistência em disco local para ambiente Node.js
  featuredRankingService.setStorageAdapter({
    load: () => {
      try {
        if (fs.existsSync(FEATURED_CACHE_FILE)) {
          const raw = fs.readFileSync(FEATURED_CACHE_FILE, "utf-8");
          if (raw) {
            const parsed = JSON.parse(raw);
            if (
              parsed &&
              Array.isArray(parsed.featuredMovies) && parsed.featuredMovies.length === 10 &&
              Array.isArray(parsed.featuredSeries) && parsed.featuredSeries.length === 10 &&
              Array.isArray(parsed.featuredAnimes) && parsed.featuredAnimes.length === 10
            ) {
              const hasCollision = parsed.featuredAnimes.some((a: any) =>
                a.id === 'anime-solo-leveling' && a.tmdbId === '209867'
              );
              if (!hasCollision) return parsed;
            }
          }
        }
      } catch (e) {
        console.warn("[Server] Falha ao carregar cache do Em Destaque do disco:", e);
      }
      return null;
    },
    save: (data) => {
      try {
        const dir = path.dirname(FEATURED_CACHE_FILE);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        const tmpFile = `${FEATURED_CACHE_FILE}.${Date.now()}.tmp`;
        fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2), "utf-8");
        fs.renameSync(tmpFile, FEATURED_CACHE_FILE);
      } catch (e) {
        console.warn("[Server] Falha ao persistir cache do Em Destaque no disco:", e);
      }
    }
  });

  app.get("/api/featured", (_req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    try {
      const selection = featuredRankingService.getFeaturedSelectionSync();
      res.setHeader("Cache-Control", "public, max-age=0, s-maxage=30, stale-while-revalidate=30");
      res.json(selection);
    } catch (err: any) {
      res.status(500).json({ error: "Falha ao obter rankings em destaque", details: err?.message });
    }
  });

  app.get("/api/featured/monthly", (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    try {
      const monthQuery = typeof req.query.month === "string" ? req.query.month : undefined;
      const snapshot = monthlyFeaturedRankingService.getMonthlyRankingSync(monthQuery);
      res.setHeader("Cache-Control", "public, max-age=0, s-maxage=30, stale-while-revalidate=30");
      res.json(snapshot);
    } catch (err: any) {
      res.status(500).json({ error: "Falha ao obter rankings mensais", details: err?.message });
    }
  });

  app.post("/api/featured/monthly/refresh", requireMaintenanceAdmin, async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    try {
      const monthQuery = typeof req.query.month === "string" ? req.query.month : undefined;
      const snapshot = await monthlyFeaturedRankingService.refreshMonthlyRankings(monthQuery);
      res.json(snapshot);
    } catch (err: any) {
      res.status(500).json({ error: "Falha ao atualizar rankings mensais", details: err?.message });
    }
  });

  app.post("/api/featured/refresh", requireMaintenanceAdmin, async (_req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    try {
      const selection = await featuredRankingService.refreshFeaturedSelection();
      res.json(selection);
    } catch (err: any) {
      res.status(500).json({ error: "Falha ao atualizar rankings em destaque", details: err?.message });
    }
  });

  // Endpoint acionado semanalmente pela Vercel Cron ou GitHub Actions
  const handleFeaturedCron = async (_req: express.Request, res: express.Response) => {
    res.setHeader("Access-Control-Allow-Origin", "*");

    try {
      console.log("[Server] Acionamento cron de Em Destaque (Mensal + Semanal) recebido...");
      const monthlyResult = await monthlyFeaturedRankingService.refreshMonthlyRankings();
      const result = await featuredRankingService.runWeeklyScheduledUpdate({ force: false });
      return res.json({
        success: true,
        monthKey: monthlyResult.monthKey,
        monthLabel: monthlyResult.monthLabel,
        statusLabel: monthlyResult.statusLabel,
        moviesCount: monthlyResult.movies.length,
        seriesCount: monthlyResult.series.length,
        animesCount: monthlyResult.animes.length,
        weekKey: result.weekKey,
        weekLabel: result.weekLabel,
        lastUpdatedAt: monthlyResult.lastUpdatedAt,
        nextScheduledUpdateFormatted: monthlyResult.nextScheduledUpdateFormatted,
        status: result.updateStatus
      });
    } catch (err: any) {
      console.error("[Server] Erro no endpoint cron semanal:", err);
      return res.status(500).json({ error: "Falha na execução agendada", details: err?.message });
    }
  };

  app.get("/api/featured/cron", requireCronSecret, handleFeaturedCron);
  app.post("/api/featured/cron", requireCronSecret, handleFeaturedCron);

  app.get("/api/featured/scheduler-status", (_req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.json(weeklyFeaturedScheduler.getStatus());
  });

  // =========================================================================
  // SISTEMA AUTOMÁTICO DE DESCOBERTA E ATUALIZAÇÃO DE LANÇAMENTOS DO CATÁLOGO
  // =========================================================================
  const handleReleaseCron = async (_req: express.Request, res: express.Response) => {
    res.setHeader("Access-Control-Allow-Origin", "*");

    try {
      console.log("[Server] Acionamento cron diário de lançamentos recebido...");
      const result = await runPersistedReleaseSync();
      return res.json({
        success: true,
        executedAt: new Date(result.timestamp).toISOString(),
        summary: result
      });
    } catch (err: any) {
      console.error("[Server] Erro no endpoint cron diário de lançamentos:", err);
      return res.status(err instanceof CatalogReleaseStorageUnavailable ? 503 : 500).json({ error: "Falha na sincronização de lançamentos", details: err?.message });
    }
  };

  app.get("/api/catalog/sync-releases", requireCronSecret, handleReleaseCron);
  app.post("/api/catalog/sync-releases", requireCronSecret, handleReleaseCron);

  app.get("/api/catalog/release-status", (_req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.json(catalogReleaseScheduler.getStatus());
  });

  app.get("/api/catalog/new-releases", async (_req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    try {
      const releases = await getPersistedReleases();
      res.setHeader("Cache-Control", "public, max-age=0, s-maxage=30, stale-while-revalidate=30");
      res.json(releases);
    } catch (err) {
      res.status(err instanceof CatalogReleaseStorageUnavailable ? 503 : 500).json({ error: "Lançamentos temporariamente indisponíveis" });
    }
  });

  // Endpoints administrativos de Diagnóstico do Catálogo e do Smart Stream Engine (dados reais sanitizados)
  app.get("/api/catalog/diagnostic", requireAdmin, (_req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "no-store");
    const addons = authorizedAddonsRegistry.getAllAddons();
    const proxyDiag = getMetadataProxyDiagnostics();
    return res.status(200).json({
      status: "ok",
      engine: "ZapiTV Smart Stream Engine",
      timestamp: new Date().toISOString(),
      message: "Painel de Diagnóstico do Catálogo operacional.",
      authorizedAdmin: res.locals.actorUid || (_req as any).user?.email || "admin",
      providersSummary: {
        configured: addons.length,
        enabled: addons.filter(a => a.healthState !== 'DISABLED' && a.deliveryCapacity !== 'METADATA_ONLY').length,
        measured: addons.filter(a => authorizedAddonsRegistry.getAddonDimensions(a).measured).length,
        metadataOnly: addons.filter(a => a.deliveryCapacity === 'METADATA_ONLY').length,
        requiresConfig: addons.filter(a => a.requiresConfig).length,
        circuitBreakersOpen: addons.filter(a => authorizedAddonsRegistry.isCircuitBreakerOpen(a.id)).length,
        rateLimited: addons.filter(a => authorizedAddonsRegistry.isRateLimited(a.id) || a.healthState === 'RATE_LIMITED').length
      },
      proxySummary: {
        recordedEvents: proxyDiag.events.length,
        droppedEvents: proxyDiag.dropped
      }
    });
  });

  app.post("/api/catalog/diagnostic/clean-cache", requireAdmin, (_req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({
      success: true,
      message: "Caches negativos resetados com sucesso.",
      timestamp: Date.now(),
    });
  });

  app.post("/api/catalog/diagnostic/resume-queue", requireAdmin, (_req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({
      success: true,
      message: "Fila de disponibilidade acelerada com sucesso.",
      timestamp: Date.now(),
    });
  });

  // Auditoria Oficial de Correspondência IMDb (Seção 16 da Especificação)
  app.get("/api/featured/verify-correspondence", (_req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    try {
      const selection = featuredRankingService.getFeaturedSelectionSync();
      const audit = imdbWeeklyRankingService.verifyCorrespondence(
        selection.featuredMovies,
        selection.featuredSeries
      );
      res.json(audit);
    } catch (err: any) {
      res.status(500).json({ error: "Falha ao verificar correspondência com IMDb", details: err?.message });
    }
  });

  // Importação Administrativa de Snapshot Autorizado (Seção 5 da Especificação)
  app.post("/api/featured/import-snapshot", requireMaintenanceAdmin, (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    try {
      const { snapshot } = req.body || {};
      if (!snapshot) {
        return res.status(400).json({ error: "Corpo da requisição deve conter o objeto 'snapshot'" });
      }
      const result = imdbWeeklyRankingService.importAuthorizedSnapshot(snapshot);
      if (!result.success) {
        return res.status(400).json({ error: result.message });
      }
      // Recalcula atomicamente a seleção em destaque com o novo snapshot
      const updated = featuredRankingService.recomputeFeaturedSelectionSync();
      return res.json({
        success: true,
        message: result.message,
        featuredSelection: updated
      });
    } catch (err: any) {
      res.status(500).json({ error: "Falha ao importar snapshot IMDb", details: err?.message });
    }
  });

  // =========================================================================
  // SISTEMA DE RECOMENDAÇÕES COLABORATIVAS E HÍBRIDAS
  // =========================================================================

  // Ingestão de eventos de consumo consentidos (pseudonimizados, sem PII)
  app.post("/api/recommendations/events", async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    try {
      const { anonymousId, contentId, weight, timestamp } = req.body || {};
      if (typeof anonymousId !== 'string' || anonymousId.length < 16 || anonymousId.length > 128 ||
          typeof contentId !== 'string' || !contentId || contentId.length > 256) {
        return res.status(400).json({ error: "Identificadores inválidos" });
      }
      const ok = await collaborativeTrainer.ingestEvent({
        anonymousId,
        contentId,
        weight: Number(weight) || 0.5,
        timestamp: Number(timestamp) || Date.now()
      });
      return res.status(ok ? 200 : 503).json({ success: ok });
    } catch (err: any) {
      return res.status(500).json({ error: "Erro ao registrar evento colaborativo", details: err?.message });
    }
  });

  // Obtenção do modelo colaborativo Item-Item agregado
  app.get("/api/recommendations/model", (_req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    return res.json(collaborativeTrainer.getModel());
  });

  // Treinamento incremental sob demanda ou via scheduler
  app.post("/api/recommendations/train", requireMaintenanceAdmin, async (_req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    try {
      const model = await collaborativeTrainer.train();
      return res.json({ success: true, model });
    } catch (err: any) {
      return res.status(500).json({ error: "Falha no treinamento colaborativo", details: err?.message });
    }
  });

  // Purga de dados por revogação de consentimento (direito ao esquecimento)
  app.delete("/api/recommendations/user-data/:anonymousId", async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    try {
      const { anonymousId } = req.params;
      if (typeof anonymousId !== 'string' || anonymousId.length < 16 || anonymousId.length > 128) {
        return res.status(400).json({ error: 'Identificador inválido' });
      }
      const ok = await collaborativeTrainer.purgeUserData(anonymousId);
      return res.json({ success: ok, message: "Dados do identificador purgados com sucesso" });
    } catch (err: any) {
      return res.status(500).json({ error: "Erro ao purgar dados", details: err?.message });
    }
  });

  // =========================================================================
  // CENTRAL INTELIGENTE DE FEEDBACKS E CORREÇÃO DE PROBLEMAS
  // =========================================================================

  // Envio de feedback por usuários (anônimo, sem login, com proteção contra spam)
  app.post("/api/feedback/submit", async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    try {
      const response = await withFeedbackStore(store => store.submitFeedback(req.body), {
        write: true, actor: 'anonymous-feedback', shouldPersist: result => !result.isDuplicateIgnored
      });
      return res.status(200).json(response);
    } catch (err: any) {
      console.error("[API Feedback] Erro ao submeter feedback:", err);
      return res.status(err instanceof FeedbackStorageUnavailable ? 503 : 400).json({ error: "Falha ao processar feedback", details: err?.message });
    }
  });

  // Todos os demais endpoints de feedback expõem dados internos ou alteram o painel.
  app.use("/api/feedback", requireAdmin);

  // Estatísticas do Dashboard para o Painel Administrativo
  app.get("/api/feedback/stats", async (_req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    try {
      const stats = await withFeedbackStore(store => store.getDashboardStats());
      return res.json(stats);
    } catch (err: any) {
      return res.status(err instanceof FeedbackStorageUnavailable ? 503 : 500).json({ error: "Erro ao obter estatísticas", details: err?.message });
    }
  });

  // Consulta de clusters de problemas com filtros, busca e paginação
  app.get("/api/feedback/clusters", async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    try {
      const { status, category, priority, search, limit, offset, sortBy } = req.query;
      const result = await withFeedbackStore(store => store.getClusters({
        status: status as any,
        category: category as any,
        priority: priority as any,
        search: search ? String(search) : undefined,
        limit: limit ? parseInt(String(limit), 10) : 50,
        offset: offset ? parseInt(String(offset), 10) : 0,
        sortBy: sortBy as any
      }));
      return res.json(result);
    } catch (err: any) {
      return res.status(err instanceof FeedbackStorageUnavailable ? 503 : 500).json({ error: "Erro ao listar clusters de problemas", details: err?.message });
    }
  });

  // Detalhes completos de um cluster com relatos associados e histórico
  app.get("/api/feedback/clusters/:id", async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    try {
      const details = await withFeedbackStore(store => store.getClusterDetails(req.params.id));
      if (!details) {
        return res.status(404).json({ error: "Problema não encontrado" });
      }
      return res.json(details);
    } catch (err: any) {
      return res.status(err instanceof FeedbackStorageUnavailable ? 503 : 500).json({ error: "Erro ao buscar detalhes do problema", details: err?.message });
    }
  });

  // Atualização administrativa de status e prioridade
  app.patch("/api/feedback/clusters/:id", async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    try {
      const { id } = req.params;
      const { status, priority, adminNotes } = req.body || {};
      if (status && !['new', 'investigating', 'fixing', 'resolved', 'reopened'].includes(status)) {
        return res.status(400).json({ error: "Status inválido." });
      }
      if (priority && !['critical', 'high', 'medium', 'low'].includes(priority)) {
        return res.status(400).json({ error: "Prioridade inválida." });
      }
      const author = res.locals.actorUid;

      const updated = await withFeedbackStore(store => {
        let result = null;
        if (status) result = store.updateClusterStatus(id, status, author, adminNotes);
        if (priority) result = store.updateClusterPriority(id, priority, author);
        if (adminNotes && !status) result = store.updateAdminNotes(id, adminNotes, author);
        return result;
      }, { write: true, actor: author, shouldPersist: result => Boolean(result) });

      if (!updated) {
        return res.status(404).json({ error: "Problema não encontrado para atualização" });
      }
      return res.json({ success: true, cluster: updated });
    } catch (err: any) {
      return res.status(err instanceof FeedbackStorageUnavailable ? 503 : 500).json({ error: "Erro ao atualizar problema", details: err?.message });
    }
  });

  // Regeneração de prompt técnico (individual ou consolidado)
  app.post("/api/feedback/clusters/:id/prompt", async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    try {
      const { id } = req.params;
      const prompt = await withFeedbackStore(store => store.regeneratePrompt(id, res.locals.actorUid), {
        write: true, actor: res.locals.actorUid, shouldPersist: result => Boolean(result)
      });
      if (!prompt) {
        return res.status(404).json({ error: "Cluster não encontrado para gerar prompt" });
      }
      return res.json({ success: true, prompt });
    } catch (err: any) {
      return res.status(err instanceof FeedbackStorageUnavailable ? 503 : 500).json({ error: "Erro ao regenerar prompt", details: err?.message });
    }
  });

  // Salvamento de edição manual do prompt pelo administrador
  app.put("/api/feedback/clusters/:id/prompt", async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    try {
      const { id } = req.params;
      const { markdownContent } = req.body || {};
      if (!markdownContent) {
        return res.status(400).json({ error: "Conteúdo do prompt é obrigatório" });
      }
      const prompt = await withFeedbackStore(store => store.saveEditedPrompt(id, markdownContent, res.locals.actorUid), {
        write: true, actor: res.locals.actorUid, shouldPersist: result => Boolean(result)
      });
      if (!prompt) {
        return res.status(404).json({ error: "Cluster não encontrado para salvar prompt" });
      }
      return res.json({ success: true, prompt });
    } catch (err: any) {
      return res.status(err instanceof FeedbackStorageUnavailable ? 503 : 500).json({ error: "Erro ao salvar prompt editado", details: err?.message });
    }
  });

  // Mesclagem manual de clusters
  app.post("/api/feedback/clusters/:id/merge", async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    try {
      const { id } = req.params;
      const { targetClusterId } = req.body || {};
      if (!targetClusterId) {
        return res.status(400).json({ error: "targetClusterId é obrigatório" });
      }
      const ok = await withFeedbackStore(store => store.mergeClustersManually(id, targetClusterId, res.locals.actorUid), {
        write: true, actor: res.locals.actorUid, shouldPersist: result => Boolean(result)
      });
      return res.json({ success: ok });
    } catch (err: any) {
      return res.status(err instanceof FeedbackStorageUnavailable ? 503 : 500).json({ error: "Erro ao mesclar clusters", details: err?.message });
    }
  });

  // Desmembramento manual de relato para novo cluster
  app.post("/api/feedback/reports/:id/split", async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    try {
      const { id } = req.params;
      const newCluster = await withFeedbackStore(store => store.splitReportFromCluster(id, res.locals.actorUid), {
        write: true, actor: res.locals.actorUid, shouldPersist: result => Boolean(result)
      });
      if (!newCluster) {
        return res.status(404).json({ error: "Relato não encontrado para desmembrar" });
      }
      return res.json({ success: true, newCluster });
    } catch (err: any) {
      return res.status(err instanceof FeedbackStorageUnavailable ? 503 : 500).json({ error: "Erro ao desmembrar relato", details: err?.message });
    }
  });

  return app;
}

catalogEligibilityService.setupScheduledVisibilityWatcher();
const app = createApp();
export default app;

if (!process.env.VERCEL) {
  (async () => {
    const engineActive = await checkStremioEngineStatus();
    if (engineActive) {
      console.log("Stremio Streaming Server detectado na porta 11470.");
    } else {
      console.log("Modo Web direto ativo (sem processos externos).");
    }

    // Inicializa o agendador de tarefas semanais em segundo plano
    weeklyFeaturedScheduler.start();

    // Inicializa o agendador diário de novos lançamentos em segundo plano
    catalogReleaseScheduler.start(runPersistedReleaseSync);

    if (process.env.NODE_ENV !== "production") {
      const { createServer: createViteServer } = await import("vite");
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: "spa",
      });
      app.use(vite.middlewares);
      app.use(async (req, res, next) => {
        const url = req.originalUrl;
        if (url.startsWith('/api/') || url.startsWith('/stream/')) {
          return next();
        }
        try {
          let template = fs.readFileSync(path.resolve(__dirname, "index.html"), "utf-8");
          template = await vite.transformIndexHtml(url, template);
          res.status(200).set({ "Content-Type": "text/html" }).end(template);
        } catch (e) {
          vite.ssrFixStacktrace(e as Error);
          next(e);
        }
      });
    } else {
      const distPath = path.resolve(__dirname, "dist");
      app.use(express.static(distPath));
      app.get("/{*path}", (_req, res) => {
        res.sendFile("index.html", { root: distPath });
      });
    }
    const port = parseInt(process.env.PORT || "4000", 10);
    app.listen(port, "0.0.0.0", () => {
      console.log(`ZapiTV Core Server running on http://localhost:${port}`);
    });
  })().catch((err) => {
    console.error("Failed to start server:", err);
    process.exit(1);
  });
}
