/**
 * ZapiTV — Unified Media Quality, CAM Blocking & Integrity Policy
 *
 * Leaf module (ZERO runtime imports from project modules -> zero circular dependency risk).
 *
 * Single source of truth enforced across EVERY pipeline entry point:
 * - Provider discovery & filtering (providerRegistry, streamValidator, server endpoints)
 * - Validation & cache hydration (sourceVerificationService, mediaSourceValidationService, progressiveSourceValidator)
 * - Automatic source ranking (sourceSelectionService, smartSourceRanker, sourceMemory)
 * - Playback pre-flight, runtime integrity & fallback (ZapiPlayer, ContentDetailModal, EmbedMovies)
 * - Catalog ingestion & pending rechecks (CamBlockerEngine, AutoReleaseService, theatricalFilterService)
 */

import type { StremioStream } from '../stremio/stremioTypes';

export type QualitySourceOrigin =
  | 'verified_digital'
  | 'declared_digital'
  | 'unverified'
  | 'suspect_theatrical'
  | 'prohibited_cam';

export type QualityConfidenceLevel =
  | 'VERIFIED'
  | 'OBSERVED'
  | 'DECLARED'
  | 'UNVERIFIED'
  | 'REJECTED';

export type ReleaseTier =
  | 'uhd_digital'
  | 'fhd_digital'
  | 'hd_digital'
  | 'sd_digital'
  | 'unverified'
  | 'cam_suspect'
  | 'cam_blocked';

export type QualityRejectionCode =
  | 'CAM_RECORDING'
  | 'TELESYNC_TELECINE'
  | 'SCREENER_WORKPRINT'
  | 'THEATER_MIC_AUDIO'
  | 'EMBEDDED_BETTING_AD'
  | 'TRAILER_OR_SAMPLE'
  | 'IN_THEATERS_UNVERIFIED_SOURCE'
  | 'UNRELEASED_MEDIA';

export interface MediaQualityContext {
  targetTitle?: string;
  originalTitle?: string;
  mediaType?: 'movie' | 'series' | 'anime';
  theatricalStatus?: 'UPCOMING' | 'IN_THEATERS' | 'THEATRICAL_STATUS_UNKNOWN' | 'POST_THEATRICAL' | 'DIGITAL_RELEASED' | 'NOT_APPLICABLE';
  expectedRuntimeSec?: number;
  hasConfirmedDigitalEvidence?: boolean;
  observedWidth?: number;
  observedHeight?: number;
  observedDurationSec?: number;
}

export interface StreamQualityEligibilityResult {
  eligible: boolean;
  isProhibitedCam: boolean;
  isEmbeddedAd: boolean;
  isTrailerOrSample: boolean;
  sourceOrigin: QualitySourceOrigin;
  qualityConfidence: QualityConfidenceLevel;
  releaseTier: ReleaseTier;
  declaredResolutionHeight: number | null;
  declaredQualityLabel: '4K' | '1080p' | '720p' | '480p' | 'SD' | null;
  observedResolutionHeight: number | null;
  rejectionCode?: QualityRejectionCode;
  reason?: string;
  matchedSignatures: string[];
  evidence: string[];
}

export interface RuntimeMediaIntegrityInput {
  mediaType: 'movie' | 'series' | 'anime';
  videoWidth: number;
  videoHeight: number;
  durationSec: number;
  expectedRuntimeSec?: number;
  previousConfirmed?: {
    observedHeight?: number;
    observedDurationSec?: number;
    releaseTier?: ReleaseTier;
  };
  isAdaptiveHls?: boolean;
}

export interface RuntimeMediaIntegrityResult {
  consistent: boolean;
  isTrailerOrSample: boolean;
  isEditionDurationMismatch: boolean;
  isSevereResolutionDowngrade: boolean;
  effectiveResolutionHeight: number;
  effectiveQualityLabel: '4K' | '1080p' | '720p' | '480p' | 'SD' | null;
  seekSafe: boolean;
  warnings: string[];
}

const SENSITIVE_PARAM_REGEX = /(?:^|[?&;\s])(?:token|sig|signature|auth|authorization|key|apikey|api_key|cookie|session|jwt|expires|exp|hmac|secret|pass|password|bearer|email|mail|user|uid)=[^\s&;'"|]*/gi;
const URL_REGEX = /https?:\/\/[^\s"'<>|]+/gi;
const EMAIL_REGEX = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
const BEARER_REGEX = /\bBearer\s+[a-z0-9._~+/=-]+/gi;
const JWT_REGEX = /\beyJ[a-zA-Z0-9_-]{8,}\.[a-zA-Z0-9_-]{8,}\.[a-zA-Z0-9_-]{4,}\b/g;

/**
 * Sanitiza qualquer texto para logs, telemetria, cache ou diagnóstico:
 * remove URLs completas, tokens, assinaturas, cookies, JWTs e e-mails.
 */
export function sanitizeDiagnosticString(raw: string | undefined | null, maxLen = 280): string {
  if (!raw) return '';
  return String(raw)
    .replace(JWT_REGEX, '[redacted-jwt]')
    .replace(BEARER_REGEX, 'Bearer [redacted]')
    .replace(URL_REGEX, (match) => {
      try {
        const parsed = new URL(match);
        return `[url:${parsed.hostname.toLowerCase()}]`;
      } catch {
        return '[redacted-url]';
      }
    })
    .replace(SENSITIVE_PARAM_REGEX, ' [redacted]')
    .replace(EMAIL_REGEX, '[redacted-email]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/**
 * Normaliza texto substituindo separadores comuns (_, ., -, /, [, ], (, ), |) por espaços
 * para impedir que underscores ou pontuação burlem fronteiras de palavra (\b).
 */
export function normalizeTextForQualityScan(raw: string | undefined | null): string {
  if (!raw) return '';
  return String(raw)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    // Remove extensões técnicas legítimas (.ts, .m3u8, .mp4, .webm, .mkv) antes de quebrar pontos
    .replace(/\.(?:m3u8|mpd|mp4|m4v|webm|mkv|ogv|ts)(?=$|[?/\s)'"\]])/gi, ' ')
    .replace(/[_\-./\\[\](){}|,:;+!~*#]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Extrai apenas segmentos de caminho/arquivo não sensíveis da URL para inspeção de qualidade,
 * descartando query strings assinadas, credenciais e tokens aleatórios longos.
 */
export function sanitizeUrlForQualityScan(url?: string): string {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    const decodedPath = (() => {
      try {
        return decodeURIComponent(parsed.pathname);
      } catch {
        return parsed.pathname;
      }
    })();
    // Remove extensões de segmento HLS (.ts) e tokens hexadecimais/base64 opacos
    return decodedPath
      .replace(/\/[a-f0-9]{20,}(?=\/|$)/gi, '/')
      .replace(/\.(?:ts|m3u8|mp4|webm|mkv|mpd)$/i, '')
      .slice(0, 240);
  } catch {
    return String(url)
      .split('?')[0]
      .replace(/^https?:\/\/[^/]+/i, '')
      .replace(/\.(?:ts|m3u8|mp4|webm|mkv|mpd)$/i, '')
      .slice(0, 240);
  }
}

// ============================================================================
// 1. ASSINATURAS INEQUÍVOCAS DE GRAVAÇÃO DE CINEMA (CAM / TS / TC / SCR / WP)
// ============================================================================

const DEFINITIVE_CAM_PATTERNS: Array<{ code: QualityRejectionCode; label: string; regex: RegExp }> = [
  { code: 'CAM_RECORDING', label: 'hdcam', regex: /\b(?:hd\s*cam|hq\s*cam|hc\s*cam|new\s*cam|super\s*cam|pro\s*cam|cam\s*rip|camrip|cam\s*\d{3,4}p|\d{3,4}p\s*cam|cinema\s*rip|cine\s*rip|theater\s*rip|theatre\s*rip|cinemax\s*cam|c1nem4|hive\s*cm8)\b/i },
  { code: 'CAM_RECORDING', label: 'cam_provider_or_lang', regex: /\b(?:fenixflix\s*cam|cam\s*(?:dublado|dublada|legendado|latino|pt\s*br|portugues|brasil|nacional|dual|multi|hd|fhd|full\s*hd|uhd|4k|x264|x265|h264|h265|hevc|avc|aac|mp4|mkv|rip|v\d+|clean|hq|hd)|(?:dublado|legendado|latino|pt\s*br)\s*cam)\b/i },
  { code: 'CAM_RECORDING', label: 'cinema_recording_phrase', regex: /\b(?:gravado\s*(?:no|em|na)?\s*(?:cinema|sala)|gravacao\s*(?:de\s*)?cinema|filme\s*de\s*cinema|qualidade\s*(?:de\s*)?cinema|cinema\s*hd|grabado\s*en\s*cine|calidad\s*cine|cam\s*recording|recorded\s*in\s*(?:a\s*)?(?:cinema|theater|theatre))\b/i },
  { code: 'TELESYNC_TELECINE', label: 'telesync', regex: /\b(?:tele\s*sync|telesync|hd\s*ts|hdts|hq\s*ts|hqts|ts\s*rip|tsrip|ts\s*\d{3,4}p|\d{3,4}p\s*ts|ts\s*(?:dublado|dublada|legendado|latino|pt\s*br|dual|x264|x265|line|clean|hq|hd|rip|v\d+)|(?:dublado|legendado|clean|line)\s*ts)\b/i },
  { code: 'TELESYNC_TELECINE', label: 'telecine', regex: /\b(?:tele\s*cine|telecine|hd\s*tc|hdtc|hq\s*tc|hqtc|tc\s*rip|tcrip|tc\s*\d{3,4}p|\d{3,4}p\s*tc|tc\s*(?:dublado|legendado|latino|pt\s*br|x264|x265|line|clean|rip|v\d+))\b/i },
  { code: 'SCREENER_WORKPRINT', label: 'screener_workprint_predvd', regex: /\b(?:dvd\s*scr|dvdscr|bd\s*scr|bdscr|web\s*scr|webscr|screener|work\s*print|workprint|pre\s*dvd|predvd|pdvd|r5\s*(?:rip|line|dub|x264|x265|dvd)|r6\s*(?:rip|line|dub)|korsub|hc\s*hdrip|hc\s*webrip|hardcoded\s*korean)\b/i },
  { code: 'THEATER_MIC_AUDIO', label: 'mic_or_line_audio', regex: /\b(?:mic\s*audio|audio\s*mic|direct\s*mic|mic\s*dub|mic\s*dubbed|line\s*audio|audio\s*line|line\s*in\s*audio|line\s*dub|audio\s*de\s*cinema|som\s*de\s*cinema|gravado\s*em\s*sala|microfone\s*(?:de\s*)?cinema)\b/i },
];

// Palavras isoladas que são CAM/TS/TC/SCR/MD/LD quando NÃO fazem parte do título oficial da obra
const STANDALONE_CAM_TOKEN_PATTERNS: Array<{ code: QualityRejectionCode; label: string; token: string; regex: RegExp }> = [
  { code: 'CAM_RECORDING', label: 'standalone_cam', token: 'cam', regex: /\bcam\b/i },
  { code: 'TELESYNC_TELECINE', label: 'standalone_ts_tag', token: 'ts', regex: /(?:^|[\s[\](_-])ts(?:$|[\s[\])_-])/i },
  { code: 'TELESYNC_TELECINE', label: 'standalone_tc_tag', token: 'tc', regex: /(?:^|[\s[\](_-])tc(?:$|[\s[\])_-])/i },
  { code: 'SCREENER_WORKPRINT', label: 'standalone_scr_tag', token: 'scr', regex: /\bscr\b/i },
];

// Palavras de apostas / publicidade embutida (1xBet, cassinos, banners promocionais)
const EMBEDDED_AD_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: '1xbet', regex: /\b(?:1x\s*bet|onexbet|1x\s*slot|1xbet)\b|1хбет/i },
  { label: 'betting_brands', regex: /\b(?:1win|pin\s*up\s*bet|pinup\s*casino|betwinner|22bet|megapari|bc\s*game|stake\s*casino|betnacional|7games|bet365|betano|blaze\s*apostas|sportingbet|pixbet|betfair|betway|parimatch|melbet|linebet|mostbet|novibet|estrelabet|esportes\s*da\s*sorte|esportesdasorte|superbet|vaidebet|vai\s*de\s*bet|f12\s*bet|telebet)\b/i },
  { label: 'betting_release_tags', regex: /\b(?:casino\s*rip|bet\s*rip|casa\s*de\s*aposta|casas\s*de\s*apostas|apostas\s*online|aposte\s*ja|aposte\s*agora|fortune\s*tiger|tigrinho|codigo\s*promocional|cupom\s*de\s*aposta|bonus\s*de\s*boas\s*vindas|deposite\s*e\s*ganhe|promocode)\b/i },
];

const TRAILER_SAMPLE_REGEX = /\b(?:official\s*trailer|teaser\s*trailer|trailer\s*\d*|teaser|preview\s*clip|promo\s*video|behind\s*the\s*scenes|making\s*of|sample\s*clip)\b/i;

const DIGITAL_SOURCE_MARKERS_REGEX = /\b(?:web\s*dl|webdl|web\s*rip|webrip|blu\s*ray|bluray|bd\s*rip|bdrip|br\s*rip|brrip|remux|uhd\s*blu\s*ray|hd\s*rip|hdrip|dvd\s*rip|dvdrip|amazon|amzn|netflix|nf\s*web|dsnp|disney\s*plus|atvp|apple\s*tv|hmax|max\s*web|itunes|movies\s*anywhere|hdtv|pdtv)\b/i;

/**
 * Extrai a resolução declarada nos metadados do stream sem confundir HDCAM/HDTS/HDTC com HD
 * e sem fabricar "1080p" quando nenhuma resolução é declarada.
 */
export function extractDeclaredResolution(stream: Omit<Pick<StremioStream, 'name' | 'title' | 'description' | 'behaviorHints'>, never> & { quality?: string }): {
  height: number | null;
  label: '4K' | '1080p' | '720p' | '480p' | 'SD' | null;
} {
  const filename = (stream.behaviorHints as any)?.filename || '';
  const raw = normalizeTextForQualityScan(`${stream.quality || ''} ${stream.name || ''} ${stream.title || ''} ${stream.description || ''} ${filename}`);
  // Remove explicit CAM compound terms so "hdcam"/"hdts"/"hdtc" NEVER trigger "hd"!
  const sanitized = raw.replace(/\b(?:hd\s*cam|hd\s*ts|hd\s*tc|hq\s*cam|hq\s*ts|hq\s*tc|cinema\s*hd)\b/gi, ' ');

  if (/\b(?:2160p?|4k|uhd)\b/i.test(sanitized)) return { height: 2160, label: '4K' };
  if (/\b(?:1080p?|full\s*hd|fhd)\b/i.test(sanitized)) return { height: 1080, label: '1080p' };
  if (/\b720p?\b/i.test(sanitized)) return { height: 720, label: '720p' };
  if (/\b(?:480p?|576p?)\b/i.test(sanitized)) return { height: 480, label: '480p' };
  if (/\b(?:360p?|sd)\b/i.test(sanitized)) return { height: 360, label: 'SD' };
  if (/\bhd\b/i.test(sanitized)) return { height: 720, label: '720p' };

  return { height: null, label: null };
}

/**
 * Converte dimensões reais decodificadas em altura efetiva considerando filmes ultrawide (ex: 1920x800 -> 1080p).
 */
export function computeEffectiveResolutionHeight(videoWidth: number, videoHeight: number): {
  height: number;
  label: '4K' | '1080p' | '720p' | '480p' | 'SD' | null;
} {
  const w = Number.isFinite(videoWidth) ? Math.max(0, Math.round(videoWidth)) : 0;
  const h = Number.isFinite(videoHeight) ? Math.max(0, Math.round(videoHeight)) : 0;
  if (w === 0 && h === 0) return { height: 0, label: null };

  // Em cinema 2.39:1 (ex: 1920x800 ou 3840x1600), a largura confirma a classe real sem falsos downgrades
  const widthEquivalentHeight = w >= 3600 ? 2160 : w >= 1800 ? 1080 : w >= 1200 ? 720 : w >= 720 ? 480 : 360;
  const effective = Math.max(h, widthEquivalentHeight);

  if (effective >= 2000) return { height: 2160, label: '4K' };
  if (effective >= 1000) return { height: 1080, label: '1080p' };
  if (effective >= 680) return { height: 720, label: '720p' };
  if (effective >= 440) return { height: 480, label: '480p' };
  return { height: Math.max(1, h), label: 'SD' };
}

/**
 * Avaliação canônica e eliminatória de qualidade, origem e elegibilidade de qualquer fonte.
 * Uma fonte CAM / TS / TC / SCR / Workprint / 1xBet JAMAIS é elegível, mesmo que declare 1080p/4K/Dublado.
 */
export function evaluateSourceQualityEligibility(
  stream: Omit<Partial<StremioStream>, 'quality'> & { quality?: string; duration?: number },
  context?: MediaQualityContext
): StreamQualityEligibilityResult {
  const filename = (stream.behaviorHints as any)?.filename || '';
  const bingeGroup = (stream.behaviorHints as any)?.bingeGroup || '';
  const safeUrlPath = sanitizeUrlForQualityScan(stream.url);

  const fieldParts = [
    stream.name || '',
    stream.title || '',
    stream.description || '',
    stream.quality || '',
    filename,
    bingeGroup,
    safeUrlPath
  ].filter(Boolean);
  const rawJoined = fieldParts.join(' § ');
  const normalizedFields = fieldParts.map(p => normalizeTextForQualityScan(p)).filter(Boolean);
  const normalizedAll = normalizedFields.join(' § ');
  const normalizedNameAndQuality = [stream.name || '', stream.quality || '', filename]
    .map(p => normalizeTextForQualityScan(p))
    .filter(Boolean)
    .join(' § ');
  const normalizedTargetTitle = normalizeTextForQualityScan(`${context?.targetTitle || ''} ${context?.originalTitle || ''}`);
  const targetTitleTokens = new Set(normalizedTargetTitle.split(' ').filter(Boolean));

  const declared = extractDeclaredResolution({
    name: stream.name,
    title: stream.title,
    description: stream.description,
    quality: stream.quality,
    behaviorHints: stream.behaviorHints
  });
  const observed = context?.observedWidth || context?.observedHeight
    ? computeEffectiveResolutionHeight(context.observedWidth || 0, context.observedHeight || 0)
    : { height: null as number | null, label: null };

  const matchedSignatures: string[] = [];
  const evidence: string[] = [];

  // 1. Checagem inequívoca de CAM / Telesync / Telecine / Screener / Workprint / Mic-Line
  let primaryCamCode: QualityRejectionCode | undefined;
  for (const rule of DEFINITIVE_CAM_PATTERNS) {
    if (rule.regex.test(normalizedAll)) {
      matchedSignatures.push(rule.label);
      if (!primaryCamCode) primaryCamCode = rule.code;
    }
  }

  // 2. Tokens isolados (ex: "FenixFlix CAM", "[TS]", "(TC)", "SCR") protegendo obras cujo título oficial contém a palavra
  if (!primaryCamCode) {
    for (const rule of STANDALONE_CAM_TOKEN_PATTERNS) {
      const titleContainsToken = targetTitleTokens.has(rule.token);
      if (rule.token === 'cam') {
        // Em name/quality/filename (ex: "FenixFlix CAM") ou quando o título da obra NÃO contém "cam"
        const inProviderLabel = /\bcam\b/i.test(normalizedNameAndQuality) && (!titleContainsToken || /\b(?:fenixflix|provider|stream|addon|dublado|legendado|rip|hd|sd|1080p|720p)\b/i.test(normalizedNameAndQuality));
        const inFullText = !titleContainsToken && rule.regex.test(normalizedAll);
        if (inProviderLabel || inFullText) {
          matchedSignatures.push(rule.label);
          primaryCamCode = rule.code;
          break;
        }
      } else if (rule.token === 'ts' || rule.token === 'tc') {
        // Exige que não seja parte do título e apareça no texto bruto/normalizado com contexto de qualidade/provedor/colchetes
        if (!titleContainsToken && rule.regex.test(rawJoined)) {
          const hasTagOrQualityContext =
            new RegExp(`(?:[\\[\\(\\|\\-\\.]|\\b(?:fenixflix|dublado|legendado|pt|br|dual|720p|1080p|480p|x264|x265|hd|hq|rip|clean|line|v\\d+)\\s+)${rule.token}\\b|\\b${rule.token}(?:\\s+(?:dublado|legendado|pt|br|dual|720p|1080p|480p|x264|x265|hd|hq|rip|clean|line|v\\d+)|[\\]\\)\\|\\-])`, 'i').test(rawJoined) ||
            new RegExp(`\\b${rule.token}\\b`, 'i').test(normalizedNameAndQuality);
          if (hasTagOrQualityContext) {
            matchedSignatures.push(rule.label);
            primaryCamCode = rule.code;
            break;
          }
        }
      } else if (!titleContainsToken && rule.regex.test(normalizedAll)) {
        matchedSignatures.push(rule.label);
        primaryCamCode = rule.code;
        break;
      }
    }
  }

  // MD / LD (Mic Dubbed / Line Dubbed) somente em contexto de release de vídeo
  if (!primaryCamCode && /\b(?:md|ld)\b/i.test(normalizedAll) && /\b(?:x264|x265|dub|dublado|rip|720p|1080p|cam|ts|tc|cinema)\b/i.test(normalizedAll)) {
    matchedSignatures.push('mic_or_line_dub_tag');
    primaryCamCode = 'THEATER_MIC_AUDIO';
  }

  if (primaryCamCode) {
    return {
      eligible: false,
      isProhibitedCam: true,
      isEmbeddedAd: false,
      isTrailerOrSample: false,
      sourceOrigin: 'prohibited_cam',
      qualityConfidence: 'REJECTED',
      releaseTier: 'cam_blocked',
      declaredResolutionHeight: declared.height,
      declaredQualityLabel: declared.label,
      observedResolutionHeight: observed.height || null,
      rejectionCode: primaryCamCode,
      reason: `Rejeitado: gravação de sala de cinema / fonte proibida detectada (${matchedSignatures[0]})`,
      matchedSignatures,
      evidence: ['prohibited_cam_signature', ...matchedSignatures]
    };
  }

  // 3. Publicidade embutida / casas de apostas (1xBet, cassinos, promo banners)
  for (const adRule of EMBEDDED_AD_PATTERNS) {
    if (adRule.regex.test(rawJoined) || adRule.regex.test(normalizedAll)) {
      return {
        eligible: false,
        isProhibitedCam: false,
        isEmbeddedAd: true,
        isTrailerOrSample: false,
        sourceOrigin: 'prohibited_cam',
        qualityConfidence: 'REJECTED',
        releaseTier: 'cam_blocked',
        declaredResolutionHeight: declared.height,
        declaredQualityLabel: declared.label,
        observedResolutionHeight: observed.height || null,
        rejectionCode: 'EMBEDDED_BETTING_AD',
        reason: `Rejeitado: assinatura de propaganda/apostas embutida (${adRule.label})`,
        matchedSignatures: [adRule.label],
        evidence: ['embedded_betting_ad', adRule.label]
      };
    }
  }

  // 4. Trailer, teaser ou amostra curta (quando duração explícita < 5min em longa-metragem)
  const isTrailerText = TRAILER_SAMPLE_REGEX.test(normalizedAll) && !/\btrailer\b/i.test(normalizedTargetTitle);
  const isShortSampleDuration =
    context?.mediaType === 'movie' &&
    typeof stream.duration === 'number' &&
    stream.duration > 0 &&
    stream.duration < 300;
  if (isTrailerText || isShortSampleDuration) {
    return {
      eligible: false,
      isProhibitedCam: false,
      isEmbeddedAd: false,
      isTrailerOrSample: true,
      sourceOrigin: 'unverified',
      qualityConfidence: 'REJECTED',
      releaseTier: 'cam_blocked',
      declaredResolutionHeight: declared.height,
      declaredQualityLabel: declared.label,
      observedResolutionHeight: observed.height || null,
      rejectionCode: 'TRAILER_OR_SAMPLE',
      reason: isShortSampleDuration
        ? `Rejeitado: duração de amostra/trailer (${stream.duration}s)`
        : 'Rejeitado: fonte identificada como trailer/teaser/amostra promocional',
      matchedSignatures: [isShortSampleDuration ? 'short_duration_sample' : 'trailer_keyword'],
      evidence: ['trailer_or_sample']
    };
  }

  // 5. Obra ainda não lançada oficialmente
  if (context?.theatricalStatus === 'UPCOMING') {
    return {
      eligible: false,
      isProhibitedCam: true,
      isEmbeddedAd: false,
      isTrailerOrSample: false,
      sourceOrigin: 'prohibited_cam',
      qualityConfidence: 'REJECTED',
      releaseTier: 'cam_blocked',
      declaredResolutionHeight: declared.height,
      declaredQualityLabel: declared.label,
      observedResolutionHeight: observed.height || null,
      rejectionCode: 'UNRELEASED_MEDIA',
      reason: 'Rejeitado: obra ainda não lançada oficialmente',
      matchedSignatures: ['unreleased_media'],
      evidence: ['theatrical_status_upcoming']
    };
  }

  // 6. Classificação de origem e confiança (Digital Verificado vs Digital Declarado vs Não Verificado vs Suspeito Teatral)
  const hasExplicitDigitalTag = DIGITAL_SOURCE_MARKERS_REGEX.test(normalizedAll);
  const isVerifiedInternalProvider = Boolean(
    stream.providerId &&
    /^(?:zapitv-(?:verified|archive-org|wikimedia-commons|cinema-aberto|open-culture|blender-open|public-domain)|stremio-public-domain-web)$/i.test(stream.providerId)
  );
  const hasObservedHd = Boolean(observed.height && observed.height >= 720);

  if (hasExplicitDigitalTag) evidence.push('explicit_digital_release_tag');
  if (isVerifiedInternalProvider) evidence.push('verified_open_provider');
  if (context?.hasConfirmedDigitalEvidence || hasObservedHd) evidence.push('observed_digital_playback');
  if (declared.label) evidence.push(`declared_${declared.label.toLowerCase()}`);

  // Filme atualmente em cartaz SEM lançamento digital confirmado:
  // política conservadora — fontes sem evidência digital forte são tratadas como suspeitas teatrais.
  const isInTheatersWithoutDigital =
    context?.mediaType === 'movie' &&
    context?.theatricalStatus === 'IN_THEATERS' &&
    !context?.hasConfirmedDigitalEvidence &&
    !isVerifiedInternalProvider;

  if (isInTheatersWithoutDigital && !hasExplicitDigitalTag) {
    return {
      eligible: false,
      isProhibitedCam: false,
      isEmbeddedAd: false,
      isTrailerOrSample: false,
      sourceOrigin: 'suspect_theatrical',
      qualityConfidence: 'UNVERIFIED',
      releaseTier: 'cam_suspect',
      declaredResolutionHeight: declared.height,
      declaredQualityLabel: declared.label,
      observedResolutionHeight: observed.height || null,
      rejectionCode: 'IN_THEATERS_UNVERIFIED_SOURCE',
      reason: 'Rejeitado preventivamente: filme em exibição exclusiva nos cinemas sem evidência de release digital oficial',
      matchedSignatures: ['in_theaters_unverified'],
      evidence: ['in_theaters_no_digital_proof', ...evidence]
    };
  }

  let sourceOrigin: QualitySourceOrigin = 'unverified';
  let qualityConfidence: QualityConfidenceLevel = 'UNVERIFIED';

  if (context?.hasConfirmedDigitalEvidence || isVerifiedInternalProvider || hasObservedHd) {
    sourceOrigin = 'verified_digital';
    qualityConfidence = hasObservedHd ? 'OBSERVED' : 'VERIFIED';
  } else if (hasExplicitDigitalTag || context?.theatricalStatus === 'DIGITAL_RELEASED' || context?.theatricalStatus === 'POST_THEATRICAL' || context?.theatricalStatus === 'NOT_APPLICABLE') {
    sourceOrigin = hasExplicitDigitalTag ? 'declared_digital' : 'unverified';
    qualityConfidence = hasExplicitDigitalTag ? 'DECLARED' : (declared.height ? 'DECLARED' : 'UNVERIFIED');
  } else if (declared.height) {
    sourceOrigin = 'unverified';
    qualityConfidence = 'DECLARED';
  }

  const effectiveHeight = observed.height || declared.height || 0;
  let releaseTier: ReleaseTier = 'unverified';
  if (effectiveHeight >= 2000) releaseTier = 'uhd_digital';
  else if (effectiveHeight >= 1000) releaseTier = 'fhd_digital';
  else if (effectiveHeight >= 680) releaseTier = 'hd_digital';
  else if (effectiveHeight > 0) releaseTier = 'sd_digital';

  return {
    eligible: true,
    isProhibitedCam: false,
    isEmbeddedAd: false,
    isTrailerOrSample: false,
    sourceOrigin,
    qualityConfidence,
    releaseTier,
    declaredResolutionHeight: declared.height,
    declaredQualityLabel: declared.label,
    observedResolutionHeight: observed.height || null,
    matchedSignatures: [],
    evidence
  };
}

/**
 * Avalia integridade da mídia observada em tempo de reprodução (duração real, resolução efetiva,
 * compatibilidade de edição para retomada segura) sem falsos positivos em cenas escuras, granulação
 * ou proporção cinematográfica ultrawide (2.39:1).
 */
export function evaluateRuntimeMediaIntegrity(input: RuntimeMediaIntegrityInput): RuntimeMediaIntegrityResult {
  const warnings: string[] = [];
  const effective = computeEffectiveResolutionHeight(input.videoWidth, input.videoHeight);
  const durationSec = Number.isFinite(input.durationSec) && input.durationSec > 0 ? input.durationSec : 0;

  let isTrailerOrSample = false;
  let isEditionDurationMismatch = false;
  let isSevereResolutionDowngrade = false;
  let seekSafe = true;

  // 1. Trailer/amostra curta em longa-metragem
  if (
    input.mediaType === 'movie' &&
    durationSec > 0 &&
    durationSec < 300 &&
    (!input.expectedRuntimeSec || input.expectedRuntimeSec >= 1800)
  ) {
    isTrailerOrSample = true;
    seekSafe = false;
    warnings.push(`Duração observada (${Math.round(durationSec)}s) incompatível com longa-metragem`);
  }

  // 2. Divergência de duração contra runtime canônico oficial (tolerância conservadora de 15% + 360s para cortes/versões)
  if (!isTrailerOrSample && durationSec > 0 && input.expectedRuntimeSec && input.expectedRuntimeSec >= 600) {
    const diff = Math.abs(durationSec - input.expectedRuntimeSec);
    const ratio = diff / input.expectedRuntimeSec;
    if (ratio > 0.18 && diff > 360) {
      isEditionDurationMismatch = true;
      warnings.push(`Duração observada (${Math.round(durationSec)}s) diverge do runtime esperado (${Math.round(input.expectedRuntimeSec)}s)`);
    }
  }

  // 3. Divergência de duração contra a última versão confirmada pelo usuário (protege retomada de progresso!)
  if (durationSec > 0 && input.previousConfirmed?.observedDurationSec && input.previousConfirmed.observedDurationSec >= 120) {
    const prevDur = input.previousConfirmed.observedDurationSec;
    const diff = Math.abs(durationSec - prevDur);
    const ratio = diff / prevDur;
    if (ratio > 0.08 && diff > 90) {
      isEditionDurationMismatch = true;
      seekSafe = false;
      warnings.push(`Duração da nova fonte (${Math.round(durationSec)}s) diverge da versão anterior confirmada (${Math.round(prevDur)}s)`);
    }
  }

  // 4. Downgrade severo de resolução em fonte não-ABR (evita substituir silenciosamente Full HD por gravação de baixa qualidade)
  if (
    !input.isAdaptiveHls &&
    effective.height > 0 &&
    input.previousConfirmed?.observedHeight &&
    input.previousConfirmed.observedHeight >= 1000 &&
    effective.height < 480
  ) {
    isSevereResolutionDowngrade = true;
    warnings.push(`Resolução efetiva (${effective.height}p) muito abaixo da versão confirmada anterior (${input.previousConfirmed.observedHeight}p)`);
  }

  return {
    consistent: !isTrailerOrSample && !isSevereResolutionDowngrade && !isEditionDurationMismatch,
    isTrailerOrSample,
    isEditionDurationMismatch,
    isSevereResolutionDowngrade,
    effectiveResolutionHeight: effective.height,
    effectiveQualityLabel: effective.label,
    seekSafe,
    warnings
  };
}

/**
 * Classifica numericamente a precedência entre tiers de qualidade (usado em desempates e bloqueios de downgrade).
 */
export function getReleaseTierRank(tier: ReleaseTier): number {
  switch (tier) {
    case 'uhd_digital': return 5;
    case 'fhd_digital': return 4;
    case 'hd_digital': return 3;
    case 'sd_digital': return 2;
    case 'unverified': return 1;
    case 'cam_suspect': return -1;
    case 'cam_blocked': return -2;
  }
}
