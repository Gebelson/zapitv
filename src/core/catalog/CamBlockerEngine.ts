/**
 * ZapiTV - CamBlockerEngine
 * Motor de detecção e rejeição rigorosa de gravações de cinema (CAM, HDCAM, TS, Telesync, etc.).
 * 
 * Regras:
 * 1. Análise profunda de metadados: Rejeita termos de gravação de sala de cinema.
 * 2. Evidência temporal: Obras cuja estreia ainda está no futuro
 *    são rejeitadas preventivamente, pois não há possibilidade física de haver fonte digital legítima.
 * 3. Detecção de incongruências: Resoluções falsas (ex.: 1080p CAM) e áudio de microfone ambiente (mic).
 * 4. Não confia apenas no nome do arquivo: cruza evidências de provedores e metadados oficiais.
 */

import { ContentItem } from '../../../types';
import { theatricalFilterService } from './theatricalFilterService';
import { evaluateSourceQualityEligibility } from '../quality/mediaQualityPolicy';

export interface CamEvaluationResult {
  isCam: boolean;
  confidence: 'DEFINITIVE' | 'HIGH' | 'SUSPECT' | 'CLEAN';
  reason?: string;
  matchedSignatures: string[];
}

export class CamBlockerEngine {
  /**
   * Avalia uma fonte de vídeo contra evidências de gravação de cinema usando a política central unificada.
   */
  public static evaluateStream(
    stream: { name?: string; title?: string; description?: string; url?: string; quality?: string; behaviorHints?: any; providerId?: string },
    targetItem?: ContentItem
  ): CamEvaluationResult {
    const qualityEval = evaluateSourceQualityEligibility(stream, {
      targetTitle: targetItem?.title,
      originalTitle: targetItem?.originalTitle,
      mediaType: targetItem?.type === 'FILME' || targetItem?.mediaFormat === 'movie' ? 'movie' : undefined
    });

    if (qualityEval.isProhibitedCam || qualityEval.isEmbeddedAd || qualityEval.isTrailerOrSample) {
      return {
        isCam: true,
        confidence: qualityEval.rejectionCode === 'THEATER_MIC_AUDIO' ? 'HIGH' : 'DEFINITIVE',
        reason: qualityEval.reason || 'Rejeitado: gravação de cinema ou fonte proibida detectada',
        matchedSignatures: qualityEval.matchedSignatures
      };
    }

    if (qualityEval.sourceOrigin === 'suspect_theatrical') {
      return {
        isCam: true,
        confidence: 'SUSPECT',
        reason: qualityEval.reason || 'Rejeitado preventivamente: fonte teatral não verificada',
        matchedSignatures: qualityEval.matchedSignatures
      };
    }

    // Filmes sem estreia continuam indisponíveis; obras já lançadas seguem validação digital estrita.
    if (targetItem) {
      const isRestricted = theatricalFilterService.isKnownUnreleasedOrTheatrical(targetItem) || !theatricalFilterService.isMovieAllowedSync(targetItem);
      if (isRestricted) {
        return {
          isCam: true,
          confidence: 'DEFINITIVE',
          reason: 'Rejeitado: filme ainda não lançado',
          matchedSignatures: ['unreleased_movie']
        };
      }
    }

    return {
      isCam: false,
      confidence: 'CLEAN',
      matchedSignatures: []
    };
  }

  /**
   * Atalho booleano rápido para verificar se uma fonte é CAM.
   */
  public static isCamStream(
    stream: { name?: string; title?: string; description?: string; url?: string; quality?: string; behaviorHints?: any; providerId?: string },
    targetItem?: ContentItem
  ): boolean {
    return this.evaluateStream(stream, targetItem).isCam;
  }
}
