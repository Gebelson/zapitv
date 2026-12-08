import type { StremioStream } from '../stremio/stremioTypes';
import { audioPreferenceService } from '../audio/audioPreferenceService';
import { isSourcePlayableHere } from './sourceReadiness';
import {
  buildSafeSourceRef,
  buildStableSourceIdentity,
  sourceContinuityStore,
  type ConfirmedMediaVersionRecord
} from './sourceIdentity';
import {
  evaluateSourceQualityEligibility,
  getReleaseTierRank,
  type ReleaseTier
} from '../quality/mediaQualityPolicy';

export interface SourceMemoryIdentity {
  canonicalId: string;
  mediaType: 'movie' | 'series' | 'anime';
  season: number;
  episode: number;
  profileScope?: string;
}

export interface RememberedSource {
  providerId: string;
  sourceRef: string;
  sourceFingerprint?: string | null;
  releaseTier?: ReleaseTier | 'unknown';
  observedHeight?: number | null;
  observedDurationSec?: number | null;
  observedCodec?: string | null;
  qualityVerified?: boolean;
  refVersion?: number;
  score: number;
  audioLanguage: string | null;
  quality: string | null;
  trusted: boolean;
}

// Intentionally excludes URLs, pipe collisions, and provider tokens. Match only fresh results from the same provider.
export function sourceReference(stream: StremioStream): string {
  return buildSafeSourceRef(stream);
}

const memoryCache = new Map<string, { expires: number; promise: Promise<RememberedSource[]> }>();

export function invalidateSourceMemoryCache(canonicalId?: string): void {
  if (!canonicalId) {
    memoryCache.clear();
    return;
  }
  for (const key of Array.from(memoryCache.keys())) {
    if (key.includes(canonicalId)) memoryCache.delete(key);
  }
}

export function getRememberedSources(identity: SourceMemoryIdentity): Promise<RememberedSource[]> {
  const key = JSON.stringify({
    canonicalId: identity.canonicalId,
    mediaType: identity.mediaType,
    season: identity.season,
    episode: identity.episode,
  });
  const cached = memoryCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.promise;
  const params = new URLSearchParams({
    canonicalId: identity.canonicalId,
    mediaType: identity.mediaType,
    season: String(identity.season),
    episode: String(identity.episode),
  });
  const promise = fetch(`/api/db/source-memory?${params}`, { signal: AbortSignal.timeout(1200) })
    .then(async response => response.ok ? ((await response.json()).sources as RememberedSource[]) : [])
    .then(sources => {
      // Revalida fontes legadas contra a política anti-CAM atual (Req 13 e 55)
      return (Array.isArray(sources) ? sources : []).filter(row => {
        if (row.releaseTier === 'cam_blocked' || row.releaseTier === 'cam_suspect') return false;
        const parts = String(row.sourceRef || '').split('|');
        return evaluateSourceQualityEligibility({
          name: parts[0],
          title: parts[1],
          quality: parts[3],
          providerId: row.providerId
        }).eligible;
      });
    })
    .catch(() => [] as RememberedSource[]);
  memoryCache.set(key, { expires: Date.now() + 30_000, promise });
  return promise;
}

function matchesRememberedRow(
  stream: StremioStream,
  streamId: ReturnType<typeof buildStableSourceIdentity>,
  row: RememberedSource
): boolean {
  if (row.providerId !== stream.providerId) return false;
  if (row.sourceFingerprint && row.sourceFingerprint === streamId.sourceFingerprint) return true;
  if (!row.sourceFingerprint && row.sourceRef === streamId.sourceRef) return true;
  return false;
}

/**
 * Prioriza continuidade da versão exata previamente confirmada e o histórico confiável de fontes,
 * preservando rigorosamente:
 * 1. Política eliminatória anti-CAM (nunca promove CAM nem por memória legada!)
 * 2. Prontidão técnica no dispositivo atual
 * 3. Hierarquia de idioma (Dublado PT-BR > Dual > Original)
 * 4. Tier de qualidade digital (nunca rebaixa Full HD para SD/unverified apenas por tie-breaker)
 * 5. Continuidade da versão exata previamente assistida (fingerprint/providerFileId)
 */
export function prioritizeRememberedSources(
  streams: StremioStream[],
  remembered: RememberedSource[],
  confirmedVersion?: ConfirmedMediaVersionRecord | null
): StremioStream[] {
  if (!streams || streams.length === 0) return [];

  // 1. Portão eliminatório anti-CAM antes de qualquer reordenação por memória
  const eligibleStreams = streams.filter(s => evaluateSourceQualityEligibility(s).eligible);
  if (eligibleStreams.length < 2) return eligibleStreams;

  const hasConfirmed = Boolean(confirmedVersion && confirmedVersion.releaseTier !== 'cam_blocked' && confirmedVersion.releaseTier !== 'cam_suspect');
  const eligibleRemembered = (remembered || []).filter(row =>
    row.score > 0 && row.releaseTier !== 'cam_blocked' && row.releaseTier !== 'cam_suspect'
  );
  if (!hasConfirmed && eligibleRemembered.length === 0) return eligibleStreams;

  const annotated = eligibleStreams.map((stream, index) => {
    const idDesc = buildStableSourceIdentity(stream);
    const ready = isSourcePlayableHere(stream);
    const tier = (stream as any)._smartPriority || ({ dubbed_ptbr: 1, dual_audio: 2, original: 3, foreign: 6 }[audioPreferenceService.analyzeAudio(stream).tier]);
    const releaseRank = getReleaseTierRank(idDesc.releaseTier);

    // Continuidade da versão exata previamente confirmada pelo usuário
    let exactContinuityRank = 0;
    if (hasConfirmed && confirmedVersion) {
      if (idDesc.sourceFingerprint === confirmedVersion.sourceFingerprint) {
        exactContinuityRank = 3;
      } else if (idDesc.providerFileId === confirmedVersion.providerFileId) {
        exactContinuityRank = 2;
      } else if (idDesc.providerId === confirmedVersion.providerId && idDesc.sourceRef === confirmedVersion.sourceRef) {
        exactContinuityRank = 1;
      }
    }

    // Pontuação coletiva da memória do servidor (apenas match por fingerprint/sourceRef exato, nunca provider-only!)
    let memScore = 0;
    for (const row of eligibleRemembered) {
      if (matchesRememberedRow(stream, idDesc, row)) {
        const weight = row.trusted ? 1 : 0.25;
        memScore = Math.max(memScore, row.score * weight);
      }
    }

    return {
      stream,
      index,
      ready,
      tier,
      releaseRank,
      exactContinuityRank,
      memScore,
      smartScore: Number((stream as any)._smartScore || 0)
    };
  });

  annotated.sort((a, b) => {
    if (a.ready !== b.ready) return a.ready ? -1 : 1;
    // Continuidade exata da versão previamente confirmada vence dentro da prontidão técnica
    if (a.exactContinuityRank !== b.exactContinuityRank) {
      return b.exactContinuityRank - a.exactContinuityRank;
    }
    // Preserva hierarquia de idioma e legendas
    if (a.tier !== b.tier) return a.tier - b.tier;
    // Preserva integridade de tier de qualidade (não rebaixa FHD/4K para SD/unverified via tie-break)
    if (a.releaseRank !== b.releaseRank) return b.releaseRank - a.releaseRank;
    // Desempate por memória coletiva confiável da mesma versão/arquivo
    if (a.memScore !== b.memScore) return b.memScore - a.memScore;
    if (a.smartScore !== b.smartScore) return b.smartScore - a.smartScore;
    return a.index - b.index;
  });

  return annotated.map(entry => entry.stream);
}

export async function startSourceEvidence(identity: SourceMemoryIdentity, stream: StremioStream): Promise<string | null> {
  if (!stream.providerId || !stream.url || stream.isTorrent) return null;
  const desc = buildStableSourceIdentity(stream, { mediaType: identity.mediaType });
  if (!desc.eligible) return null;
  try {
    const response = await fetch('/api/db/source-memory/tickets', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        canonicalId: identity.canonicalId,
        mediaType: identity.mediaType,
        season: identity.season,
        episode: identity.episode,
        providerId: stream.providerId,
        sourceRef: desc.sourceRef,
        format: desc.format,
        refVersion: 2,
        sourceFingerprint: desc.sourceFingerprint,
        releaseTier: desc.releaseTier,
        declaredQuality: desc.declaredQuality || undefined,
      }),
      signal: AbortSignal.timeout(1800),
    });
    if (!response.ok) return null;
    return (await response.json()).ticket || null;
  } catch { return null; }
}

export function reportSourceEvidence(
  ticket: string,
  outcome: 'success' | 'startup_failure' | 'playback_failure',
  detail?: {
    startupMs?: number;
    audioLanguage?: string;
    quality?: string;
    observedHeight?: number;
    observedDurationSec?: number;
    observedCodec?: string;
    releaseTier?: ReleaseTier;
    failureCategory?: string;
    canonicalId?: string;
  }
): void {
  if (detail?.canonicalId) {
    invalidateSourceMemoryCache(detail.canonicalId);
  }
  const payload = {
    ticket,
    outcome,
    startupMs: detail?.startupMs,
    audioLanguage: detail?.audioLanguage,
    quality: detail?.quality,
    observedHeight: detail?.observedHeight,
    observedDurationSec: detail?.observedDurationSec,
    observedCodec: detail?.observedCodec,
    releaseTier: detail?.releaseTier,
    failureCategory: detail?.failureCategory,
  };
  fetch('/api/db/source-memory/evidence', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    keepalive: true,
    signal: AbortSignal.timeout(1800),
  }).catch(() => {});
}

export { sourceContinuityStore };
