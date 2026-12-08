import { randomUUID } from 'node:crypto';
import { and, desc, eq, gt, isNull, lt, sql } from 'drizzle-orm';
import type { Database } from './client';
import { sourceEvidenceTickets, sourceReliability } from './schema';
import { evaluateSourceQualityEligibility } from '../../core/quality/mediaQualityPolicy';

export type SourceIdentity = { canonicalId: string; mediaType: 'movie' | 'series' | 'anime'; season: number; episode: number };
export type SourceDescriptor = SourceIdentity & {
  providerId: string;
  sourceRef: string;
  format: string;
  refVersion?: number;
  sourceFingerprint?: string;
  releaseTier?: string;
  declaredQuality?: string;
};
export type SourceOutcome = 'success' | 'startup_failure' | 'playback_failure';

const ALLOWED_FORMATS = new Set(['hls', 'mp4', 'dash', 'webm', 'm3u8', 'mkv', 'direct', 'unknown']);
const ALLOWED_RELEASE_TIERS = new Set(['uhd_digital', 'fhd_digital', 'hd_digital', 'sd_digital', 'unverified', 'unknown']);
const NON_PUNITIVE_FAILURE_CATEGORIES = new Set([
  'EXPIRED_REFERENCE',
  'HTTP_AUTH',
  'HTTP_RATE_LIMITED',
  'TIMEOUT',
  'TRANSIENT_NETWORK',
  'USER_CANCELLED',
]);
const TICKET_TTL_MS = 15 * 60 * 1000; // 15 minutos (cobre pausa e intro sem perder evidência)

const permittedProviders = new Set([
  'zapitv-show-subtitle-pt-br', 'zapitv-mico-leao-dublado', 'froststream-http',
  'fenixflix-animes', 'torrentio-brazuca', 'torrentio-global', 'magnetflix-animes',
  'zapitv-cinema-aberto', 'zapitv-archive-org', 'zapitv-wikimedia-commons',
  'zapitv-open-culture', 'zapitv-blender-open', 'zapitv-public-domain',
  'stremio-public-domain-web', 'cinetorrent-pt', 'thepiratebay-plus',
  'brazuca-torrents', 'orion-addon', 'my-cine', 'aiostreams',
  'zapitv-verified', 'zapitv-series', 'zapitv-catalog',
]);

function isProhibitedSourceRef(sourceRef: string, releaseTier?: string | null): boolean {
  if (releaseTier === 'cam_blocked' || releaseTier === 'cam_suspect') return true;
  const parts = String(sourceRef || '').split('|');
  const qualityCheck = evaluateSourceQualityEligibility({
    name: parts[0] || '',
    title: parts[1] || '',
    quality: parts[3] || ''
  });
  return !qualityCheck.eligible;
}

export function validSourceIdentity(value: any): value is SourceIdentity {
  if (!value || !['movie', 'series', 'anime'].includes(value.mediaType) ||
      !Number.isInteger(value.season) || !Number.isInteger(value.episode) ||
      value.season < 0 || value.season > 99 || value.episode < 0 || value.episode > 999 ||
      typeof value.canonicalId !== 'string' || value.canonicalId.length > 160) return false;
  const match = value.canonicalId.match(/^(movie|series|anime):(imdb|tmdb|anilist|local):([a-z0-9._-]+)(?::s(\d{2,3}):e(\d{2,3}))?$/);
  if (!match || match[1] !== value.mediaType) return false;
  if (match[4] || match[5]) return Number(match[4]) === value.season && Number(match[5]) === value.episode;
  return value.season === 0 && value.episode === 0;
}

export function validSourceDescriptor(value: any): value is SourceDescriptor {
  if (!validSourceIdentity(value)) return false;
  const descriptor = value as SourceDescriptor;
  const hasSecret = /https?:\/\/|(?:token|auth|signature|cookie|session|jwt|bearer)\s*[:=]/i.test(
    `${descriptor.sourceRef || ''} ${descriptor.sourceFingerprint || ''}`
  );
  if (hasSecret) return false;
  if (descriptor.sourceFingerprint !== undefined && (
    typeof descriptor.sourceFingerprint !== 'string' ||
    descriptor.sourceFingerprint.length > 80 ||
    !/^[a-z0-9:_-]+$/i.test(descriptor.sourceFingerprint)
  )) return false;
  if (descriptor.releaseTier !== undefined && !ALLOWED_RELEASE_TIERS.has(descriptor.releaseTier)) return false;
  if (isProhibitedSourceRef(descriptor.sourceRef, descriptor.releaseTier)) return false;

  return permittedProviders.has(descriptor.providerId) &&
    typeof descriptor.sourceRef === 'string' && descriptor.sourceRef.length >= 4 && descriptor.sourceRef.length <= 450 &&
    descriptor.sourceRef.split('|').length === 4 &&
    ALLOWED_FORMATS.has(descriptor.format);
}

export function reliabilityScore(row: typeof sourceReliability.$inferSelect, now = Date.now()): number {
  if (row.successes < 1 || row.expiresAt <= now || !row.lastSuccessAt) return 0;
  if (isProhibitedSourceRef(row.sourceRef, row.releaseTier)) return 0;
  const failures = row.startupFailures + row.playbackFailures * 1.5;
  const successRate = row.successes / (row.successes + failures + 2);
  const ageDays = Math.max(0, now - row.lastSuccessAt) / 86_400_000;
  const freshness = Math.pow(0.5, ageDays / 7);
  const progressiveTrust = Math.min(1, 0.25 + row.successes * 0.075);
  const isNonPunitiveFailure = Boolean(row.lastFailureCategory && NON_PUNITIVE_FAILURE_CATEGORIES.has(row.lastFailureCategory));
  const recentFailurePenalty = (!isNonPunitiveFailure && row.lastFailureAt && now - row.lastFailureAt < 86_400_000) ? 0.45 : 1;
  const speed = row.averageStartupMs ? Math.max(0, 12 - row.averageStartupMs / 1000) : 0;
  const language = row.audioLanguage === 'pt-BR' ? 12 : 0;
  const quality = row.quality === '4K' ? 6 : row.quality === '1080p' ? 5 : row.quality === '720p' ? 2 : 0;
  const verifiedBonus = row.qualityVerified === 1 ? 6 : 0;
  return Math.max(0, Math.round((100 * successRate * freshness * progressiveTrust * recentFailurePenalty + speed + language + quality + verifiedBonus) * 10) / 10);
}

const v2SchemaCache = new WeakMap<Database, boolean>();

async function hasSourceMemoryV2Schema(connection: Database): Promise<boolean> {
  const cached = v2SchemaCache.get(connection);
  if (cached !== undefined) return cached;
  try {
    const info = await connection.client.execute('PRAGMA table_info("source_reliability")');
    const cols = new Set(info.rows.map(r => String(r.name)));
    const ready = cols.has('ref_version') && cols.has('source_fingerprint') && cols.has('release_tier') && cols.has('quality_verified');
    v2SchemaCache.set(connection, ready);
    return ready;
  } catch {
    return false;
  }
}

export async function listRememberedSources(connection: Database, identity: SourceIdentity) {
  const now = Date.now();
  const v2 = await hasSourceMemoryV2Schema(connection);
  if (!v2) {
    const legacy = await connection.client.execute({
      sql: `SELECT provider_id, source_ref, audio_language, quality, successes, startup_failures, playback_failures, last_success_at, last_failure_at, average_startup_ms, expires_at
            FROM source_reliability
            WHERE canonical_id = ? AND media_type = ? AND season = ? AND episode = ? AND expires_at > ? AND successes > 0
            ORDER BY last_success_at DESC LIMIT 30`,
      args: [identity.canonicalId, identity.mediaType, identity.season, identity.episode, now],
    });
    return legacy.rows
      .filter(r => !isProhibitedSourceRef(String(r.source_ref || ''), null))
      .map(r => ({
        providerId: String(r.provider_id),
        sourceRef: String(r.source_ref),
        sourceFingerprint: null as string | null,
        releaseTier: 'unknown' as const,
        observedHeight: null as number | null,
        observedDurationSec: null as number | null,
        observedCodec: null as string | null,
        qualityVerified: false,
        refVersion: 1,
        audioLanguage: r.audio_language ? String(r.audio_language) : null,
        quality: r.quality ? String(r.quality) : null,
        trusted: Number(r.successes || 0) >= 3,
        score: reliabilityScore({
          canonicalId: identity.canonicalId,
          mediaType: identity.mediaType,
          season: identity.season,
          episode: identity.episode,
          providerId: String(r.provider_id),
          sourceRef: String(r.source_ref),
          format: 'mp4',
          audioLanguage: r.audio_language ? String(r.audio_language) : null,
          quality: r.quality ? String(r.quality) : null,
          successes: Number(r.successes || 0),
          startupFailures: Number(r.startup_failures || 0),
          playbackFailures: Number(r.playback_failures || 0),
          lastSuccessAt: r.last_success_at ? Number(r.last_success_at) : null,
          lastFailureAt: r.last_failure_at ? Number(r.last_failure_at) : null,
          averageStartupMs: r.average_startup_ms ? Number(r.average_startup_ms) : null,
          status: 'healthy',
          expiresAt: Number(r.expires_at || 0),
          updatedAt: now,
          refVersion: 1,
          sourceFingerprint: null,
          releaseTier: 'unknown',
          observedHeight: null,
          observedDurationSec: null,
          observedCodec: null,
          consecutiveFailures: 0,
          lastFailureCategory: null,
          qualityVerified: 0,
        }, now),
      }))
      .filter(row => row.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 8);
  }

  const rows = await connection.db.select().from(sourceReliability).where(and(
    eq(sourceReliability.canonicalId, identity.canonicalId),
    eq(sourceReliability.mediaType, identity.mediaType),
    eq(sourceReliability.season, identity.season),
    eq(sourceReliability.episode, identity.episode),
    gt(sourceReliability.expiresAt, now),
    gt(sourceReliability.successes, 0),
  )).orderBy(desc(sourceReliability.lastSuccessAt)).limit(30);
  const eligibleRows = rows
    .filter(row => !isProhibitedSourceRef(row.sourceRef, row.releaseTier))
    .map(row => ({
      providerId: row.providerId,
      sourceRef: row.sourceRef,
      sourceFingerprint: row.sourceFingerprint || null,
      releaseTier: row.releaseTier || 'unknown',
      observedHeight: row.observedHeight ?? null,
      observedDurationSec: row.observedDurationSec ?? null,
      observedCodec: row.observedCodec || null,
      qualityVerified: row.qualityVerified === 1,
      refVersion: row.refVersion ?? 1,
      audioLanguage: row.audioLanguage,
      quality: row.quality,
      trusted: row.successes >= 3 || row.qualityVerified === 1,
      score: reliabilityScore(row, now),
    }))
    .filter(row => row.score > 0);

  const hasV2 = eligibleRows.some(r => r.refVersion >= 2);
  const filtered = hasV2 ? eligibleRows.filter(r => r.refVersion >= 2) : eligibleRows;
  return filtered.sort((a, b) => b.score - a.score).slice(0, 8);
}

let ticketInsertions = 0;
export async function issueSourceTicket(connection: Database, descriptor: SourceDescriptor): Promise<string> {
  const now = Date.now();
  const ticket = randomUUID();
  const normalizedFormat = descriptor.format === 'm3u8' ? 'hls' : (descriptor.format === 'direct' ? 'mp4' : descriptor.format);
  const v2 = await hasSourceMemoryV2Schema(connection);
  if (!v2) {
    await connection.client.execute({
      sql: `INSERT INTO source_evidence_tickets (id, canonical_id, media_type, season, episode, provider_id, source_ref, format, issued_at, outcome)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      args: [ticket, descriptor.canonicalId, descriptor.mediaType, descriptor.season, descriptor.episode, descriptor.providerId, descriptor.sourceRef, normalizedFormat, now],
    });
  } else {
    await connection.db.insert(sourceEvidenceTickets).values({
      canonicalId: descriptor.canonicalId,
      mediaType: descriptor.mediaType,
      season: descriptor.season,
      episode: descriptor.episode,
      providerId: descriptor.providerId,
      sourceRef: descriptor.sourceRef,
      format: normalizedFormat,
      refVersion: descriptor.refVersion && descriptor.refVersion >= 2 ? 2 : (descriptor.sourceFingerprint ? 2 : 1),
      sourceFingerprint: descriptor.sourceFingerprint || null,
      releaseTier: descriptor.releaseTier || 'unknown',
      declaredQuality: descriptor.declaredQuality ? String(descriptor.declaredQuality).slice(0, 16) : null,
      id: ticket,
      issuedAt: now,
      outcome: null,
    });
  }
  if (++ticketInsertions % 50 === 0) {
    connection.db.delete(sourceEvidenceTickets).where(lt(sourceEvidenceTickets.issuedAt, now - 86_400_000)).catch(() => {});
  }
  return ticket;
}

const writeQueues = new WeakMap<Database, Promise<unknown>>();

export interface SourceEvidenceDetail {
  startupMs?: number;
  audioLanguage?: string;
  quality?: string;
  observedHeight?: number;
  observedDurationSec?: number;
  observedCodec?: string;
  releaseTier?: string;
  failureCategory?: string;
}

export function recordSourceEvidence(
  connection: Database,
  ticketId: string,
  outcome: SourceOutcome,
  detail: SourceEvidenceDetail
): Promise<'recorded' | 'invalid'> {
  const previous = writeQueues.get(connection) || Promise.resolve();
  const work = previous.catch(() => {}).then(() => recordSourceEvidenceTransaction(connection, ticketId, outcome, detail));
  writeQueues.set(connection, work.then(() => undefined, () => undefined));
  return work;
}

async function recordSourceEvidenceTransaction(
  connection: Database,
  ticketId: string,
  outcome: SourceOutcome,
  detail: SourceEvidenceDetail
): Promise<'recorded' | 'invalid'> {
  const now = Date.now();
  const v2 = await hasSourceMemoryV2Schema(connection);
  if (!v2) {
    const ticketRes = await connection.client.execute({
      sql: `SELECT id, canonical_id, media_type, season, episode, provider_id, source_ref, format, issued_at
            FROM source_evidence_tickets
            WHERE id = ? AND outcome IS NULL AND issued_at > ? LIMIT 1`,
      args: [ticketId, now - TICKET_TTL_MS],
    });
    const row = ticketRes.rows[0];
    if (!row || (outcome === 'success' && now - Number(row.issued_at || 0) < 5_000)) return 'invalid';
    if (isProhibitedSourceRef(String(row.source_ref || ''), detail.releaseTier)) return 'invalid';
    const claimRes = await connection.client.execute({
      sql: `UPDATE source_evidence_tickets SET outcome = ? WHERE id = ? AND outcome IS NULL`,
      args: [outcome, ticketId],
    });
    if ((claimRes.rowsAffected || 0) !== 1) return 'invalid';
    const failureCategory = typeof detail.failureCategory === 'string' && /^[A-Z0-9_]{2,40}$/.test(detail.failureCategory)
      ? detail.failureCategory : null;
    if (outcome !== 'success' && failureCategory && NON_PUNITIVE_FAILURE_CATEGORIES.has(failureCategory)) {
      return 'recorded';
    }
    const startupMs = Number.isFinite(detail.startupMs) && detail.startupMs! >= 0 && detail.startupMs! <= 60_000
      ? Math.round(detail.startupMs!) : null;
    const audioLanguage = ['pt-BR', 'en', 'ja', 'es'].includes(detail.audioLanguage || '') ? detail.audioLanguage : null;
    const quality = ['4K', '1080p', '720p', '480p', 'HD', 'SD'].includes(detail.quality || '') ? detail.quality : null;
    const isSuccess = outcome === 'success';
    await connection.client.execute({
      sql: `INSERT INTO source_reliability (canonical_id, media_type, season, episode, provider_id, source_ref, format, audio_language, quality, successes, startup_failures, playback_failures, last_success_at, last_failure_at, average_startup_ms, status, expires_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (canonical_id, media_type, season, episode, provider_id, source_ref) DO UPDATE SET
              successes = successes + excluded.successes,
              startup_failures = startup_failures + excluded.startup_failures,
              playback_failures = playback_failures + excluded.playback_failures,
              last_success_at = COALESCE(excluded.last_success_at, last_success_at),
              last_failure_at = COALESCE(excluded.last_failure_at, last_failure_at),
              audio_language = COALESCE(excluded.audio_language, audio_language),
              quality = COALESCE(excluded.quality, quality),
              status = CASE WHEN excluded.successes > 0 THEN 'healthy' ELSE 'degraded' END,
              expires_at = excluded.expires_at,
              updated_at = excluded.updated_at`,
      args: [
        String(row.canonical_id), String(row.media_type), Number(row.season), Number(row.episode),
        String(row.provider_id), String(row.source_ref), String(row.format),
        isSuccess ? audioLanguage : null, isSuccess ? quality : null,
        isSuccess ? 1 : 0, outcome === 'startup_failure' ? 1 : 0, outcome === 'playback_failure' ? 1 : 0,
        isSuccess ? now : null, isSuccess ? null : now, isSuccess ? startupMs : null,
        isSuccess ? 'provisional' : 'degraded', now + (isSuccess ? 7 : 1) * 86_400_000, now,
      ],
    });
    return 'recorded';
  }

  return connection.db.transaction(async tx => {
    const [ticket] = await tx.select().from(sourceEvidenceTickets).where(and(
      eq(sourceEvidenceTickets.id, ticketId), isNull(sourceEvidenceTickets.outcome),
      gt(sourceEvidenceTickets.issuedAt, now - TICKET_TTL_MS),
    )).limit(1);
    if (!ticket || (outcome === 'success' && now - ticket.issuedAt < 5_000)) return 'invalid';
    if (isProhibitedSourceRef(ticket.sourceRef, detail.releaseTier || ticket.releaseTier)) return 'invalid';

    const claimed = await tx.update(sourceEvidenceTickets).set({ outcome }).where(and(
      eq(sourceEvidenceTickets.id, ticketId), isNull(sourceEvidenceTickets.outcome),
    )).returning({ id: sourceEvidenceTickets.id });
    if (claimed.length !== 1) return 'invalid';

    const failureCategory = typeof detail.failureCategory === 'string' && /^[A-Z0-9_]{2,40}$/.test(detail.failureCategory)
      ? detail.failureCategory
      : null;

    // Falhas transitórias / token expirado / cancelamento voluntário NÃO degradam confiabilidade histórica!
    if (outcome !== 'success' && failureCategory && NON_PUNITIVE_FAILURE_CATEGORIES.has(failureCategory)) {
      return 'recorded';
    }

    const identity = {
      canonicalId: ticket.canonicalId, mediaType: ticket.mediaType,
      season: ticket.season, episode: ticket.episode,
      providerId: ticket.providerId, sourceRef: ticket.sourceRef,
    };
    const startupMs = Number.isFinite(detail.startupMs) && detail.startupMs! >= 0 && detail.startupMs! <= 60_000
      ? Math.round(detail.startupMs!) : null;
    const audioLanguage = ['pt-BR', 'en', 'ja', 'es'].includes(detail.audioLanguage || '') ? detail.audioLanguage : null;
    const quality = ['4K', '1080p', '720p', '480p', 'HD', 'SD'].includes(detail.quality || '') ? detail.quality : null;
    const observedHeight = Number.isFinite(detail.observedHeight) && detail.observedHeight! >= 144 && detail.observedHeight! <= 4320
      ? Math.round(detail.observedHeight!) : null;
    const observedDurationSec = Number.isFinite(detail.observedDurationSec) && detail.observedDurationSec! >= 30 && detail.observedDurationSec! <= 43_200
      ? Math.round(detail.observedDurationSec!) : null;
    const observedCodec = typeof detail.observedCodec === 'string' && /^[a-z0-9:._-]{2,40}$/i.test(detail.observedCodec)
      ? detail.observedCodec.toLowerCase() : null;
    const releaseTier = detail.releaseTier && ALLOWED_RELEASE_TIERS.has(detail.releaseTier)
      ? detail.releaseTier
      : (ticket.releaseTier && ALLOWED_RELEASE_TIERS.has(ticket.releaseTier) ? ticket.releaseTier : 'unknown');

    const isSuccess = outcome === 'success';
    const qualityVerified = isSuccess && observedHeight !== null && observedHeight >= 720 ? 1 : 0;

    await tx.insert(sourceReliability).values({
      ...identity,
      format: ticket.format,
      audioLanguage: isSuccess ? audioLanguage : null,
      quality: isSuccess ? quality : null,
      successes: isSuccess ? 1 : 0,
      startupFailures: outcome === 'startup_failure' ? 1 : 0,
      playbackFailures: outcome === 'playback_failure' ? 1 : 0,
      lastSuccessAt: isSuccess ? now : null,
      lastFailureAt: isSuccess ? null : now,
      averageStartupMs: isSuccess ? startupMs : null,
      status: isSuccess ? 'provisional' : 'degraded',
      expiresAt: now + (isSuccess ? 7 : 1) * 86_400_000,
      updatedAt: now,
      refVersion: ticket.refVersion ?? 1,
      sourceFingerprint: ticket.sourceFingerprint || null,
      releaseTier,
      observedHeight: isSuccess ? observedHeight : null,
      observedDurationSec: isSuccess ? observedDurationSec : null,
      observedCodec: isSuccess ? observedCodec : null,
      consecutiveFailures: isSuccess ? 0 : 1,
      lastFailureCategory: isSuccess ? null : failureCategory,
      qualityVerified,
    }).onConflictDoUpdate({
      target: [sourceReliability.canonicalId, sourceReliability.mediaType, sourceReliability.season,
        sourceReliability.episode, sourceReliability.providerId, sourceReliability.sourceRef],
      set: {
        successes: sql`${sourceReliability.successes} + ${isSuccess ? 1 : 0}`,
        startupFailures: sql`${sourceReliability.startupFailures} + ${outcome === 'startup_failure' ? 1 : 0}`,
        playbackFailures: sql`${sourceReliability.playbackFailures} + ${outcome === 'playback_failure' ? 1 : 0}`,
        lastSuccessAt: isSuccess ? now : sql`${sourceReliability.lastSuccessAt}`,
        lastFailureAt: isSuccess ? sql`${sourceReliability.lastFailureAt}` : now,
        audioLanguage: isSuccess && audioLanguage ? audioLanguage : sql`${sourceReliability.audioLanguage}`,
        quality: isSuccess && quality ? quality : sql`${sourceReliability.quality}`,
        averageStartupMs: isSuccess && startupMs !== null
          ? sql`CASE WHEN ${sourceReliability.averageStartupMs} IS NULL THEN ${startupMs} ELSE CAST((${sourceReliability.averageStartupMs} * ${sourceReliability.successes} + ${startupMs}) / (${sourceReliability.successes} + 1) AS INTEGER) END`
          : sql`${sourceReliability.averageStartupMs}`,
        status: isSuccess ? sql`CASE WHEN ${sourceReliability.successes} >= 1 THEN 'healthy' ELSE 'provisional' END` : 'degraded',
        expiresAt: now + (isSuccess ? 7 : 1) * 86_400_000,
        updatedAt: now,
        refVersion: sql`MAX(${sourceReliability.refVersion}, ${ticket.refVersion ?? 1})`,
        sourceFingerprint: ticket.sourceFingerprint ? ticket.sourceFingerprint : sql`${sourceReliability.sourceFingerprint}`,
        releaseTier: releaseTier !== 'unknown' ? releaseTier : sql`${sourceReliability.releaseTier}`,
        observedHeight: isSuccess && observedHeight !== null ? observedHeight : sql`${sourceReliability.observedHeight}`,
        observedDurationSec: isSuccess && observedDurationSec !== null ? observedDurationSec : sql`${sourceReliability.observedDurationSec}`,
        observedCodec: isSuccess && observedCodec ? observedCodec : sql`${sourceReliability.observedCodec}`,
        consecutiveFailures: isSuccess ? 0 : sql`${sourceReliability.consecutiveFailures} + 1`,
        lastFailureCategory: isSuccess ? null : failureCategory,
        qualityVerified: isSuccess && qualityVerified === 1 ? 1 : sql`${sourceReliability.qualityVerified}`,
      },
    });
    return 'recorded';
  });
}
