import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, ArrowLeft, Maximize2, Minimize2, RotateCcw } from 'lucide-react';
import { setFocus } from '@noriginmedia/norigin-spatial-navigation';
import { useTvFocusable } from '../../core/tv/useTvFocusable';
import { tvNavigationManager } from '../../core/tv/tvNavigationManager';
import { tvModeService } from '../../core/tv/tvModeService';
import { ZapiLoader } from '../common/ZapiLoader';
import {
  assertStrictEmbedSandbox,
  EMBED_MOVIES_ALLOW_ATTR,
  EMBED_MOVIES_LOAD_TIMEOUT_MS,
  EMBED_MOVIES_REFERRER_POLICY,
  EMBED_MOVIES_SANDBOX_ATTR,
  type EmbedMoviesCanonicalDescriptor,
  validateEmbedMoviesUrl,
} from '../../core/fallback/embedMoviesFallbackService';

export interface EmbedFallbackPlayerProps {
  descriptor: EmbedMoviesCanonicalDescriptor;
  onClose: () => void;
  loadTimeoutMs?: number;
}

type EmbedLifecycleState = 'loading' | 'loaded_unconfirmed' | 'error' | 'timeout' | 'blocked';

/**
 * Player alternativo isolado via iframe (EmbedMovies — último recurso).
 *
 * Garantias obrigatórias:
 * - Isolamento rigoroso por sandbox sem allow-popups, allow-top-navigation ou allow-downloads (Regras 10 e 11).
 * - Nunca sobrepõe controles do ZapiPlayer sobre o iframe (Regra 13 — barra dedicada fora da área do iframe).
 * - Preserva botão Voltar do ZapiTV sempre acessível fora do iframe + suporte Fire TV/TV/Mobile/Desktop (Regras 14 e 15).
 * - Nunca marca reprodução como confirmada pelo evento onLoad do iframe (Regra 23).
 * - Nunca simula progresso nem grava histórico de retomada (Regra 18).
 * - Não classifica áudio como dublado PT-BR sem evidência (Regra 17).
 * - Desmontagem completa do iframe (limpeza de src -> about:blank e timers) ao sair (Regra 19).
 */
export const EmbedFallbackPlayer: React.FC<EmbedFallbackPlayerProps> = ({
  descriptor,
  onClose,
  loadTimeoutMs = EMBED_MOVIES_LOAD_TIMEOUT_MS,
}) => {
  const isTvMode = tvModeService.isTvMode();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const exitBtnDomRef = useRef<HTMLButtonElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const closedRef = useRef<boolean>(false);

  const isSecurityContractValid =
    validateEmbedMoviesUrl(descriptor.embedUrl) && assertStrictEmbedSandbox(EMBED_MOVIES_SANDBOX_ATTR);

  const [lifecycleState, setLifecycleState] = useState<EmbedLifecycleState>(() =>
    isSecurityContractValid ? 'loading' : 'blocked'
  );
  const [showLoadingVeil, setShowLoadingVeil] = useState<boolean>(() => isSecurityContractValid);
  const [isSlowLoad, setIsSlowLoad] = useState<boolean>(false);
  const [reloadNonce, setReloadNonce] = useState<number>(0);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  const [canFullscreen, setCanFullscreen] = useState<boolean>(false);

  const teardownIframe = useCallback(() => {
    const frame = iframeRef.current;
    if (frame) {
      try {
        frame.src = 'about:blank';
      } catch {
        // Ignora erro de limpeza caso o nó já esteja desconectado
      }
    }
  }, []);

  const exitFullscreenIfActive = useCallback(() => {
    try {
      if (typeof document !== 'undefined' && document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
      }
    } catch {
      // Ambiente sem Fullscreen API
    }
  }, []);

  const handleSafeClose = useCallback(() => {
    if (closedRef.current) return;
    closedRef.current = true;
    teardownIframe();
    exitFullscreenIfActive();
    onCloseRef.current();
  }, [exitFullscreenIfActive, teardownIframe]);

  const handleToggleFullscreen = useCallback(async () => {
    const target = containerRef.current;
    if (!target || typeof document === 'undefined') return;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (typeof target.requestFullscreen === 'function') {
        await target.requestFullscreen();
      }
    } catch {
      // Dispositivo/navegador restringiu fullscreen
    }
  }, []);

  const handleRetryEmbed = useCallback(() => {
    if (!isSecurityContractValid) {
      setLifecycleState('blocked');
      setShowLoadingVeil(false);
      return;
    }
    teardownIframe();
    setLifecycleState('loading');
    setShowLoadingVeil(true);
    setIsSlowLoad(false);
    setReloadNonce((n) => n + 1);
  }, [isSecurityContractValid, teardownIframe]);

  // Detecção de suporte a Fullscreen API no dispositivo
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const supported =
      Boolean(document.fullscreenEnabled) &&
      typeof containerRef.current?.requestFullscreen === 'function';
    setCanFullscreen(supported);

    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
    };
  }, []);

  // Libera a cortina visual de carregamento rapidamente (<= 2.2s) para não obstruir
  // players cujo evento window.onload é atrasado por beacons/anúncios terceiros.
  useEffect(() => {
    if (!showLoadingVeil) return;
    const veilTimer = setTimeout(() => {
      setShowLoadingVeil(false);
    }, 2200);
    return () => clearTimeout(veilTimer);
  }, [showLoadingVeil, reloadNonce]);

  // Monitor de lentidão/timeout sem destruir vídeo já interativo; oferece recarga imediata na barra do ZapiTV
  useEffect(() => {
    if (lifecycleState !== 'loading') return;
    const timer = setTimeout(() => {
      setShowLoadingVeil(false);
      setIsSlowLoad(true);
    }, loadTimeoutMs);
    return () => clearTimeout(timer);
  }, [lifecycleState, loadTimeoutMs, reloadNonce]);

  // Navegação espacial TV / Fire TV — mantém botão Voltar sempre acessível no DOM pai
  const { ref: exitTvRef, focused: isExitFocused } = useTvFocusable({
    focusKey: 'embed-fallback-exit',
    focusable: true,
    onEnterPress: handleSafeClose,
    onArrowPress: (direction: string) => {
      if (direction === 'up' || direction === 'left') return false;
      if (direction === 'right' && canFullscreen) {
        setFocus('embed-fallback-fullscreen');
        return false;
      }
      if (direction === 'down' && (lifecycleState === 'timeout' || lifecycleState === 'error')) {
        setFocus('embed-fallback-retry');
        return false;
      }
      return false;
    },
    soundType: 'hover',
    enterSound: 'close',
    isPlayerControl: true,
  });

  const { ref: fsTvRef, focused: isFsFocused } = useTvFocusable({
    focusKey: 'embed-fallback-fullscreen',
    focusable: canFullscreen,
    onEnterPress: () => {
      handleToggleFullscreen();
    },
    onArrowPress: (direction: string) => {
      if (direction === 'up' || direction === 'right') return false;
      if (direction === 'left') {
        setFocus('embed-fallback-exit');
        return false;
      }
      return false;
    },
    soundType: 'hover',
    enterSound: 'confirm',
    isPlayerControl: true,
  });

  const { ref: retryTvRef, focused: isRetryFocused } = useTvFocusable({
    focusKey: 'embed-fallback-retry',
    focusable: lifecycleState === 'timeout' || lifecycleState === 'error',
    onEnterPress: handleRetryEmbed,
    onArrowPress: (direction: string) => {
      if (direction === 'up') {
        setFocus('embed-fallback-exit');
        return false;
      }
      return false;
    },
    soundType: 'hover',
    enterSound: 'confirm',
    isPlayerControl: true,
  });

  // Back handler de alta prioridade (390) + guarda de histórico para botão Voltar físico (Fire TV / Android)
  useEffect(() => {
    closedRef.current = false;
    tvNavigationManager.resume();

    const focusTimer = setTimeout(() => {
      if (isTvMode) {
        setFocus('embed-fallback-exit');
      } else {
        exitBtnDomRef.current?.focus();
      }
    }, 80);

    const unregisterBack = tvNavigationManager.registerBackHandler('embed-fallback-player', 390, () => {
      handleSafeClose();
      return true;
    });

    const handleKeyDown = (e: KeyboardEvent) => {
      const isBackKey =
        e.key === 'Escape' ||
        e.key === 'Back' ||
        e.key === 'GoBack' ||
        e.key === 'BrowserBack' ||
        e.key === 'Return' ||
        e.keyCode === 27 ||
        e.keyCode === 4 ||
        e.keyCode === 10009 ||
        e.keyCode === 461;
      if (isBackKey) {
        e.preventDefault();
        e.stopPropagation();
        handleSafeClose();
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);

    return () => {
      clearTimeout(focusTimer);
      unregisterBack();
      window.removeEventListener('keydown', handleKeyDown, true);
      teardownIframe();
      exitFullscreenIfActive();
    };
  }, [exitFullscreenIfActive, handleSafeClose, isTvMode, teardownIframe]);

  const displaySeason = descriptor.presentationSeason ?? descriptor.season;
  const displayEpisode = descriptor.presentationEpisode ?? descriptor.episode;

  return (
    <div
      ref={containerRef}
      data-testid="embed-fallback-player"
      data-embed-state={lifecycleState}
      data-playback-confirmed="false"
      data-progress-sync="unsupported"
      data-audio-classification={descriptor.audioClassification}
      className="fixed inset-0 z-[2200] bg-[#05070a] flex flex-col w-screen h-screen overflow-hidden select-none"
    >
      {/* Barra superior exclusiva do ZapiTV — fora da área do iframe (zero sobreposição de controles, Regra 13 e 14) */}
      <header
        data-testid="embed-fallback-header"
        className="shrink-0 h-12 sm:h-14 px-3 sm:px-5 bg-[#0a0d12] border-b border-white/10 flex items-center justify-between gap-3 z-20"
      >
        <div className="flex items-center gap-3 min-w-0">
          <button
            ref={(el) => {
              exitBtnDomRef.current = el;
              if (exitTvRef && 'current' in exitTvRef) {
                exitTvRef.current = el;
              }
            }}
            type="button"
            data-focus-key="embed-fallback-exit"
            data-testid="embed-fallback-exit-btn"
            onClick={handleSafeClose}
            className={`px-3.5 sm:px-4 py-1.5 sm:py-2 rounded-full bg-white/10 hover:bg-white/20 active:scale-95 text-white text-xs sm:text-sm font-bold tracking-wide transition-all cursor-pointer flex items-center gap-1.5 shrink-0 border border-white/15 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-300 ${
              isExitFocused
                ? 'ring-2 ring-cyan-300 ring-offset-2 ring-offset-[#0a0d12] bg-[#007df7] border-cyan-300 shadow-[0_0_20px_rgba(34,211,238,0.45)]'
                : ''
            }`}
          >
            <ArrowLeft className="w-4 h-4 shrink-0" />
            <span>Voltar</span>
          </button>

          <div className="min-w-0 flex items-center gap-2">
            <span className="text-white font-bold text-xs sm:text-sm truncate">
              {descriptor.canonicalTitle}
            </span>
            {displaySeason && displayEpisode && (
              <span className="shrink-0 px-2 py-0.5 rounded-md bg-white/10 text-gray-200 text-[11px] font-semibold">
                T{displaySeason} · E{displayEpisode}
              </span>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {isSlowLoad && (
            <button
              type="button"
              data-testid="embed-fallback-reload-btn"
              onClick={handleRetryEmbed}
              className="px-3 py-1 rounded-full bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-[11px] font-bold text-amber-200 transition-all cursor-pointer flex items-center gap-1.5"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Recarregar</span>
            </button>
          )}
          <span
            data-testid="embed-fallback-badge"
            className="hidden sm:inline-flex items-center px-2.5 py-1 rounded-full bg-white/5 border border-white/10 text-[10px] font-bold uppercase tracking-wider text-gray-300"
          >
            Player alternativo
          </span>

          {canFullscreen && (
            <button
              ref={(el) => {
                if (fsTvRef && 'current' in fsTvRef) {
                  fsTvRef.current = el;
                }
              }}
              type="button"
              data-focus-key="embed-fallback-fullscreen"
              data-testid="embed-fallback-fullscreen-btn"
              onClick={handleToggleFullscreen}
              aria-label={isFullscreen ? 'Sair da tela cheia' : 'Tela cheia'}
              className={`p-2 rounded-full bg-white/10 hover:bg-white/20 text-white border border-white/15 transition-all cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-300 ${
                isFsFocused
                  ? 'ring-2 ring-cyan-300 ring-offset-2 ring-offset-[#0a0d12] bg-[#007df7]'
                  : ''
              }`}
            >
              {isFullscreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
            </button>
          )}
        </div>
      </header>

      {/* Área dedicada e isolada do iframe — sem nenhum controle do ZapiPlayer sobreposto */}
      <main className="relative flex-1 w-full min-h-0 bg-black">
        {(lifecycleState === 'loading' || lifecycleState === 'loaded_unconfirmed') && isSecurityContractValid && (
          <iframe
            key={`${descriptor.embedUrl}#${reloadNonce}`}
            ref={iframeRef}
            data-testid="embed-fallback-iframe"
            title={`Player alternativo — ${descriptor.canonicalTitle}`}
            src={descriptor.embedUrl}
            sandbox={EMBED_MOVIES_SANDBOX_ATTR}
            allow={EMBED_MOVIES_ALLOW_ATTR}
            referrerPolicy={EMBED_MOVIES_REFERRER_POLICY}
            allowFullScreen
            loading="eager"
            className="w-full h-full border-0 block bg-black"
            onLoad={() => {
              // Regra 23: onLoad indica apenas carregamento do documento do iframe, NUNCA confirmação de reprodução.
              setShowLoadingVeil(false);
              setIsSlowLoad(false);
              setLifecycleState((prev) => (prev === 'loading' ? 'loaded_unconfirmed' : prev));
            }}
            onError={() => {
              teardownIframe();
              setShowLoadingVeil(false);
              setLifecycleState('error');
            }}
          />
        )}

        {showLoadingVeil && lifecycleState === 'loading' && (
          <div
            data-testid="embed-fallback-loading"
            className="pointer-events-none absolute inset-0 bg-black/80 flex flex-col items-center justify-center gap-4 text-center px-6"
          >
            <ZapiLoader size="lg" />
            <p className="text-sm text-gray-300 font-medium">
              Carregando player alternativo...
            </p>
          </div>
        )}

        {(lifecycleState === 'timeout' || lifecycleState === 'error' || lifecycleState === 'blocked') && (
          <div
            data-testid="embed-fallback-error"
            className="absolute inset-0 bg-[#05070a] flex flex-col items-center justify-center p-6 text-center"
          >
            <div className="w-16 h-16 rounded-full bg-red-500/10 border border-red-500/30 flex items-center justify-center mb-5">
              <AlertCircle className="w-8 h-8 text-red-400" />
            </div>
            <h3 className="text-xl font-black text-white mb-2">
              Player alternativo indisponível no momento
            </h3>
            <p className="text-sm text-gray-400 max-w-md mb-6 leading-relaxed">
              {lifecycleState === 'timeout'
                ? 'O player alternativo demorou demais para responder. Tente novamente ou volte aos detalhes.'
                : lifecycleState === 'blocked'
                  ? 'A fonte alternativa não atende aos requisitos de isolamento seguro do ZapiTV.'
                  : 'Não foi possível carregar o player alternativo com segurança agora.'}
            </p>
            <div className="flex flex-wrap items-center justify-center gap-3">
              {lifecycleState !== 'blocked' && (
                <button
                  ref={(el) => {
                    if (retryTvRef && 'current' in retryTvRef) {
                      retryTvRef.current = el;
                    }
                  }}
                  type="button"
                  data-focus-key="embed-fallback-retry"
                  data-testid="embed-fallback-retry-btn"
                  onClick={handleRetryEmbed}
                  className={`px-5 py-2.5 rounded-full bg-white/10 hover:bg-white/20 text-white text-xs font-bold uppercase tracking-wider transition-all cursor-pointer flex items-center gap-2 border border-white/15 ${
                    isRetryFocused ? 'ring-2 ring-cyan-300 ring-offset-2 ring-offset-black scale-105' : ''
                  }`}
                >
                  <RotateCcw className="w-4 h-4" />
                  <span>Tentar novamente</span>
                </button>
              )}
              <button
                type="button"
                data-testid="embed-fallback-error-back-btn"
                onClick={handleSafeClose}
                className="px-6 py-2.5 rounded-full bg-[#007df7] hover:bg-[#0069d9] text-white text-xs font-bold uppercase tracking-wider transition-all cursor-pointer shadow-lg shadow-[#007df7]/30"
              >
                Voltar
              </button>
            </div>
          </div>
        )}
      </main>
    </div>
  );
};
