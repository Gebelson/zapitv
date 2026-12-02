import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { preview } from 'vite';
import { chromium, type Browser, type Page } from 'playwright';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const UA_FIRE_TV_SILK = 'Mozilla/5.0 (Linux; Android 9; AFTMM Build/NS6273) AppleWebKit/537.36 (KHTML, like Gecko) Silk/95.3.3 like Chrome/95.0.4638.74 Safari/537.36';
const UA_SMART_TV_1080P = 'Mozilla/5.0 (SMART-TV; Linux; Tizen 6.5) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/5.0 Chrome/85.0.4183.93 TV Safari/537.36';

const mockUser = {
  id: 'tv-user-behave-test',
  name: 'Usuário Teste TV',
  email: 'tv-test@zapitv.test',
  role: 'user',
  status: 'Ativo',
  plan: 'Premium'
};

const mockProfile = {
  id: 'tv-profile-behave-test',
  userId: 'tv-user-behave-test',
  name: 'Principal',
  avatar: 'avatar_1',
  isChild: false,
  isDefault: true
};

async function expectFocus(page: Page, key: string) {
  await page.locator(`[data-focus-key="${key}"][data-tv-focused="true"]`).waitFor({ timeout: 10000 });
}

async function pressAndFocus(page: Page, command: string, key: string) {
  await page.keyboard.press(command);
  await expectFocus(page, key);
}

async function run() {
  console.log('=== TEST SUITE: ZapiTV | TV Behavioral Spatial Navigation (Playwright) ===\n');

  const pageErrors: string[] = [];

  const repoRoot = path.resolve(__dirname, '..');
  // Inicia servidor Vite com API simulada exclusivamente no servidor de testes
  const server = await preview({
    root: repoRoot,
    configFile: path.resolve(repoRoot, 'vite.config.ts'),
    appType: 'spa',
    preview: { port: 0, host: '127.0.0.1' },
    logLevel: 'error',
    plugins: [
      {
        name: 'test-mock-api-middleware',
        configurePreviewServer(viteDev) {
          viteDev.middlewares.use((req, res, next) => {
            const rawUrl = req.originalUrl || req.url || '';
            const pathname = new URL(rawUrl, 'http://127.0.0.1').pathname;
            if (!pathname.startsWith('/api/')) {
              return next();
            }

            res.setHeader('Content-Type', 'application/json');

            // 1. Rota de política global
            if (pathname.startsWith('/api/auth/policy')) {
              res.statusCode = 200;
              return res.end(JSON.stringify({ mandatoryAuth: true, policyVersion: 1 }));
            }

            // 2. Rota de checagem de sessão
            if (pathname.startsWith('/api/auth/me')) {
              const cookieHeader = req.headers.cookie || '';
              const hasCookie = cookieHeader.includes('zapitv_session=mock-tv-token');
              if (hasCookie) {
                res.statusCode = 200;
                return res.end(JSON.stringify({
                  authenticated: true,
                  user: mockUser,
                  activeProfile: mockProfile,
                  mandatoryAuth: true,
                  policyVersion: 1
                }));
              } else {
                res.statusCode = 401;
                return res.end(JSON.stringify({
                  authenticated: false,
                  user: null,
                  activeProfile: null,
                  mandatoryAuth: true,
                  policyVersion: 1
                }));
              }
            }

            // 3. Rota de login
            if (pathname.startsWith('/api/auth/login')) {

              res.setHeader('Set-Cookie', 'zapitv_session=mock-tv-token; Path=/; HttpOnly; SameSite=Lax');
              res.statusCode = 200;
              return res.end(JSON.stringify({
                authenticated: true,
                user: mockUser,
                activeProfile: mockProfile
              }));
            }

            // 4. Rota de listagem de perfis
            if (pathname.startsWith('/api/profiles')) {
              res.statusCode = 200;
              return res.end(JSON.stringify({
                profiles: [mockProfile],
                activeProfileId: mockProfile.id
              }));
            }

            // 5. Rota de device-auth para tela de ativação da TV
            if (pathname.startsWith('/api/device-auth/challenge')) {
              res.statusCode = 200;
              return res.end(JSON.stringify({
                deviceCode: 'mock-device-code-1234',
                userCode: 'ABCD-1234',
                verificationUri: 'http://127.0.0.1/tv/ativar',
                expiresIn: 300,
                interval: 5
              }));
            }
            if (pathname.startsWith('/api/device-auth/poll')) {
              res.statusCode = 200;
              return res.end(JSON.stringify({
                status: 'pending',
                user: null
              }));
            }

            // 6. Configuração de provedores e memória de fontes
            if (pathname.startsWith('/api/providers/config')) {
              res.statusCode = 200;
              return res.end(JSON.stringify({ providers: [] }));
            }
            if (pathname.startsWith('/api/db/source-memory')) {
              res.statusCode = 200;
              return res.end(JSON.stringify({ sources: [] }));
            }

            // Fallback defensivo para outras rotas /api/db/
            if (pathname.startsWith('/api/db/')) {
              res.statusCode = 200;
              return res.end(JSON.stringify({ value: null }));
            }

            res.statusCode = 200;
            res.end(JSON.stringify({}));
          });
        }
      }
    ]
  });


  const address = server.httpServer!.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  console.log(`✓ Servidor Vite de testes com API integrada ativo em: ${baseUrl}\n`);

  // Lança o Chromium estritamente sem flags que mascaram segurança
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({
      headless: true
    });
    // =========================================================================
    // PARTE 1: VIEWPORT 960x540 (Fire TV Stick / Silk Browser)
    // =========================================================================
    console.log('--- [1] Testando Viewport 960x540 DPR 2.0 (Silk Browser / Fire TV Stick) ---');
    const fireContext = await browser.newContext({
      viewport: { width: 960, height: 540 },
      deviceScaleFactor: 2.0,
      userAgent: UA_FIRE_TV_SILK,
      isMobile: false,
      hasTouch: false
    });

    await fireContext.route('**/*', route => new URL(route.request().url()).origin === baseUrl ? route.continue() : route.abort());
    const firePage = await fireContext.newPage();
    firePage.on('pageerror', error => pageErrors.push(error.message));

    // 1.1 Login e carregamento assíncrono do perfil
    console.log('1.1 Testando login e carregamento assíncrono de perfil na tela de ativação da TV...');
    await firePage.goto(`${baseUrl}/tv`, { waitUntil: 'domcontentloaded' });
    
    // Aguarda a resolução assíncrona da checagem de sessão e montagem da tela de ativação
    await firePage.waitForSelector('[role="dialog"][aria-label*="Ativação"], [data-focus-key="TV_ACTIVATION_SCREEN_ROOT"]', { timeout: 15000 });
    const isActivationScreenMounted = await firePage.locator('[role="dialog"][aria-label*="Ativação"], [data-focus-key="TV_ACTIVATION_SCREEN_ROOT"]').count() > 0;
    assert.ok(isActivationScreenMounted, 'Tela de ativação deve ser exibida para usuário sem sessão');

    // Executa autenticação simulada chamando login
    await firePage.evaluate(async () => {
      await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'tv-test@zapitv.test', password: 'senha' })
      });
    });

    // Recarrega /tv com sessão ativa estabelecida
    await firePage.goto(`${baseUrl}/tv`, { waitUntil: 'domcontentloaded' });
    await expectFocus(firePage, 'tv-hero-play');

    // 1.3 Ausência de foco preso em elementos invisíveis
    const isHeroPlayVisible = await firePage.evaluate(() => {
      const el = document.querySelector<HTMLElement>('[data-focus-key="tv-hero-play"]');
      if (!el) return false;
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
    });
    assert.ok(isHeroPlayVisible, 'tv-hero-play deve estar plenamente visível e navegável');

    await pressAndFocus(firePage, 'ArrowRight', 'tv-hero-details');
    await pressAndFocus(firePage, 'ArrowLeft', 'tv-hero-play');
    await pressAndFocus(firePage, 'ArrowUp', 'tv-nav-home');
    await pressAndFocus(firePage, 'ArrowDown', 'tv-hero-play');
    await firePage.keyboard.press('ArrowDown');
    await firePage.locator('[data-focus-key^="row-"][data-tv-focused="true"]').first().waitFor();

    // =========================================================================
    // PARTE 2: VIEWPORT 1920x1080 (Smart TV Full HD), Detalhes e Botão Voltar
    // =========================================================================
    console.log('\n--- [2] Testando Viewport 1920x1080 (Smart TV Full HD) ---');
    const tv1080Context = await browser.newContext({
      viewport: { width: 1920, height: 1080 },
      userAgent: UA_SMART_TV_1080P,
      isMobile: false,
      hasTouch: false
    });

    // Injeta o cookie de sessão para acesso direto
    await tv1080Context.addCookies([{
      name: 'zapitv_session',
      value: 'mock-tv-token',
      domain: '127.0.0.1',
      path: '/'
    }]);

    await tv1080Context.route('**/*', route => new URL(route.request().url()).origin === baseUrl ? route.continue() : route.abort());
    const tv1080Page = await tv1080Context.newPage();
    tv1080Page.on('pageerror', error => pageErrors.push(error.message));
    await tv1080Page.goto(`${baseUrl}/tv`, { waitUntil: 'domcontentloaded' });
    await expectFocus(tv1080Page, 'tv-hero-play');
    await pressAndFocus(tv1080Page, 'ArrowRight', 'tv-hero-details');
    await tv1080Page.keyboard.press('Enter');
    await tv1080Page.locator('[data-focus-key="tv-details-play"][data-tv-focused="true"], [data-focus-key="tv-details-list"][data-tv-focused="true"]').first().waitFor();
    await pressAndFocus(tv1080Page, 'Escape', 'tv-hero-details');
    await tv1080Page.locator('[data-focus-key="tv-details-play"]').waitFor({ state: 'detached' });

    await pressAndFocus(tv1080Page, 'ArrowUp', 'tv-nav-home');
    await pressAndFocus(tv1080Page, 'ArrowRight', 'tv-nav-movies');
    await tv1080Page.keyboard.press('Enter');
    await tv1080Page.locator('[data-focus-key="tv-nav-movies"][data-tv-active="true"]').waitFor();
    await pressAndFocus(tv1080Page, 'ArrowDown', 'tv-hero-play');
    assert.deepEqual(pageErrors, [], 'A aplicação não deve gerar exceções no navegador.');
    console.log('✓ Navegação por D-Pad aprovada no bundle compilado para as duas viewports.');
  } finally {
    await browser?.close();
    await server.close();
  }
}

run().catch(err => {
  console.error('❌ ERRO NO TESTE COMPORTAMENTAL DE TV:', err);
  process.exit(1);
});
