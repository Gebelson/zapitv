/**
 * ZapiTV — Stable, Non-Secret Media Source Identity & Continuity Store
 *
 * Responsabilidades:
 * 1. Construir identificadores estáveis de mídia/versão (`sourceRef`, `sourceFingerprint`, `versionSignature`)
 *    SEM JAMAIS persistir URLs assinadas, tokens, cookies, credenciais ou dados pessoais.
 * 2. Distinguir com precisão dois arquivos diferentes com mesmo título, nome, resolução e provedor,
 *    ao mesmo tempo que reconhece a mesma versão após renovação de token expirado (?token=NEW ou /r/hf_<novo>).
 * 3. Manter a memória local persistente da última versão confirmada por (perfil, obra canônica, temporada, episódio),
 *    sempre revalidando entradas legadas pela política central anti-CAM antes de reutilizá-las.
 */

import type { StremioStream } from '../stremio/stremioTypes';
import {
  evaluateSourceQualityEligibility,
  sanitizeDiagnosticString,
  type QualityConfidenceLevel,
  type QualitySourceOrigin,
  type ReleaseTier
} from '../quality/mediaQualityPolicy';

export interface StableSourceIdentityDescriptor {
  providerId: string;
  sourceRef: string;
  sourceFingerprint: string;
  providerFileId: string;
  format: string;
  releaseTier: ReleaseTier;
  declaredQuality: string | null;
  sourceOrigin: QualitySourceOrigin;
  qualityConfidence: QualityConfidenceLevel;
  eligible: boolean;
}

export interface ConfirmedMediaVersionRecord {
  scopeKey: string;
  canonicalId: string;
  mediaType: 'movie' | 'series' | 'anime';
  season: number;
  episode: number;
  providerId: string;
  sourceRef: string;
  sourceFingerprint: string;
  providerFileId: string;
  format: string;
  releaseTier: ReleaseTier;
  sourceOrigin: QualitySourceOrigin;
  qualityConfidence: QualityConfidenceLevel;
  observedWidth?: number;
  observedHeight?: number;
  observedDurationSec?: number;
  observedVideoCodec?: string;
  observedAudioCodec?: string;
  observedAudioLanguage?: string;
  observedAudioTracks?: string[];
  deviceProfileKey?: string;
  confirmedPlaybacks: number;
  lastConfirmedAt: number;
  expiresAt: number;
}

const CONTINUITY_STORAGE_KEY = 'zapitv_confirmed_media_versions_v1';
const CONTINUITY_MAX_RECORDS = 200;
const CONTINUITY_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 dias

const VOLATILE_OR_SECRET_QUERY_KEYS = new Set([
  'token', 'sig', 'signature', 'auth', 'authorization', 'key', 'apikey', 'api_key',
  'cookie', 'session', 'jwt', 'expires', 'exp', 'expire', 'hmac', 'secret', 'pass',
  'password', 'bearer', 'nonce', 'ts', 't', 'timestamp', 'hash', 'sign', 'hdnts',
  'policy', 'key-pair-id', 'md5', 'st', 'e', 'ip', 'uid', 'user', 'email', 'mail',
  'x-amz-signature', 'x-amz-credential', 'x-amz-date', 'x-amz-expires', 'x-amz-security-token',
  'x-goog-signature', 'x-goog-credential', 'x-goog-date', 'x-goog-expires', 'x-goog-algorithm'
]);

const ALLOWED_IDENTITY_QUERY_KEYS = new Set([
  'id', 'file', 'fid', 'v', 'video', 'vid', 'media', 'mid', 'cid', 'stream', 'sid',
  'quality', 'q', 'res', 'server', 'srv', 'track', 'lang', 'audio', 's', 'season', 'ep', 'episode', 'part', 'edition'
]);

/**
 * Hash determinístico FNV-1a 64-bit (duas metades de 32 bits -> 16 chars hex).
 * Irreversível, rápido e sem dependência de APIs assíncronas de WebCrypto.
 */
export function fnv1a64Hex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (c + i) & 0xff;
    h2 = Math.imul(h2, 0x01000193);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

/**
 * Limpa segmento para uso em `sourceRef` de 4 partes (JAMAIS contém `|`, URLs ou tokens).
 */
export function cleanSourceRefSegment(value: string | undefined, maxLen = 105): string {
  return String(value || '')
    .replace(/\|/g, ' ')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/(?:token|key|auth|signature|expires|cookie|session|jwt|bearer)\s*[:=]\s*\S+/gi, '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/**
 * Normaliza o formato de mídia para um conjunto canônico seguro.
 */
export function normalizeMediaFormatToken(stream: Partial<StremioStream>): string {
  const raw = String(stream.sourceType || '').trim().toLowerCase();
  if (raw === 'hls' || raw === 'm3u8') return 'hls';
  if (raw === 'dash' || raw === 'mpd') return 'dash';
  if (raw === 'webm') return 'webm';
  if (raw === 'mkv') return 'mkv';
  if (raw === 'mp4' || raw === 'direct') return 'mp4';

  const urlNoQuery = String(stream.url || '').split('?')[0].toLowerCase();
  if (urlNoQuery.includes('.m3u8')) return 'hls';
  if (urlNoQuery.includes('.mpd')) return 'dash';
  if (urlNoQuery.endsWith('.webm')) return 'webm';
  if (urlNoQuery.endsWith('.mkv')) return 'mkv';
  if (urlNoQuery.endsWith('.mp4') || urlNoQuery.endsWith('.m4v')) return 'mp4';
  return 'mp4';
}

/**
 * Extrai estrutura canônica da URL (host + caminho sem tokens efêmeros + params de identidade não-secretos).
 * - URLs com token expirado renovado (?token=OLD -> ?token=NEW) geram a MESMA estrutura.
 * - Redirecionamentos com blob efêmero (/r/hf_<blob>) normalizam o segmento efêmero para preservar continuidade
 *   via bingeGroup/filename/provider/title.
 * - Dois arquivos diferentes no mesmo provedor (/file-a.mp4 vs /file-b.mp4, ou ?id=A vs ?id=B) geram estruturas DIFERENTES.
 */
export function extractNonSecretUrlIdentityBasis(rawUrl?: string): string {
  if (!rawUrl) return '';
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    const rawSegments = u.pathname.split('/').filter(Boolean);
    const normalizedSegments = rawSegments.map((seg, idx) => {
      const prev = idx > 0 ? rawSegments[idx - 1].toLowerCase() : '';
      // Blobs de redirecionamento efêmero rotativos (ex: FenixFlix /r/hf_<...>) ou JWTs no path
      if (
        /^hf_[a-z0-9_-]{18,}$/i.test(seg) ||
        /^eyJ[a-zA-Z0-9_-]{12,}\.[a-zA-Z0-9_-]{12,}/.test(seg) ||
        (prev === 'r' && seg.length >= 36 && /^[a-z0-9_-]+$/i.test(seg)) ||
        seg.length >= 64
      ) {
        return '<ephemeral>';
      }
      return seg.toLowerCase();
    });

    const idParams: string[] = [];
    const sortedParams = Array.from(u.searchParams.entries()).sort((a, b) => a[0].localeCompare(b[0]));
    for (const [k, v] of sortedParams) {
      const lk = k.toLowerCase();
      if (VOLATILE_OR_SECRET_QUERY_KEYS.has(lk)) continue;
      if (ALLOWED_IDENTITY_QUERY_KEYS.has(lk) && v.length > 0 && v.length <= 80 && !/https?:\/\//i.test(v)) {
        idParams.push(`${lk}=${v.toLowerCase()}`);
      }
    }

    const pathPart = normalizedSegments.join('/');
    return idParams.length > 0 ? `${host}/${pathPart}?${idParams.join('&')}` : `${host}/${pathPart}`;
  } catch {
    return '';
  }
}

/**
 * Constrói `sourceRef` compatível com o contrato de 4 partes do banco (`a|b|c|d`),
 * livre do bug de pipes `|` no nome/título de addons.
 */
export function buildSafeSourceRef(stream: StremioStream): string {
  const format = normalizeMediaFormatToken(stream);
  const qualityEval = evaluateSourceQualityEligibility(stream);
  const qualityToken = cleanSourceRefSegment(
    qualityEval.declaredQualityLabel || stream.quality || qualityEval.releaseTier,
    32
  );
  return [
    cleanSourceRefSegment(stream.name),
    cleanSourceRefSegment(stream.title),
    cleanSourceRefSegment(format, 24),
    qualityToken
  ].join('|');
}

/**
 * Constrói a identidade estável, sanitizada e sem colisão de uma fonte de vídeo.
 */
export function buildStableSourceIdentity(
  stream: StremioStream,
  context?: { targetTitle?: string; originalTitle?: string; mediaType?: 'movie' | 'series' | 'anime' }
): StableSourceIdentityDescriptor {
  const providerId = cleanSourceRefSegment(stream.providerId || 'unknown', 64) || 'unknown';
  const format = normalizeMediaFormatToken(stream);
  const qualityEval = evaluateSourceQualityEligibility(stream, context);
  const sourceRef = buildSafeSourceRef(stream);

  const bingeGroup = cleanSourceRefSegment((stream.behaviorHints as any)?.bingeGroup, 80);
  const filename = cleanSourceRefSegment((stream.behaviorHints as any)?.filename, 120);
  const urlBasis = extractNonSecretUrlIdentityBasis(stream.url);
  const torrentBasis = stream.infoHash
    ? `ih:${String(stream.infoHash).toLowerCase().slice(0, 40)}:${Number(stream.fileIdx || 0)}`
    : '';

  // Base estável de arquivo (distingue arquivos distintos mesmo com mesmo name/title/quality/providerId)
  const fileBasis = [
    providerId,
    torrentBasis || urlBasis || 'no-url',
    bingeGroup,
    filename,
    format,
    qualityEval.releaseTier
  ].join('::');

  const providerFileId = `pf_${fnv1a64Hex(fileBasis)}`;

  // Fingerprint completo da versão (combina arquivo + descritor textual limpo + tier de qualidade)
  const fullBasis = `${fileBasis}::${sourceRef}`;
  const sourceFingerprint = `fpv2_${fnv1a64Hex(fullBasis)}`;

  return {
    providerId,
    sourceRef,
    sourceFingerprint,
    providerFileId,
    format,
    releaseTier: qualityEval.releaseTier,
    declaredQuality: qualityEval.declaredQualityLabel,
    sourceOrigin: qualityEval.sourceOrigin,
    qualityConfidence: qualityEval.qualityConfidence,
    eligible: qualityEval.eligible
  };
}

/**
 * Verifica se duas URLs representam a mesma rota/arquivo com tokens distintos (renovação de URL assinada).
 */
export function isSameUnderlyingMediaRoute(urlA?: string, urlB?: string): boolean {
  if (!urlA || !urlB) return false;
  const basisA = extractNonSecretUrlIdentityBasis(urlA);
  const basisB = extractNonSecretUrlIdentityBasis(urlB);
  return Boolean(basisA && basisB && basisA === basisB);
}

/**
 * Armazenamento local persistente de continuidade da versão confirmada por (escopo, obra, temporada, episódio).
 * Nunca grava URLs, tokens, cookies ou dados pessoais; sempre revalida entradas legadas contra a política anti-CAM.
 */
class SourceContinuityStore {
  private readonly records = new Map<string, ConfirmedMediaVersionRecord>();
  private loaded = false;

  private buildKey(identity: {
    profileScope?: string;
    canonicalId: string;
    mediaType: 'movie' | 'series' | 'anime';
    season: number;
    episode: number;
  }): string {
    const scope = cleanSourceRefSegment(identity.profileScope || 'default', 48) || 'default';
    const cid = cleanSourceRefSegment(identity.canonicalId, 120);
    return `${scope}::${identity.mediaType}::${cid}::s${identity.season}::e${identity.episode}`;
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (typeof window === 'undefined' || !window.localStorage) return;
    try {
      const raw = window.localStorage.getItem(CONTINUITY_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return;
      const now = Date.now();
      for (const item of parsed) {
        if (!item || typeof item.scopeKey !== 'string' || typeof item.sourceRef !== 'string') continue;
        if (now >= Number(item.expiresAt || 0)) continue;
        // Segurança: nunca aceita registros contendo URLs/tokens/PII
        const joined = `${item.sourceRef} ${item.sourceFingerprint || ''} ${item.providerFileId || ''}`;
        if (/https?:\/\/|token=|sig=|cookie=|bearer\s|@/i.test(joined)) continue;
        // Requisito 55: registros persistidos legados de CAM/proibidos são bloqueados imediatamente após atualização
        if (item.releaseTier === 'cam_blocked' || item.releaseTier === 'cam_suspect') continue;
        const recheck = evaluateSourceQualityEligibility({
          name: item.sourceRef.split('|')[0],
          title: item.sourceRef.split('|')[1],
          quality: item.sourceRef.split('|')[3],
          providerId: item.providerId
        });
        if (!recheck.eligible) continue;
        this.records.set(item.scopeKey, item);
      }
    } catch {
      // Silencioso em storage indisponível/corrompido
    }
  }

  private persist(): void {
    if (typeof window === 'undefined' || !window.localStorage) return;
    try {
      const now = Date.now();
      const valid = Array.from(this.records.values())
        .filter(r => r.expiresAt > now && r.releaseTier !== 'cam_blocked' && r.releaseTier !== 'cam_suspect')
        .sort((a, b) => b.lastConfirmedAt - a.lastConfirmedAt)
        .slice(0, CONTINUITY_MAX_RECORDS);
      this.records.clear();
      for (const r of valid) this.records.set(r.scopeKey, r);
      window.localStorage.setItem(CONTINUITY_STORAGE_KEY, JSON.stringify(valid));
    } catch {
      // Silencioso em modo privado/quota cheia
    }
  }

  public getConfirmedVersion(identity: {
    profileScope?: string;
    canonicalId: string;
    mediaType: 'movie' | 'series' | 'anime';
    season: number;
    episode: number;
  }, now = Date.now()): ConfirmedMediaVersionRecord | null {
    this.ensureLoaded();
    const key = this.buildKey(identity);
    const rec = this.records.get(key);
    if (!rec) return null;
    if (now >= rec.expiresAt) {
      this.records.delete(key);
      return null;
    }
    if (rec.releaseTier === 'cam_blocked' || rec.releaseTier === 'cam_suspect') {
      this.records.delete(key);
      return null;
    }
    const recheck = evaluateSourceQualityEligibility({
      name: rec.sourceRef.split('|')[0],
      title: rec.sourceRef.split('|')[1],
      quality: rec.sourceRef.split('|')[3],
      providerId: rec.providerId
    });
    if (!recheck.eligible) {
      this.records.delete(key);
      this.persist();
      return null;
    }
    return rec;
  }

  public recordConfirmedVersion(
    identity: {
      profileScope?: string;
      canonicalId: string;
      mediaType: 'movie' | 'series' | 'anime';
      season: number;
      episode: number;
    },
    stream: StremioStream,
    observed: {
      observedWidth?: number;
      observedHeight?: number;
      observedDurationSec?: number;
      observedVideoCodec?: string;
      observedAudioCodec?: string;
      observedAudioLanguage?: string;
      observedAudioTracks?: string[];
      deviceProfileKey?: string;
      targetTitle?: string;
      originalTitle?: string;
    },
    now = Date.now()
  ): ConfirmedMediaVersionRecord | null {
    this.ensureLoaded();
    const desc = buildStableSourceIdentity(stream, {
      targetTitle: observed.targetTitle,
      originalTitle: observed.originalTitle,
      mediaType: identity.mediaType
    });
    // Nunca grava CAM/proibida na memória de continuidade!
    if (!desc.eligible || desc.releaseTier === 'cam_blocked' || desc.releaseTier === 'cam_suspect') {
      return null;
    }

    const scopeKey = this.buildKey(identity);
    const existing = this.records.get(scopeKey);
    const sameVersion = Boolean(existing && existing.sourceFingerprint === desc.sourceFingerprint);

    const sanitizedTracks = Array.isArray(observed.observedAudioTracks)
      ? observed.observedAudioTracks.map(t => sanitizeDiagnosticString(t, 40)).filter(Boolean).slice(0, 8)
      : undefined;

    const effectiveHeight = observed.observedHeight && observed.observedHeight > 0
      ? Math.round(observed.observedHeight)
      : existing?.observedHeight;

    let releaseTier = desc.releaseTier;
    if (effectiveHeight && effectiveHeight >= 2000) releaseTier = 'uhd_digital';
    else if (effectiveHeight && effectiveHeight >= 1000) releaseTier = 'fhd_digital';
    else if (effectiveHeight && effectiveHeight >= 680) releaseTier = 'hd_digital';

    const record: ConfirmedMediaVersionRecord = {
      scopeKey,
      canonicalId: identity.canonicalId,
      mediaType: identity.mediaType,
      season: identity.season,
      episode: identity.episode,
      providerId: desc.providerId,
      sourceRef: desc.sourceRef,
      sourceFingerprint: desc.sourceFingerprint,
      providerFileId: desc.providerFileId,
      format: desc.format,
      releaseTier,
      sourceOrigin: effectiveHeight && effectiveHeight >= 720 ? 'verified_digital' : desc.sourceOrigin,
      qualityConfidence: effectiveHeight && effectiveHeight >= 480 ? 'OBSERVED' : desc.qualityConfidence,
      observedWidth: observed.observedWidth && observed.observedWidth > 0 ? Math.round(observed.observedWidth) : existing?.observedWidth,
      observedHeight: effectiveHeight,
      observedDurationSec: observed.observedDurationSec && observed.observedDurationSec > 0 ? Math.round(observed.observedDurationSec) : existing?.observedDurationSec,
      observedVideoCodec: observed.observedVideoCodec ? sanitizeDiagnosticString(observed.observedVideoCodec, 24) : existing?.observedVideoCodec,
      observedAudioCodec: observed.observedAudioCodec ? sanitizeDiagnosticString(observed.observedAudioCodec, 24) : existing?.observedAudioCodec,
      observedAudioLanguage: observed.observedAudioLanguage ? sanitizeDiagnosticString(observed.observedAudioLanguage, 16) : existing?.observedAudioLanguage,
      observedAudioTracks: sanitizedTracks || existing?.observedAudioTracks,
      deviceProfileKey: observed.deviceProfileKey ? sanitizeDiagnosticString(observed.deviceProfileKey, 64) : existing?.deviceProfileKey,
      confirmedPlaybacks: sameVersion ? (existing!.confirmedPlaybacks + 1) : 1,
      lastConfirmedAt: now,
      expiresAt: now + CONTINUITY_TTL_MS
    };

    this.records.set(scopeKey, record);
    this.persist();
    return record;
  }

  public clearForWork(canonicalId: string): void {
    this.ensureLoaded();
    const cleanId = cleanSourceRefSegment(canonicalId, 120);
    for (const [k, rec] of this.records.entries()) {
      if (rec.canonicalId === canonicalId || k.includes(cleanId)) {
        this.records.delete(k);
      }
    }
    this.persist();
  }

  public clearAllForTest(): void {
    this.records.clear();
    this.loaded = true;
    if (typeof window !== 'undefined' && window.localStorage) {
      try { window.localStorage.removeItem(CONTINUITY_STORAGE_KEY); } catch {}
    }
  }
}

export const sourceContinuityStore = new SourceContinuityStore();
