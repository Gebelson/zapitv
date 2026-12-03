import React, { useEffect, useRef } from 'react';
import { ArrowLeft, Play, ShieldAlert } from 'lucide-react';
import { setFocus } from '@noriginmedia/norigin-spatial-navigation';
import { useTvFocusable } from '../../core/tv/useTvFocusable';
import { tvNavigationManager } from '../../core/tv/tvNavigationManager';
import { tvModeService } from '../../core/tv/tvModeService';
import { EMBED_MOVIES_MODAL_COPY } from '../../core/fallback/embedMoviesFallbackService';

export interface EmbedFallbackConsentModalProps {
  contentTitle?: string;
  season?: number;
  episode?: number;
  onBack: () => void;
  onProceed: () => void;
}

/**
 * Janela modal de consentimento para reprodução alternativa (Regra 7, 8, 9 e 15).
 * Segue estritamente a identidade visual do ZapiTV, suporta desktop, mobile, tablet e Fire TV.
 */
export const EmbedFallbackConsentModal: React.FC<EmbedFallbackConsentModalProps> = ({
  contentTitle,
  season,
  episode,
  onBack,
  onProceed,
}) => {
  const isTvMode = tvModeService.isTvMode();
  const backButtonDomRef = useRef<HTMLButtonElement | null>(null);
  const proceedButtonDomRef = useRef<HTMLButtonElement | null>(null);

  const { ref: backTvRef, focused: isBackFocused } = useTvFocusable({
    focusKey: 'embed-fallback-back',
    focusable: true,
    onEnterPress: onBack,
    onArrowPress: (direction: string) => {
      if (direction === 'up' || direction === 'down' || direction === 'left') {
        return false;
      }
      if (direction === 'right') {
        setFocus('embed-fallback-proceed');
        return false;
      }
      return true;
    },
    soundType: 'hover',
    enterSound: 'close',
    isPlayerControl: true,
  });

  const { ref: proceedTvRef, focused: isProceedFocused } = useTvFocusable({
    focusKey: 'embed-fallback-proceed',
    focusable: true,
    onEnterPress: onProceed,
    onArrowPress: (direction: string) => {
      if (direction === 'up' || direction === 'down' || direction === 'right') {
        return false;
      }
      if (direction === 'left') {
        setFocus('embed-fallback-back');
        return false;
      }
      return true;
    },
    soundType: 'hover',
    enterSound: 'confirm',
    isPlayerControl: true,
  });

  // Foco inicial seguro + suporte a controle remoto (prioridade acima de TvPlaybackErrorScreen=350)
  useEffect(() => {
    tvNavigationManager.resume();

    const focusTimer = setTimeout(() => {
      if (isTvMode) {
        setFocus('embed-fallback-back');
      } else {
        backButtonDomRef.current?.focus();
      }
    }, 60);

    const unregisterBack = tvNavigationManager.registerBackHandler('embed-fallback-consent-modal', 380, () => {
      onBack();
      return true;
    });

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onBack();
        return;
      }
      if (!isTvMode && e.key === 'Tab') {
        const active = document.activeElement;
        if (active === backButtonDomRef.current) {
          e.preventDefault();
          proceedButtonDomRef.current?.focus();
        } else if (active === proceedButtonDomRef.current) {
          e.preventDefault();
          backButtonDomRef.current?.focus();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      clearTimeout(focusTimer);
      unregisterBack();
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [isTvMode, onBack]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="embed-fallback-modal-title"
      data-testid="embed-fallback-consent-modal"
      className="fixed inset-0 z-[3750] bg-black/85 backdrop-blur-md flex items-center justify-center p-4 sm:p-6 select-none animate-in fade-in duration-200"
    >
      <div className="relative w-full max-w-lg rounded-2xl sm:rounded-3xl bg-[#0f1115] border border-white/10 shadow-[0_24px_80px_rgba(0,0,0,0.85)] overflow-hidden p-6 sm:p-8 text-center">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -top-24 left-1/2 -translate-x-1/2 w-72 h-40 rounded-full bg-[#007df7]/20 blur-3xl"
        />

        <div className="relative flex flex-col items-center">
          <div className="w-14 h-14 sm:w-16 sm:h-16 rounded-2xl bg-[#007df7]/15 border border-[#007df7]/35 flex items-center justify-center mb-5 shadow-[0_0_30px_rgba(0,125,247,0.22)]">
            <ShieldAlert className="w-7 h-7 sm:w-8 sm:h-8 text-[#4da3ff]" />
          </div>

          <h2
            id="embed-fallback-modal-title"
            data-testid="embed-fallback-modal-title"
            className="text-xl sm:text-2xl font-black text-white tracking-tight mb-2"
          >
            {EMBED_MOVIES_MODAL_COPY.title}
          </h2>

          {contentTitle && (
            <p className="text-xs font-semibold text-gray-400 mb-4 line-clamp-1 max-w-full">
              {contentTitle}
              {season && episode ? ` · T${season} E${episode}` : ''}
            </p>
          )}

          <div className="space-y-3 text-sm sm:text-[15px] text-gray-300 leading-relaxed max-w-md mb-7">
            <p>{EMBED_MOVIES_MODAL_COPY.bodyLine1}</p>
            <p className="text-gray-200">{EMBED_MOVIES_MODAL_COPY.bodyLine2}</p>
            <p className="font-semibold text-white">{EMBED_MOVIES_MODAL_COPY.bodyLine3}</p>
          </div>

          <div className="flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-center gap-3 w-full sm:w-auto">
            <button
              ref={(el) => {
                backButtonDomRef.current = el;
                if (backTvRef && 'current' in backTvRef) {
                  backTvRef.current = el;
                }
              }}
              type="button"
              data-focus-key="embed-fallback-back"
              data-testid="embed-fallback-back-btn"
              onClick={onBack}
              className={`min-w-[140px] px-6 py-3 rounded-full font-bold text-xs sm:text-sm tracking-wide transition-all cursor-pointer flex items-center justify-center gap-2 bg-white/10 hover:bg-white/20 active:scale-95 text-white border border-white/15 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-300 ${
                isBackFocused
                  ? 'ring-2 ring-cyan-300 ring-offset-2 ring-offset-[#0f1115] scale-105 bg-white/25 shadow-[0_0_20px_rgba(34,211,238,0.4)]'
                  : ''
              }`}
            >
              <ArrowLeft className="w-4 h-4 shrink-0" />
              <span>{EMBED_MOVIES_MODAL_COPY.backButton}</span>
            </button>

            <button
              ref={(el) => {
                proceedButtonDomRef.current = el;
                if (proceedTvRef && 'current' in proceedTvRef) {
                  proceedTvRef.current = el;
                }
              }}
              type="button"
              data-focus-key="embed-fallback-proceed"
              data-testid="embed-fallback-proceed-btn"
              onClick={onProceed}
              className={`min-w-[140px] px-6 py-3 rounded-full font-bold text-xs sm:text-sm tracking-wide transition-all cursor-pointer flex items-center justify-center gap-2 bg-[#007df7] hover:bg-[#0069d9] active:scale-95 text-white shadow-lg shadow-[#007df7]/35 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-300 ${
                isProceedFocused
                  ? 'ring-2 ring-cyan-300 ring-offset-2 ring-offset-[#0f1115] scale-105 bg-[#0069d9] shadow-[0_0_25px_rgba(0,125,247,0.65)]'
                  : ''
              }`}
            >
              <Play className="w-4 h-4 fill-white shrink-0" />
              <span>{EMBED_MOVIES_MODAL_COPY.proceedButton}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
