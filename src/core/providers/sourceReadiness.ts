import type { StremioStream } from '../stremio/stremioTypes';
import { sanitizePlaybackReason } from '../tracking/mediaLoadingTracker';
import { deviceCapabilityDetector } from '../stream-engine/deviceCapabilityDetector';
import { evaluateSourceQualityEligibility } from '../quality/mediaQualityPolicy';
import { extractNonSecretUrlIdentityBasis, fnv1a64Hex } from './sourceIdentity';

/**
 * Os 4 estados canônicos do ciclo de vida de uma fonte na ZapiTV:
 * 1. discovered: Fonte retornada pela busca de um provedor upstream.
 * 2. identity_verified: Obra, temporada e episódio validados estritamente contra o TMDB/IMDb.
 * 3. technically_ready: Protocolo, codecs, compatibilidade com o dispositivo e fora de quarentena.
 * 4. playback_confirmed: Primeiro frame decodificado com progresso de tempo verificado (>0.5s).
 */
export type SourceLifecycleStage =
  | 'discovered'
  | 'identity_verified'
  | 'technically_ready'
  | 'playback_confirmed';

export type PlaybackPlatform =
  | 'firetv'
  | 'android_mobile'
  | 'ios_safari'
  | 'desktop_chrome'
  | 'desktop_safari'
  | 'smart_tv_tizen'
  | 'smart_tv_webos'
  | 'generic_web';

export interface DevicePlaybackProfile {
  platform: PlaybackPlatform;
  isTv: boolean;
  isMobile: boolean;
  prefersHlsOverMp4: boolean;
  supportsHevc: boolean;
  supportsEac3: boolean;
  isHttpsOrigin: boolean;
}

export interface ProblematicSourceRecord {
  url: string;
  routeBasis: string;
  reason: string;
  timestamp: number;
  expiresAt: number;
  failuresCount: number;
  isExpiredReference: boolean;
}

// Armazenamento em memória de fontes com problemas recentes (cooldown granular por URL exata vs rota)
const PROBLEMATIC_COOLDOWN_MS = 5 * 60 * 1000;          // 5 minutos para falha de execução da URL específica
const EXPIRED_TOKEN_COOLDOWN_MS = 2 * 60 * 1000;        // 2 minutos apenas para o token expirado exato (jamais bloqueia token renovado!)
const problematicSources = new Map<string, ProblematicSourceRecord>();

/**
 * Detecta o perfil de hardware e ambiente de execução do dispositivo ativo
 * delegando ao detector real do Smart Stream Engine (canPlayType + MediaSource + UA).
 */
export function getDevicePlaybackProfile(): DevicePlaybackProfile {
  if (typeof window === 'undefined') {
    return {
      platform: 'generic_web',
      isTv: false,
      isMobile: false,
      prefersHlsOverMp4: false,
      supportsHevc: false,
      supportsEac3: false,
      isHttpsOrigin: false,
    };
  }

  const cap = deviceCapabilityDetector.detect();

  let platform: PlaybackPlatform = 'generic_web';
  if (cap.platform === 'fire_tv') platform = 'firetv';
  else if (cap.os === 'tizen') platform = 'smart_tv_tizen';
  else if (cap.os === 'webos') platform = 'smart_tv_webos';
  else if (cap.platform === 'ios') platform = 'ios_safari';
  else if (cap.platform === 'android_mobile') platform = 'android_mobile';
  else if (cap.browser === 'safari') platform = 'desktop_safari';
  else platform = 'desktop_chrome';

  return {
    platform,
    isTv: cap.isTv,
    isMobile: cap.isMobile,
    prefersHlsOverMp4: cap.prefersHls,
    supportsHevc: cap.videoCodecs.hevc,
    supportsEac3: cap.audioCodecs.eac3,
    isHttpsOrigin: cap.isHttpsOrigin,
  };
}

/**
 * Normaliza uma URL para chave estável de cooldown preservando distinção de tokens assinados e query IDs:
 * - Token expirado (?token=OLD) NÃO bloqueia um token renovado (?token=NEW) na mesma rota!
 * - Streams diferenciados por query (?id=123 vs ?id=456) NÃO colidem!
 */
function normalizeSourceUrlKey(url: string): string {
  const trimmed = String(url || '').trim();
  const routeBasis = extractNonSecretUrlIdentityBasis(trimmed) || trimmed.split('?')[0].toLowerCase();
  const qIndex = trimmed.indexOf('?');
  const queryPart = qIndex >= 0 ? trimmed.slice(qIndex + 1) : '';
  if (queryPart) {
    return `${routeBasis}#q:${fnv1a64Hex(queryPart)}`;
  }
  return routeBasis;
}

function isExpiredOrAuthFailureReason(reason: string): boolean {
  return /\b(?:401|403|404|410)\b|expirad|expired|token|signature|assinatura|acesso negado|http_auth|expired_reference/i.test(reason || '');
}

/**
 * Marca uma fonte como temporariamente problemática após falha real de carregamento, rede ou decodificação.
 * Nunca bloqueia a rota base quando um token assinado expira — apenas aquela URL exata expirada.
 */
export function markSourceTemporarilyProblematic(url: string, reason: string): void {
  if (!url) return;
  const sanitized = sanitizePlaybackReason(reason) || 'Falha de reprodução não especificada';
  // Cancelamento voluntário pelo usuário JAMAIS marca a fonte como problemática!
  if (/cancelad[oa]|user_cancelled|abort/i.test(sanitized)) return;

  const key = normalizeSourceUrlKey(url);
  const existing = problematicSources.get(key);
  const failuresCount = (existing?.failuresCount || 0) + 1;
  const isExpiredReference = isExpiredOrAuthFailureReason(sanitized);
  const now = Date.now();
  const ttlMs = isExpiredReference ? EXPIRED_TOKEN_COOLDOWN_MS : PROBLEMATIC_COOLDOWN_MS;
  const routeBasis = extractNonSecretUrlIdentityBasis(url) || url.split('?')[0].toLowerCase();

  problematicSources.set(key, {
    url: '[redacted-url]',
    routeBasis,
    reason: sanitized,
    timestamp: now,
    expiresAt: now + ttlMs,
    failuresCount,
    isExpiredReference,
  });
}

/**
 * Verifica se a URL exata da fonte está em período de cooldown temporário.
 */
export function isSourceTemporarilyProblematic(url: string): boolean {
  if (!url) return false;
  const key = normalizeSourceUrlKey(url);
  const record = problematicSources.get(key);
  if (!record) return false;

  if (Date.now() > record.expiresAt) {
    problematicSources.delete(key);
    return false;
  }
  return true;
}

/**
 * Retorna o motivo pelo qual a fonte foi marcada como problemática.
 */
export function getProblematicSourceReason(url: string): string | undefined {
  if (!url) return undefined;
  const key = normalizeSourceUrlKey(url);
  const record = problematicSources.get(key);
  if (!record) return undefined;
  if (Date.now() > record.expiresAt) {
    problematicSources.delete(key);
    return undefined;
  }
  return record.reason;
}

/**
 * Limpa uma URL específica do cooldown (ex.: após renovação ou retry manual).
 */
export function clearProblematicSource(url: string): void {
  if (!url) return;
  problematicSources.delete(normalizeSourceUrlKey(url));
}

/**
 * Limpa registros problemáticos pertencentes à mesma rota/host (ex.: revalidação direcionada de obra).
 */
export function clearProblematicSourcesForRoute(urlOrHost: string): number {
  if (!urlOrHost) return 0;
  const basis = extractNonSecretUrlIdentityBasis(urlOrHost) || urlOrHost.trim().toLowerCase();
  let removed = 0;
  for (const [k, rec] of problematicSources.entries()) {
    if (rec.routeBasis === basis || rec.routeBasis.includes(basis)) {
      problematicSources.delete(k);
      removed += 1;
    }
  }
  return removed;
}

/**
 * Limpa todas as fontes marcadas como problemáticas (para retry forçado ou testes).
 */
export function clearProblematicSources(): void {
  problematicSources.clear();
}

/**
 * Avaliação rigorosa de prontidão técnica da fonte (Estágio 3):
 * 1. Possui URL válida e acessível.
 * 2. Não está em quarentena temporária por falha recente.
 * 3. Não viola Mixed Content (HTTP em HTTPS) a menos que use a rota de proxy segura.
 * 4. Não depende de motor local Stremio Engine inexistente/inativo.
 * 5. Não utiliza domínios estacionados, bloqueados ou assinaturas Malfoy.
 * 6. Codecs compatíveis com o perfil do dispositivo.
 */
export function isSourceTechnicallyPlayable(
  stream: StremioStream,
  profile?: DevicePlaybackProfile
): boolean {
  if (!stream || !stream.url) return false;

  let url = stream.url;
  try { url = decodeURIComponent(url); } catch {}
  const normUrl = url.toLowerCase();

  // 0. Portão eliminatório de qualidade / anti-CAM / propaganda embutida
  if (!evaluateSourceQualityEligibility(stream).eligible) {
    return false;
  }

  // 1. Quarentena transitória por falhas consecutivas nesta sessão
  if (isSourceTemporarilyProblematic(url)) {
    return false;
  }

  // 2. Dependência de Stremio Engine local / Torrents
  const requiresLocalEngine = Boolean(stream.isTorrent) ||
    /(?:^|[/:])(?:localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/i.test(normUrl) ||
    Boolean(stream.infoHash);

  if (requiresLocalEngine) {
    // Se a fonte depende do motor local, só é tecnicamente pronta se o motor foi confirmado
    return stream.behaviorHints?.notWebReady === false;
  }

  const effectiveProfile = profile || getDevicePlaybackProfile();

  // 3. Proteção contra Mixed Content em conexões HTTPS
  if (effectiveProfile.isHttpsOrigin && normUrl.startsWith('http://') && !normUrl.includes('/api/proxy')) {
    // Requisição HTTP pura em página HTTPS será bloqueada pelo navegador (Mixed Content)
    return false;
  }

  // 4. Domínios estacionados ou corrompidos
  if (normUrl.includes('parklogic') || normUrl.includes('superflixapi.top') || normUrl.includes('hugedomains')) {
    return false;
  }

  // 5. Filtro de assinaturas Malfoy conhecidas por corromper episódios
  const streamTitle = `${stream.name || ''} ${stream.title || ''}`.toLowerCase();
  if (streamTitle.includes('malfoy') || streamTitle.includes('🐉')) {
    return false;
  }

  // 6. Compatibilidade de container e rejeição de páginas arbitrárias / embeds
  const isHls = normUrl.includes('.m3u8') || stream.sourceType === 'hls';
  const isDash = normUrl.includes('.mpd') || stream.sourceType === 'dash';
  const isDirectVideo = normUrl.includes('.mp4') || normUrl.includes('.webm') || normUrl.includes('.ogv') ||
    normUrl.includes('.mkv') || normUrl.includes('/api/proxy') || stream.sourceType === 'mp4' || stream.isDirectVideo === true;

  // URLs que apontam para embeds, páginas HTML arbitrárias de terceiros ou rotas web /watch/ não são reproduzíveis nativamente
  const isEmbedOrIframe = normUrl.includes('embed') || normUrl.includes('iframe') || normUrl.includes('playerflix');
  const isHtmlPage = (normUrl.includes('.html') || normUrl.includes('.php')) && !isHls && !isDash;
  const isWebWatchPage = normUrl.includes('youtube.com/watch') || normUrl.includes('vimeo.com/watch') || normUrl.includes('dailymotion.com/video') || normUrl.includes('/watch/');

  if (isEmbedOrIframe || isHtmlPage || isWebWatchPage) {
    return false;
  }

  // 7. Compatibilidade de áudio por dispositivo
  // Releases MP4 com áudio puro E-AC-3 sem AAC falham silenciosamente em navegadores sem passthrough
  if (!effectiveProfile.supportsEac3 && !isHls && (streamTitle.includes('e-ac-3') || streamTitle.includes('eac3')) && !streamTitle.includes('aac')) {
    // Desqualifica como tecnicamente pronto para desktop se não tiver HLS ou áudio AAC alternativo
    if (effectiveProfile.platform === 'desktop_chrome') {
      return false;
    }
  }

  return true;
}

/**
 * Função de retrocompatibilidade preservando a assinatura histórica no ecossistema.
 */
export function isSourcePlayableHere(stream: StremioStream): boolean {
  return isSourceTechnicallyPlayable(stream);
}
