/**
 * ZapiTV Smart Stream Engine — Evidence-Based Dynamic Source Ranker
 *
 * Princípios invioláveis:
 * 1. Filtros eliminatórios ANTES da pontuação (identidade, episódio, segurança, compatibilidade).
 *    Uma fonte incompatível ou de episódio incorreto JAMAIS vence por resolução maior ou histórico positivo!
 * 2. Hierarquia de idioma verificada:
 *    (1) Dublado PT-BR confirmado -> (2) Dual Áudio PT-BR confirmado ->
 *    (3) Áudio original + legenda PT-BR -> (4) Áudio original identificado ->
 *    (5) Idioma desconhecido (menor confiança).
 *    NUNCA rotula automaticamente como dublado apenas por conter "PT-BR" no nome!
 * 3. Adaptação por dispositivo (Fire TV / Mobile / iOS / Desktop) e rede.
 * 4. Aprendizado real via `SourceQualityMemory` (per-device + protocol + format) + `sourceMemory`.
 */

import type { StremioStream } from '../stremio/stremioTypes';
import { sourceReference, type RememberedSource } from '../providers/sourceMemory';
import { audioPreferenceService } from '../audio/audioPreferenceService';
import { subtitlePreferenceService } from '../subtitles/subtitlePreferenceService';
import { deviceCapabilityDetector } from './deviceCapabilityDetector';
import { sourceQualityMemory } from './sourceQualityMemory';
import { evaluateSourceQualityEligibility } from '../quality/mediaQualityPolicy';
import type {
  CandidateScoreBreakdown,
  DeviceCapabilityProfile,
  SmartSourceCandidate,
  VerifiedLanguageTier
} from './types';

export interface RankingOptions {
  mediaFormat: 'movie' | 'series' | 'anime';
  deviceProfile?: DeviceCapabilityProfile;
  preferDubbed?: boolean;
  preferredQuality?: string;
  hasExternalPtBrSubtitles?: boolean;
  rememberedSources?: RememberedSource[];
  canonicalConfidenceByCandidateId?: Map<string, 'VERIFIED' | 'PROVISIONAL' | 'SUSPICIOUS'>;
  now?: number;
}

const EXPLICIT_DUB_PTBR_REGEX = /\b(?:dublado\s*(?:em\s*)?(?:pt[-\s]?br|portugu[eê]s(?:\s*br)?|brasil|nacional)|dublagem\s*brasileira|dub\s*pt[-\s]?br|pt[-\s]?br\s*dub|audio\s*pt[-\s]?br|áudio\s*pt[-\s]?br|dubbed\s*(?:pt[-\s]?br|brazilian))\b|\b(?:dublado|dublagem)\b(?!\s*(?:em\s*)?(?:latino|espanhol|español|ingl[eê]s|english|japon[eê]s|japanese|pt[-\s]?pt|portugal|portuguesa|franc[eê]s|italiano|alem[aã]o))/i;
const EXPLICIT_SUB_ONLY_REGEX = /\b(?:legendado|leg\b|sub(?:bed|titled)?|softsub|hardsub|multi[-\s]?sub|subs\s*pt)\b/i;
const PTBR_MENTION_REGEX = /\b(?:pt[-\s]?br|portugu[eê]s|brazuca|nacional)\b|🇧🇷/i;
const EXPLICIT_ORIGINAL_LANG_REGEX = /\b(?:original|ingl[eê]s|english|japon[eê]s|japanese|jpn|eng|esp|espanhol|coreano|korean|franc[eê]s)\b/i;

/**
 * Classifica o idioma do candidato SEM falso positivo de dublagem.
 * Um nome contendo apenas "PT-BR" (sem evidência de dublagem e especialmente com "Leg"/"Sub")
 * NÃO é promovido automaticamente para dublado confirmado.
 * Dublagens estrangeiras (PT-PT, Latino, Espanhol, Dual ENG/JAP) jamais viram dublado PT-BR.
 */
export function classifyVerifiedLanguage(
  stream: StremioStream,
  hasExternalPtBrSubtitles = false
): {
  tier: VerifiedLanguageTier;
  dubConfirmed: boolean;
  hasPtBrSubSignal: boolean;
  notes: string[];
} {
  const combined = `${stream.name || ''} ${stream.title || ''} ${stream.description || ''}`;
  const notes: string[] = [];

  const analysis = audioPreferenceService.analyzeAudio(stream);
  const subAnalysis = subtitlePreferenceService.analyzeSubtitles(stream, hasExternalPtBrSubtitles);
  const hasExplicitDubText = EXPLICIT_DUB_PTBR_REGEX.test(combined);
  const hasSubOnlyText = EXPLICIT_SUB_ONLY_REGEX.test(combined);
  const hasPtBrMention = PTBR_MENTION_REGEX.test(combined);
  const hasExplicitFlag = stream.isDubbed === true && stream.isPtBr === true;

  // Bloqueio imediato contra falso positivo de dublagem estrangeira (PT-PT, Latino, Espanhol, Dual ENG/JAP)
  if (analysis.tier === 'foreign' || analysis.language === 'pt-PT') {
    const hasPtSub =
      hasExternalPtBrSubtitles ||
      subAnalysis.format === 'hardsub_ptbr' ||
      (subAnalysis.format === 'softsub' && subAnalysis.hasPtSubtitle);
    if (hasPtSub) {
      notes.push(`Áudio estrangeiro (${analysis.language}) com legenda PT-BR`);
      return {
        tier: 'original_with_ptbr_sub',
        dubConfirmed: false,
        hasPtBrSubSignal: true,
        notes
      };
    }
    notes.push(`Áudio em idioma estrangeiro (${analysis.language}) — não é dublagem PT-BR`);
    return {
      tier: 'original_confirmed',
      dubConfirmed: false,
      hasPtBrSubSignal: false,
      notes
    };
  }

  // Dual áudio confirmado com PT-BR (exige confirmação de PT-BR pelo audioPreferenceService)
  if (
    analysis.tier === 'dual_audio' &&
    analysis.isPtBr &&
    (hasExplicitDubText || hasExplicitFlag || (hasPtBrMention && /\bdual\b/i.test(combined))) &&
    !hasSubOnlyText
  ) {
    notes.push('Dual áudio PT-BR confirmado');
    return {
      tier: 'dual_audio_ptbr_confirmed',
      dubConfirmed: true,
      hasPtBrSubSignal: true,
      notes
    };
  }

  // Dublagem PT-BR confirmada exige evidência explícita de dublagem PT-BR (nunca apenas "PT-BR" solto)
  if (
    !hasSubOnlyText &&
    analysis.isPtBr &&
    (hasExplicitDubText || hasExplicitFlag || (analysis.tier === 'dubbed_ptbr' && analysis.confidence >= 0.85 && !(!hasExplicitDubText && hasPtBrMention)))
  ) {
    notes.push('Dublagem PT-BR confirmada por metadados explícitos');
    return {
      tier: 'dubbed_ptbr_confirmed',
      dubConfirmed: true,
      hasPtBrSubSignal: hasExternalPtBrSubtitles || hasPtBrMention,
      notes
    };
  }

  const hasPtSubSignal =
    hasExternalPtBrSubtitles ||
    subAnalysis.format === 'hardsub_ptbr' ||
    (subAnalysis.format === 'softsub' && subAnalysis.hasPtSubtitle) ||
    (hasSubOnlyText && hasPtBrMention) ||
    (!hasExplicitDubText && hasPtBrMention);

  if (hasPtSubSignal) {
    if (hasPtBrMention && !hasExplicitDubText && !hasSubOnlyText) {
      notes.push('Menção PT-BR sem confirmação de dublagem; tratado conservadoramente como legendado/PT-BR');
    } else {
      notes.push('Áudio original com legenda PT-BR disponível');
    }
    return {
      tier: 'original_with_ptbr_sub',
      dubConfirmed: false,
      hasPtBrSubSignal: true,
      notes
    };
  }

  if (EXPLICIT_ORIGINAL_LANG_REGEX.test(combined) || analysis.tier === 'original') {
    notes.push('Áudio original identificado');
    return {
      tier: 'original_confirmed',
      dubConfirmed: false,
      hasPtBrSubSignal: false,
      notes
    };
  }

  notes.push('Idioma não declarado; confiança reduzida');
  return {
    tier: 'unknown_language',
    dubConfirmed: false,
    hasPtBrSubSignal: false,
    notes
  };
}

export class SmartSourceRanker {
  /**
   * Pontua e ordena candidatos aplicando filtros eliminatórios antes do ranking.
   */
  public rank(candidates: SmartSourceCandidate[], options: RankingOptions): SmartSourceCandidate[] {
    const profile = options.deviceProfile || deviceCapabilityDetector.detect();
    const preferDubbed = options.preferDubbed !== false;
    const now = options.now ?? Date.now();
    const remembered = options.rememberedSources || [];

    for (const cand of candidates) {
      cand.scoreBreakdown = this.scoreCandidate(cand, profile, {
        ...options,
        preferDubbed,
        rememberedSources: remembered,
        now
      });
    }

    return [...candidates].sort((a, b) => {
      // Eliminados sempre vão para o final
      if (a.scoreBreakdown.eliminated !== b.scoreBreakdown.eliminated) {
        return a.scoreBreakdown.eliminated ? 1 : -1;
      }
      // Fontes já tecnicamente prontas têm prioridade sobre apenas descobertas em empate próximo
      const readyA = a.state === 'TECHNICALLY_READY' || a.state === 'PLAYBACK_CONFIRMED' || a.state === 'PLAYBACK_STABLE' ? 1 : 0;
      const readyB = b.state === 'TECHNICALLY_READY' || b.state === 'PLAYBACK_CONFIRMED' || b.state === 'PLAYBACK_STABLE' ? 1 : 0;
      if (a.scoreBreakdown.totalScore !== b.scoreBreakdown.totalScore) {
        return b.scoreBreakdown.totalScore - a.scoreBreakdown.totalScore;
      }
      return readyB - readyA;
    });
  }

  public scoreCandidate(
    cand: SmartSourceCandidate,
    profile: DeviceCapabilityProfile,
    options: RankingOptions & { preferDubbed: boolean; rememberedSources: RememberedSource[]; now: number }
  ): CandidateScoreBreakdown {
    const notes: string[] = [];

    // =========================================================================
    // FILTROS ELIMINATÓRIOS (executados ANTES de qualquer pontuação!)
    // =========================================================================
    const qualityEval = evaluateSourceQualityEligibility(cand.stream, {
      mediaType: options.mediaFormat
    });
    if (!qualityEval.eligible) {
      return {
        eliminated: true,
        eliminationReason: qualityEval.reason || 'Fonte rejeitada pela política de qualidade/anti-CAM',
        canonicalScore: -1_000_000,
        languageScore: 0,
        compatibilityScore: 0,
        protocolContainerScore: 0,
        codecScore: 0,
        resolutionScore: 0,
        qualityHistoryScore: 0,
        sourceMemoryScore: 0,
        totalScore: -1_000_000,
        notes: [`ELIMINADO: política de qualidade/anti-CAM (${qualityEval.rejectionCode || 'CAM'})`]
      };
    }

    if (cand.state === 'REJECTED' || cand.validation.layer1IdentityAndSecurity === 'rejected') {
      return {
        eliminated: true,
        eliminationReason: cand.validation.reasons[0] || 'Fonte rejeitada por identidade, episódio ou segurança',
        canonicalScore: -1_000_000,
        languageScore: 0,
        compatibilityScore: 0,
        protocolContainerScore: 0,
        codecScore: 0,
        resolutionScore: 0,
        qualityHistoryScore: 0,
        sourceMemoryScore: 0,
        totalScore: -1_000_000,
        notes: ['ELIMINADO: falha na camada de identidade/segurança']
      };
    }

    if (cand.state === 'INCOMPATIBLE' || !cand.deviceCompatible || cand.validation.layer1IdentityAndSecurity === 'incompatible') {
      return {
        eliminated: true,
        eliminationReason: cand.compatibilityReasons[0] || 'Fonte incompatível com o dispositivo atual',
        canonicalScore: 0,
        languageScore: 0,
        compatibilityScore: -500_000,
        protocolContainerScore: 0,
        codecScore: 0,
        resolutionScore: 0,
        qualityHistoryScore: 0,
        sourceMemoryScore: 0,
        totalScore: -500_000,
        notes: ['ELIMINADO: incompatibilidade técnica com dispositivo']
      };
    }

    if (cand.state === 'UNAVAILABLE') {
      return {
        eliminated: true,
        eliminationReason: 'Fonte confirmada como indisponível',
        canonicalScore: 0,
        languageScore: 0,
        compatibilityScore: -400_000,
        protocolContainerScore: 0,
        codecScore: 0,
        resolutionScore: 0,
        qualityHistoryScore: 0,
        sourceMemoryScore: 0,
        totalScore: -400_000,
        notes: ['ELIMINADO: origem indisponível']
      };
    }

    // 1. Correspondência Canônica
    const confidence = options.canonicalConfidenceByCandidateId?.get(cand.candidateId) || 'VERIFIED';
    const canonicalScore = confidence === 'VERIFIED' ? 20_000 : (confidence === 'PROVISIONAL' ? 12_000 : 2_000);
    notes.push(`Canônico: ${confidence}`);

    // 2. Hierarquia de Idioma Verificada (PT-BR dub > dual PT-BR > original+sub PT-BR > original > desconhecido)
    const lang = classifyVerifiedLanguage(cand.stream, Boolean(options.hasExternalPtBrSubtitles));
    cand.languageTier = lang.tier;
    cand.dubConfirmed = lang.dubConfirmed;
    cand.hasPtBrSubSignal = lang.hasPtBrSubSignal;
    notes.push(...lang.notes);

    let languageScore = 0;
    if (options.preferDubbed) {
      switch (lang.tier) {
        case 'dubbed_ptbr_confirmed': languageScore = 60_000; break;
        case 'dual_audio_ptbr_confirmed': languageScore = 54_000; break;
        case 'original_with_ptbr_sub': languageScore = 36_000; break;
        case 'original_confirmed': languageScore = 22_000; break;
        case 'unknown_language': languageScore = 8_000; break;
      }
    } else {
      switch (lang.tier) {
        case 'original_with_ptbr_sub': languageScore = 60_000; break;
        case 'dual_audio_ptbr_confirmed': languageScore = 54_000; break;
        case 'original_confirmed': languageScore = 44_000; break;
        case 'dubbed_ptbr_confirmed': languageScore = 34_000; break;
        case 'unknown_language': languageScore = 10_000; break;
      }
    }

    // 3. Compatibilidade e Estado de Prontidão Técnica
    let compatibilityScore = 8_000;
    if (cand.validation.layer2TechnicalProbe === 'passed') {
      compatibilityScore += 5_000;
      if (cand.validation.supportsRange) compatibilityScore += 800;
      if (cand.validation.probeLatencyMs && cand.validation.probeLatencyMs < 800) compatibilityScore += 1_000;
    } else if (cand.validation.layer2TechnicalProbe === 'provisional') {
      compatibilityScore += 1_500;
    } else if (cand.state === 'TEMPORARILY_FAILED') {
      compatibilityScore -= 12_000;
      notes.push('Penalizado por falha temporária recente');
    }

    // 4. Protocolo e Contêiner adaptados ao dispositivo e rede
    let protocolContainerScore = 0;
    if (cand.protocol === 'hls') {
      protocolContainerScore += profile.prefersHls || profile.network.isSlow ? 6_000 : 3_800;
    } else if (cand.protocol === 'http_direct' && cand.container === 'mp4') {
      protocolContainerScore += profile.prefersHls ? 3_200 : 5_200;
    } else if (cand.protocol === 'dash') {
      protocolContainerScore += profile.dashMse ? 3_000 : -15_000;
    } else if (cand.container === 'webm') {
      protocolContainerScore += profile.containers.webm ? 2_200 : -10_000;
    } else if (cand.container === 'mkv') {
      protocolContainerScore -= 4_000;
    }

    // 5. Codecs de vídeo e áudio
    let codecScore = 0;
    if (cand.videoCodec === 'h264') codecScore += 3_000;
    else if (cand.videoCodec === 'hevc' && profile.videoCodecs.hevc) codecScore += profile.hardwareTier === 'eco' ? 500 : 2_000;
    else if (cand.videoCodec === 'vp9' && profile.videoCodecs.vp9) codecScore += 1_500;
    else if (cand.videoCodec === 'av1' && profile.videoCodecs.av1) codecScore += 1_200;

    if (cand.audioCodec === 'aac') codecScore += 2_500;
    else if (cand.audioCodec === 'opus' && profile.audioCodecs.opus) codecScore += 1_800;
    else if (cand.audioCodec === 'mp3') codecScore += 1_200;
    else if (cand.audioCodec === 'eac3' && profile.audioCodecs.eac3) codecScore += 1_000;

    // 6. Resolução adequada ao dispositivo e à rede (penaliza 4K em Fire TV eco / rede lenta!)
    let resolutionScore = 0;
    const res = cand.resolutionHeight;
    if (res > profile.maxSafeResolution) {
      resolutionScore -= 12_000;
      notes.push(`Resolução ${res}p acima do limite seguro (${profile.maxSafeResolution}p) para ${profile.platform}`);
    } else if (profile.network.isSlow && res >= 1440) {
      resolutionScore -= 14_000;
      notes.push(`Resolução ${res}p penalizada por rede lenta`);
    } else if (options.preferredQuality) {
      const targetHeight = parseInt(options.preferredQuality.replace(/[^\d]/g, ''), 10) || 1080;
      const diff = Math.abs(res - targetHeight);
      resolutionScore += Math.max(0, 3_500 - diff * 2);
    } else {
      if (res >= 2160) resolutionScore += profile.hardwareTier === 'high' ? 3_400 : 1_500;
      else if (res >= 1080) resolutionScore += 3_200;
      else if (res >= 720) resolutionScore += profile.network.isSlow ? 3_500 : 2_400;
      else resolutionScore += 1_000;
    }

    // 7. Histórico Real de Qualidade no Dispositivo (`SourceQualityMemory`)
    const compatProfile = `${cand.container}:${cand.videoCodec}:${cand.audioCodec}`;
    const memEval = sourceQualityMemory.computeQualityScore(
      {
        providerId: cand.providerId,
        deviceProfileKey: profile.profileKey,
        mediaFormat: options.mediaFormat,
        protocol: cand.protocol,
        compatProfile
      },
      options.now
    );
    const qualityHistoryScore = memEval.score;
    if (memEval.sampleSize > 0) {
      notes.push(memEval.reason);
    }

    // 8. Memória Persistida do Servidor (`sourceMemory` — correspondência estrita por providerId + sourceRef/fingerprint, NUNCA provider-only!)
    let sourceMemoryScore = 0;
    if (options.rememberedSources.length > 0) {
      const candRef = sourceReference(cand.stream);
      const match = options.rememberedSources.find(r =>
        r.providerId === cand.providerId &&
        (
          (r.sourceFingerprint && cand.sourceFingerprint && r.sourceFingerprint === cand.sourceFingerprint) ||
          r.sourceRef === candRef
        )
      );
      if (match && match.score > 0 && match.releaseTier !== 'cam_blocked' && match.releaseTier !== 'cam_suspect') {
        sourceMemoryScore = Math.min(4_500, Math.round(match.score * 35));
        notes.push(`SourceMemory servidor (+${sourceMemoryScore})`);
      }
    }

    const totalScore = Math.round(
      canonicalScore +
      languageScore +
      compatibilityScore +
      protocolContainerScore +
      codecScore +
      resolutionScore +
      qualityHistoryScore +
      sourceMemoryScore
    );

    return {
      eliminated: false,
      canonicalScore,
      languageScore,
      compatibilityScore,
      protocolContainerScore,
      codecScore,
      resolutionScore,
      qualityHistoryScore,
      sourceMemoryScore,
      totalScore,
      notes
    };
  }
}

export const smartSourceRanker = new SmartSourceRanker();
