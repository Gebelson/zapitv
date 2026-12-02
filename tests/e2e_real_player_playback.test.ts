/**
 * ZAPITV — Teste End-to-End Real de Reprodução e Decodificação de Vídeo em Navegador
 * 
 * Requisito 1 do Incidente P0:
 * - Executa o ZapiPlayer verdadeiro em Chromium real.
 * - Utiliza uma fonte de vídeo autorizada obtida pela rede.
 * - Verifica a resposta da mídia e o estado do elemento <video> principal.
 * - Confirma avanço real do relógio de decodificação: video.currentTime > 0.5s sem qualquer manipulação artificial.
 * - Confirma dimensões reais decodificadas (videoWidth > 0, videoHeight > 0) e ausência de erro.
 */

import assert from 'node:assert/strict';
import fs from 'fs';
import { createServer } from 'vite';
import { chromium } from 'playwright';

async function runRealPlayerE2E() {
  console.log('========================================================================');
  console.log('--- ZAPITV | TESTE REAL DE NAVEGADOR: REPRODUÇÃO E DECODIFICAÇÃO E2E ---');
  console.log('========================================================================\n');

  const chromePath = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'
  ].filter(Boolean).find(p => p && fs.existsSync(p));

  console.log('[1/4] Iniciando servidor Vite para o harness do player real...');
  const server = await createServer({
    server: { host: '127.0.0.1', port: 0 },
    logLevel: 'error'
  });
  await server.listen();
  const address = server.httpServer?.address();
  const port = typeof address === 'object' && address ? address.port : 3000;
  const baseUrl = `http://127.0.0.1:${port}`;
  console.log(`  ✓ Servidor Vite ativo em: ${baseUrl}`);

  console.log('[2/4] Lançando Chromium real para decodificação de mídia...');
  const browser = await chromium.launch({
    headless: true,
    executablePath: chromePath,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--autoplay-policy=no-user-gesture-required'
    ]
  }).catch(async error => { await server.close(); throw error; });

  const page = await browser.newPage({
    viewport: { width: 1280, height: 720 },
    serviceWorkers: 'block'
  });

  try {
    await page.route('**/*', route => new URL(route.request().url()).origin === baseUrl
      ? route.continue() : route.abort('blockedbyclient'));

    const errors: string[] = [];
    page.on('pageerror', err => errors.push(err.message));
    const expectedSource = new URL('/test-videos/anime_480p_sample.mp4', baseUrl).href;
    const mediaResponses: number[] = [];
    page.on('response', res => {
      if (res.url() === expectedSource) mediaResponses.push(res.status());
    });

    console.log('[3/4] Carregando ZapiPlayer com mídia de teste local...');
    await page.goto(`${baseUrl}/tests/harness/real_player_preview.html`, {
      waitUntil: 'domcontentloaded', timeout: 30_000
    });

    // Only the application may start the video. Observe the main element,
    // so a playing intro or a nonzero resume position cannot satisfy this test.
    const selector = 'video[data-zapi-main-video="true"]';
    const video = page.locator(selector);
    await page.waitForFunction(({ selector, expectedSource }) => {
      const el = document.querySelector<HTMLVideoElement>(selector);
      return el?.currentSrc === expectedSource && !el.paused && !el.error &&
        el.videoWidth > 0 && el.videoHeight > 0 && el.currentTime > 0.5;
    }, { selector, expectedSource }, { timeout: 30_000 }).catch(async error => {
      const state = await video.evaluateAll(elements => elements.map(node => {
        const el = node as HTMLVideoElement;
        return { time: el.currentTime, paused: el.paused, ready: el.readyState, error: el.error?.code,
          path: el.currentSrc ? new URL(el.currentSrc).pathname : null };
      }));
      console.error('Player startup', { state, mediaResponses, pageErrors: errors });
      throw error;
    });

    console.log('[4/4] Medindo o avanço do vídeo principal...');
    const sample = () => video.evaluate((el: HTMLVideoElement) => ({
      time: el.currentTime,
      frames: el.getVideoPlaybackQuality().totalVideoFrames - el.getVideoPlaybackQuality().droppedVideoFrames,
      source: el.currentSrc,
      error: el.error?.code ?? null
    }));
    const before = await sample();
    await page.waitForFunction(({ selector, start, expectedSource }) => {
      const el = document.querySelector<HTMLVideoElement>(selector);
      return el?.currentSrc === expectedSource && !el.paused && !el.error && el.currentTime >= start + 5;
    }, { selector, start: before.time, expectedSource }, { timeout: 15_000 });
    const after = await sample();
    assert.ok(mediaResponses.some(status => status === 200 || status === 206), 'Expected local media response');
    assert.equal(after.source, expectedSource);
    assert.equal(after.error, null);
    assert.deepEqual(errors, [], 'Unexpected JavaScript errors during playback');
    assert.ok(after.time - before.time >= 5);
    assert.ok(after.frames > before.frames, 'Presented video frames must advance');
    console.log(JSON.stringify({controlledMedia:true,secondsObserved:after.time-before.time,decodedFrames:after.frames-before.frames,realTitleValidated:false}));
  } finally {
    await browser.close();
    await server.close();
  }
}

runRealPlayerE2E().catch(err => {
  console.error('Real player test failed:', err.message);
  process.exitCode = 1;
});
