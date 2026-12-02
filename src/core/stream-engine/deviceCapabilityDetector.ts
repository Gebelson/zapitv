/**
 * ZapiTV Smart Stream Engine — Real Device Capability Detector
 *
 * Detecta capacidades reais do dispositivo via `HTMLMediaElement.canPlayType`,
 * `MediaSource.isTypeSupported` e `navigator.mediaCapabilities` (quando disponíveis),
 * com fallback seguro sem inferir compatibilidade cegamente pelo User-Agent.
 */

import type { StremioStream } from '../stremio/stremioTypes';
import type {
  AudioCodecName,
  DeviceCapabilityProfile,
  DevicePlatformClass,
  FailureCategory,
  HardwareTier,
  StreamContainer,
  StreamProtocol,
  VideoCodecName
} from './types';
import { audioCodecService } from '../audio/audioCodecService';

export interface CandidateCompatibilityAssessment {
  compatible: boolean;
  failureCategory?: FailureCategory;
  reasons: string[];
  protocol: StreamProtocol;
  container: StreamContainer;
  videoCodec: VideoCodecName;
  audioCodec: AudioCodecName;
  resolutionHeight: number;
  requiresMse: boolean;
}

const LOW_END_FIRE_TV_MODELS = /\b(?:aftt|aftm|aftss|afteu|afts|aftka|aftga)\b/i;
const HIGH_END_FIRE_TV_MODELS = /\b(?:aftkm|aftkrt|aftr|afta)\b/i;

export function parseStreamTechnicalMetadata(stream: StremioStream): {
  protocol: StreamProtocol;
  container: StreamContainer;
  videoCodec: VideoCodecName;
  audioCodec: AudioCodecName;
  resolutionHeight: number;
} {
  const url = String(stream.url || '').trim();
  const lowerUrl = url.toLowerCase();
  const text = `${stream.name || ''} ${stream.title || ''} ${stream.description || ''} ${lowerUrl}`.toLowerCase();

  // Protocol & Container
  let protocol: StreamProtocol = 'unknown';
  let container: StreamContainer = 'unknown';

  if (stream.infoHash || lowerUrl.startsWith('magnet:') || lowerUrl.includes('127.0.0.1:11470')) {
    protocol = 'torrent';
  } else if (stream.ytId || /youtube\.com|youtu\.be|embed|player\.php|\.html?(?:\?|$)/i.test(lowerUrl)) {
    protocol = 'embed';
  } else if (lowerUrl.includes('.m3u8') || /\bhls\b|master\.m3u8|playlist\.m3u8/i.test(text)) {
    protocol = 'hls';
    container = 'm3u8';
  } else if (lowerUrl.includes('.mpd') || /\bdash\b|manifest\.mpd/i.test(text)) {
    protocol = 'dash';
    container = 'mpd';
  } else if (/^https?:\/\//i.test(url)) {
    protocol = 'http_direct';
    if (lowerUrl.includes('.webm')) container = 'webm';
    else if (lowerUrl.includes('.mkv') || /\bmkv\b/.test(text)) container = 'mkv';
    else if (lowerUrl.includes('.ts') && !lowerUrl.includes('.tsv')) container = 'ts';
    else if (lowerUrl.includes('.mp4') || lowerUrl.includes('.m4v') || /\bmp4\b/.test(text)) container = 'mp4';
  }

  // Video Codec
  let videoCodec: VideoCodecName = 'unknown';
  if (/\b(?:av1|av01)\b/i.test(text)) videoCodec = 'av1';
  else if (/\b(?:hevc|h\.?265|x265|hvc1|hev1|10[\s-]?bit)\b/i.test(text)) videoCodec = 'hevc';
  else if (/\b(?:vp9|vp09)\b/i.test(text)) videoCodec = 'vp9';
  else if (/\b(?:h\.?264|x264|avc1?|avc)\b/i.test(text)) videoCodec = 'h264';

  // Audio Codec
  let audioCodec: AudioCodecName = 'unknown';
  if (/\b(?:dts(?:[-.\s]?(?:hd|ma|x))?)\b/i.test(text)) audioCodec = 'dts';
  else if (/\b(?:e-?ac-?3|eac3|ddp|dd\+|dolby\s*digital\s*plus|atmos)\b/i.test(text)) audioCodec = 'eac3';
  else if (/\b(?:ac-?3|ac3|dd5\.?1|dolby\s*digital)\b/i.test(text)) audioCodec = 'ac3';
  else if (/\b(?:flac)\b/i.test(text)) audioCodec = 'flac';
  else if (/\b(?:opus)\b/i.test(text)) audioCodec = 'opus';
  else if (/\b(?:mp3)\b/i.test(text)) audioCodec = 'mp3';
  else if (/\b(?:aac|mp4a)\b/i.test(text)) audioCodec = 'aac';

  // Resolution
  let resolutionHeight = 720;
  if (/\b(?:2160p|4k|uhd)\b/i.test(text)) resolutionHeight = 2160;
  else if (/\b(?:1440p|2k|qhd)\b/i.test(text)) resolutionHeight = 1440;
  else if (/\b(?:1080p|full\s*hd|fhd)\b/i.test(text)) resolutionHeight = 1080;
  else if (/\b(?:720p|hd)\b/i.test(text)) resolutionHeight = 720;
  else if (/\b(?:480p|sd)\b/i.test(text)) resolutionHeight = 480;
  else if (/\b(?:360p)\b/i.test(text)) resolutionHeight = 360;

  return { protocol, container, videoCodec, audioCodec, resolutionHeight };
}

class DeviceCapabilityDetector {
  private cachedProfile: DeviceCapabilityProfile | null = null;
  private mediaCapEnriched = false;

  public resetCache(): void {
    this.cachedProfile = null;
    this.mediaCapEnriched = false;
  }

  public detect(override?: Partial<DeviceCapabilityProfile>): DeviceCapabilityProfile {
    if (override) {
      const base = this.detect();
      const merged: DeviceCapabilityProfile = {
        ...base,
        ...override,
        videoCodecs: { ...base.videoCodecs, ...(override.videoCodecs || {}) },
        audioCodecs: { ...base.audioCodecs, ...(override.audioCodecs || {}) },
        containers: { ...base.containers, ...(override.containers || {}) },
        network: { ...base.network, ...(override.network || {}) }
      };
      merged.profileKey = this.buildProfileKey(merged);
      return merged;
    }

    if (this.cachedProfile && Date.now() - this.cachedProfile.detectedAt < 60_000) {
      return this.cachedProfile;
    }

    if (typeof window === 'undefined' || typeof navigator === 'undefined') {
      const serverProfile: DeviceCapabilityProfile = {
        browser: 'other',
        os: 'other',
        platform: 'desktop',
        hardwareTier: 'high',
        isTv: false,
        isFireTv: false,
        isMobile: false,
        isHttpsOrigin: true,
        hlsNative: false,
        hlsMse: true,
        dashMse: true,
        mseSupported: true,
        prefersHls: true,
        maxSafeResolution: 2160,
        memoryCapMb: 120,
        videoCodecs: { h264: true, hevc: false, vp9: true, av1: true },
        audioCodecs: { aac: true, opus: true, mp3: true, ac3: false, eac3: false, dts: false, flac: true },
        containers: { mp4: true, webm: true, mkv: false, m3u8: true, mpd: true },
        network: { effectiveType: '4g', downlinkMbps: 25, rttMs: 50, saveData: false, isSlow: false },
        mediaCapabilitiesApiAvailable: false,
        canPlayTypeApiAvailable: false,
        profileKey: 'desktop:high:h264:hls-mse',
        detectedAt: Date.now()
      };
      this.cachedProfile = serverProfile;
      return serverProfile;
    }

    const ua = navigator.userAgent || '';
    const lowerUa = ua.toLowerCase();
    const isIpadOs = navigator.platform === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1;
    const isIos = /iphone|ipad|ipod/i.test(ua) || isIpadOs;
    const isFireTv = /aft[a-z]{1,4}\b|amazon|fire\s*tv|silk/i.test(ua);
    const isAndroidTv = !isFireTv && /android\s*tv|googletv|bravia|shield|mibox|chromecast/i.test(ua);
    const isSmartTv = isFireTv || isAndroidTv || /tizen|webos|web0s|smart-?tv|viera|netcast|msx/i.test(ua) ||
      (typeof window.location !== 'undefined' && (window.location.pathname.startsWith('/tv') || window.location.search.includes('tv=1')));
    const isAndroidMobile = !isSmartTv && /android/i.test(ua);
    const isMobile = !isSmartTv && (isIos || isAndroidMobile || /mobile/i.test(ua));

    let platform: DevicePlatformClass = 'desktop';
    if (isFireTv) platform = 'fire_tv';
    else if (isAndroidTv) platform = 'android_tv';
    else if (isSmartTv) platform = 'smart_tv';
    else if (isIos) platform = 'ios';
    else if (isAndroidMobile) platform = 'android_mobile';

    let os: DeviceCapabilityProfile['os'] = 'other';
    if (isFireTv) os = 'fireos';
    else if (isIos) os = 'ios';
    else if (/android/i.test(ua)) os = 'android';
    else if (/tizen/i.test(ua)) os = 'tizen';
    else if (/webos|web0s/i.test(ua)) os = 'webos';
    else if (/windows/i.test(ua)) os = 'windows';
    else if (/mac os x|macintosh/i.test(ua)) os = 'macos';
    else if (/linux/i.test(ua)) os = 'linux';

    let browser: DeviceCapabilityProfile['browser'] = 'other';
    if (/silk\//i.test(ua)) browser = 'silk';
    else if (/edg\//i.test(ua)) browser = 'edge';
    else if (/chrome|crios/i.test(ua)) browser = 'chrome';
    else if (/firefox|fxios/i.test(ua)) browser = 'firefox';
    else if (/safari/i.test(ua)) browser = 'safari';
    else if (/wv\)|webview/i.test(ua)) browser = 'webview';

    const deviceMemory = Number((navigator as any).deviceMemory || 0);
    const cores = Number(navigator.hardwareConcurrency || 0);

    let hardwareTier: HardwareTier = 'high';
    if (isFireTv) {
      if (LOW_END_FIRE_TV_MODELS.test(ua) || (deviceMemory > 0 && deviceMemory <= 2)) hardwareTier = 'eco';
      else if (HIGH_END_FIRE_TV_MODELS.test(ua) && deviceMemory >= 3) hardwareTier = 'balanced';
      else hardwareTier = 'eco';
    } else if (isSmartTv) {
      hardwareTier = (deviceMemory > 0 && deviceMemory <= 2) || (cores > 0 && cores <= 4) ? 'eco' : 'balanced';
    } else if (isMobile) {
      hardwareTier = (deviceMemory > 0 && deviceMemory <= 2) ? 'eco' : 'balanced';
    } else if ((deviceMemory > 0 && deviceMemory <= 2) || (cores > 0 && cores <= 2)) {
      hardwareTier = 'balanced';
    }

    // Real capability probes via HTMLMediaElement.canPlayType & MediaSource.isTypeSupported
    let videoEl: HTMLVideoElement | null = null;
    let canPlayTypeApiAvailable = false;
    try {
      if (typeof document !== 'undefined') {
        videoEl = document.createElement('video');
        canPlayTypeApiAvailable = typeof videoEl?.canPlayType === 'function';
      }
    } catch {
      videoEl = null;
    }

    const probeCanPlay = (mime: string): boolean => {
      if (!videoEl || !canPlayTypeApiAvailable) return false;
      try {
        const res = videoEl.canPlayType(mime);
        return res === 'probably' || res === 'maybe';
      } catch {
        return false;
      }
    };

    const mseApi = typeof window !== 'undefined' ? (window as any).MediaSource || (window as any).ManagedMediaSource : undefined;
    const mseSupported = Boolean(mseApi && typeof mseApi.isTypeSupported === 'function');
    const probeMse = (mime: string): boolean => {
      if (!mseSupported) return false;
      try {
        return Boolean(mseApi.isTypeSupported(mime));
      } catch {
        return false;
      }
    };

    const hlsNative = probeCanPlay('application/vnd.apple.mpegurl') || probeCanPlay('application/x-mpegURL');
    const hlsMse = mseSupported && (probeMse('video/mp4; codecs="avc1.42E01E,mp4a.40.2"') || probeMse('video/mp2t; codecs="avc1.42E01E,mp4a.40.2"'));
    const dashMse = mseSupported && probeMse('video/mp4; codecs="avc1.640028"');

    const h264 = canPlayTypeApiAvailable
      ? (probeCanPlay('video/mp4; codecs="avc1.42E01E"') || probeCanPlay('video/mp4; codecs="avc1.640028"') || probeMse('video/mp4; codecs="avc1.42E01E"'))
      : true;
    const hevc = canPlayTypeApiAvailable
      ? (probeCanPlay('video/mp4; codecs="hvc1.1.6.L93.B0"') || probeCanPlay('video/mp4; codecs="hev1.1.6.L93.B0"') || probeMse('video/mp4; codecs="hvc1.1.6.L93.B0"'))
      : (isIos || isSmartTv);
    const vp9 = canPlayTypeApiAvailable
      ? (probeCanPlay('video/webm; codecs="vp9"') || probeCanPlay('video/mp4; codecs="vp09.00.10.08"') || probeMse('video/webm; codecs="vp9"'))
      : !isIos;
    const av1 = canPlayTypeApiAvailable
      ? (probeCanPlay('video/mp4; codecs="av01.0.04M.08"') || probeMse('video/mp4; codecs="av01.0.04M.08"'))
      : false;

    const audioCaps = audioCodecService.getCapabilities();
    const mp4Container = canPlayTypeApiAvailable ? probeCanPlay('video/mp4') : true;
    const webmContainer = canPlayTypeApiAvailable ? probeCanPlay('video/webm') : !isIos;
    // MKV raramente é nativo no iOS/Safari e gera falhas de áudio/seek em diversos navegadores web
    const mkvContainer = canPlayTypeApiAvailable ? probeCanPlay('video/x-matroska') && !isIos && browser !== 'safari' : false;

    const conn = (navigator as any).connection || (navigator as any).mozConnection || (navigator as any).webkitConnection;
    const effectiveType = String(conn?.effectiveType || '4g');
    const downlinkMbps = typeof conn?.downlink === 'number' && conn.downlink > 0 ? conn.downlink : 15;
    const rttMs = typeof conn?.rtt === 'number' && conn.rtt > 0 ? conn.rtt : 60;
    const saveData = Boolean(conn?.saveData);
    const isSlow = saveData || effectiveType === 'slow-2g' || effectiveType === '2g' || effectiveType === '3g' || downlinkMbps < 3 || rttMs > 450;

    const maxSafeResolution: DeviceCapabilityProfile['maxSafeResolution'] =
      (hardwareTier === 'eco' || isSlow) ? (isSlow && downlinkMbps < 1.5 ? 720 : 1080) :
      (isMobile && !isIos) ? 1080 : 2160;
    const memoryCapMb = isFireTv ? (hardwareTier === 'eco' ? 20 : 32) : (isSmartTv ? 36 : (isMobile ? 48 : 96));

    const mediaCapabilitiesApiAvailable = Boolean(
      typeof navigator !== 'undefined' &&
      (navigator as any).mediaCapabilities &&
      typeof (navigator as any).mediaCapabilities.decodingInfo === 'function'
    );

    const profile: DeviceCapabilityProfile = {
      browser,
      os,
      platform,
      hardwareTier,
      isTv: isSmartTv,
      isFireTv,
      isMobile,
      isHttpsOrigin: typeof window.location !== 'undefined' ? window.location.protocol === 'https:' : true,
      hlsNative,
      hlsMse,
      dashMse,
      mseSupported,
      prefersHls: isSmartTv || isIos || isMobile || isSlow,
      maxSafeResolution,
      memoryCapMb,
      videoCodecs: { h264, hevc, vp9, av1 },
      audioCodecs: {
        aac: audioCaps.aac,
        opus: audioCaps.opus,
        mp3: audioCaps.mp3,
        ac3: audioCaps.ac3,
        eac3: audioCaps.eac3,
        dts: audioCaps.dts,
        flac: audioCaps.flac
      },
      containers: {
        mp4: mp4Container,
        webm: webmContainer,
        mkv: mkvContainer,
        m3u8: hlsNative || hlsMse,
        mpd: dashMse
      },
      network: {
        effectiveType,
        downlinkMbps,
        rttMs,
        saveData,
        isSlow
      },
      mediaCapabilitiesApiAvailable,
      canPlayTypeApiAvailable,
      profileKey: '',
      detectedAt: Date.now()
    };

    profile.profileKey = this.buildProfileKey(profile);
    this.cachedProfile = profile;

    if (mediaCapabilitiesApiAvailable && !this.mediaCapEnriched) {
      this.enrichWithMediaCapabilities(profile).catch(() => {});
    }

    return profile;
  }

  private async enrichWithMediaCapabilities(profile: DeviceCapabilityProfile): Promise<void> {
    this.mediaCapEnriched = true;
    const mc = (navigator as any).mediaCapabilities;
    if (!mc || typeof mc.decodingInfo !== 'function') return;

    const checks: Array<{ key: keyof DeviceCapabilityProfile['videoCodecs']; contentType: string }> = [
      { key: 'hevc', contentType: 'video/mp4; codecs="hvc1.1.6.L93.B0"' },
      { key: 'vp9', contentType: 'video/webm; codecs="vp09.00.10.08"' },
      { key: 'av1', contentType: 'video/mp4; codecs="av01.0.04M.08"' }
    ];

    for (const check of checks) {
      try {
        const res = await mc.decodingInfo({
          type: 'media-source',
          video: {
            contentType: check.contentType,
            width: 1920,
            height: 1080,
            bitrate: 4_000_000,
            framerate: 30
          }
        });
        if (typeof res?.supported === 'boolean') {
          profile.videoCodecs[check.key] = Boolean(res.supported && (res.smooth !== false));
        }
      } catch {
        // Fallback seguro já calculado via canPlayType
      }
    }
    profile.profileKey = this.buildProfileKey(profile);
  }

  private buildProfileKey(p: DeviceCapabilityProfile): string {
    const hlsMode = p.hlsMse ? 'hls-mse' : (p.hlsNative ? 'hls-native' : 'no-hls');
    const vTag = p.videoCodecs.hevc ? 'hevc' : 'h264';
    const aTag = p.audioCodecs.eac3 ? 'eac3' : 'aac';
    return `${p.platform}:${p.hardwareTier}:${vTag}:${aTag}:${hlsMode}`;
  }

  /**
   * Avalia compatibilidade técnica real de um stream frente ao perfil do dispositivo atual.
   */
  public assessCompatibility(
    stream: StremioStream,
    profileOverride?: DeviceCapabilityProfile
  ): CandidateCompatibilityAssessment {
    const profile = profileOverride || this.detect();
    const meta = parseStreamTechnicalMetadata(stream);
    const reasons: string[] = [];

    if (meta.protocol === 'torrent') {
      return {
        compatible: false,
        failureCategory: 'TORRENT_NO_ENGINE',
        reasons: ['Stream torrent/P2P requer motor local indisponível'],
        ...meta,
        requiresMse: false
      };
    }

    if (meta.protocol === 'embed') {
      return {
        compatible: false,
        failureCategory: 'MIME_INVALID',
        reasons: ['Embed/página web externa não é stream direto reproduzível'],
        ...meta,
        requiresMse: false
      };
    }

    const url = String(stream.url || '').trim();
    if (!url || (!/^https?:\/\//i.test(url) && !url.startsWith('/'))) {
      return {
        compatible: false,
        failureCategory: 'ORIGIN_UNAVAILABLE',
        reasons: ['URL de stream ausente ou protocolo não suportado'],
        ...meta,
        requiresMse: false
      };
    }

    if (profile.isHttpsOrigin && url.toLowerCase().startsWith('http://')) {
      return {
        compatible: false,
        failureCategory: 'SECURITY_BLOCKED',
        reasons: ['Conteúdo misto (HTTP em origem HTTPS) bloqueado pelo navegador'],
        ...meta,
        requiresMse: false
      };
    }

    // Protocolo HLS/DASH sem suporte
    if (meta.protocol === 'hls' && !profile.containers.m3u8) {
      return {
        compatible: false,
        failureCategory: 'CODEC_INCOMPATIBLE',
        reasons: ['Dispositivo não suporta HLS nativo nem via MSE'],
        ...meta,
        requiresMse: true
      };
    }
    if (meta.protocol === 'dash' && !profile.containers.mpd) {
      return {
        compatible: false,
        failureCategory: 'CODEC_INCOMPATIBLE',
        reasons: ['Dispositivo não suporta MPEG-DASH via MSE'],
        ...meta,
        requiresMse: true
      };
    }

    // Contêiner MKV em dispositivos sem suporte (ex: iOS/Safari/web padrão)
    if (meta.container === 'mkv' && !profile.containers.mkv) {
      return {
        compatible: false,
        failureCategory: 'CODEC_INCOMPATIBLE',
        reasons: ['Contêiner MKV não suportado nativamente neste dispositivo'],
        ...meta,
        requiresMse: false
      };
    }

    // Codec de vídeo explicitamente incompatível
    if (meta.videoCodec === 'hevc' && !profile.videoCodecs.hevc) {
      return {
        compatible: false,
        failureCategory: 'CODEC_INCOMPATIBLE',
        reasons: ['Codec de vídeo HEVC/H.265 não suportado pelo dispositivo atual'],
        ...meta,
        requiresMse: meta.protocol === 'hls' || meta.protocol === 'dash'
      };
    }
    if (meta.videoCodec === 'av1' && !profile.videoCodecs.av1) {
      return {
        compatible: false,
        failureCategory: 'CODEC_INCOMPATIBLE',
        reasons: ['Codec de vídeo AV1 não suportado pelo dispositivo atual'],
        ...meta,
        requiresMse: meta.protocol === 'hls' || meta.protocol === 'dash'
      };
    }
    if (meta.videoCodec === 'vp9' && !profile.videoCodecs.vp9) {
      return {
        compatible: false,
        failureCategory: 'CODEC_INCOMPATIBLE',
        reasons: ['Codec de vídeo VP9 não suportado pelo dispositivo atual'],
        ...meta,
        requiresMse: meta.protocol === 'hls' || meta.protocol === 'dash'
      };
    }

    // Codec de áudio explicitamente incompatível (sem AAC declarado em paralelo)
    const combinedLower = `${stream.name || ''} ${stream.title || ''} ${stream.description || ''}`.toLowerCase();
    const hasUniversalAudioFallback = /\b(?:aac|mp3|opus)\b/i.test(combinedLower);
    if (!hasUniversalAudioFallback) {
      if (meta.audioCodec === 'dts' && !profile.audioCodecs.dts) {
        return {
          compatible: false,
          failureCategory: 'CODEC_INCOMPATIBLE',
          reasons: ['Áudio DTS incompatível sem faixa AAC alternativa'],
          ...meta,
          requiresMse: meta.protocol === 'hls' || meta.protocol === 'dash'
        };
      }
      if (meta.audioCodec === 'eac3' && !profile.audioCodecs.eac3 && meta.protocol !== 'hls') {
        return {
          compatible: false,
          failureCategory: 'CODEC_INCOMPATIBLE',
          reasons: ['Áudio E-AC-3/DD+ em MP4 direto incompatível com o navegador atual'],
          ...meta,
          requiresMse: false
        };
      }
      if (meta.audioCodec === 'ac3' && !profile.audioCodecs.ac3 && meta.protocol !== 'hls') {
        return {
          compatible: false,
          failureCategory: 'CODEC_INCOMPATIBLE',
          reasons: ['Áudio AC-3 em MP4 direto incompatível com o navegador atual'],
          ...meta,
          requiresMse: false
        };
      }
    }

    reasons.push(`Compatível (${meta.protocol}/${meta.container}, ${meta.videoCodec}/${meta.audioCodec}, ${meta.resolutionHeight}p)`);
    return {
      compatible: true,
      reasons,
      ...meta,
      requiresMse: meta.protocol === 'hls' ? !profile.hlsNative : meta.protocol === 'dash'
    };
  }
}

export const deviceCapabilityDetector = new DeviceCapabilityDetector();
