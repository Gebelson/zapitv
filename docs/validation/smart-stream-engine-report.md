# ZapiTV Smart Stream Engine — Relatório Técnico de Validação

**Data:** 2026-12-02 (`America/Sao_Paulo`)  
**Branch:** `feat/smart-stream-engine-20261202` (criada diretamente de `main` `ddbaf2248f17cd42adee8395bda86ba35b277531`)  
**Produção (`https://zapitv-stream.vercel.app/`):** Inalterada (nenhum merge, promoção ou deploy em produção executado).

---

## 1. Separação Explícita de Ambientes Validados

| Ambiente | Status | Escopo Efetivamente Executado | Limitações Explícitas |
|---|---|---|---|
| **Local (Node + Chromium Real + Rede Externa)** | **VALIDADO** | `tsc --noEmit`, ESLint, `lint:architecture` (0 dependências circulares, 0 violações novas), **155+ suítes `test:stability`** (incluindo `test:apothecary-diaries` e `test:smart-stream-engine` com 39 cenários), `build:api`, `vite build`, auditoria ao vivo de **todos os 22 provedores cadastrados**, reprodução real em Chromium (HLS + WebM + fallback automático sob HTTP 502 + seek/pause/resume + unmount) e emulação Fire TV em `960×540` e `1920×1080`. | Chromium headless decodifica vídeo real e bytes de áudio (`webkitAudioDecodedByteCount > 0`), mas não permite audição acústica física por alto-falante. |
| **Preview (Vercel Preview)** | **PENDENTE DE DEPLOY DO DRAFT PR** | Branch enviada e Draft PR aberto para geração automática de Preview isolado pela Vercel. | Ainda não testado na URL de Preview antes da abertura do PR. |
| **Hardware Físico Real (Fire TV Stick / TV / Mobile físico)** | **NÃO VALIDADO NESTE CICLO** | Nenhuma execução em hardware físico Amazon Fire TV, Smart TV Tizen/webOS ou celular físico foi realizada neste ambiente. | Os testes Fire TV (`960×540` e `1920×1080`) usaram Chromium com User-Agent `AFTMM` Silk emulado — métricas de CPU/RAM/GPU reais de hardware físico exigem validação dedicada pós-Preview. |

---

## 2. Resultados dos Testes Automatizados

| Verificação | Comando | Resultado | Detalhes |
|---|---|---|---|
| TypeScript Strict Check | `npm run typecheck` | **PASSOU** | 0 erros em todo o repositório |
| ESLint & Arquitetura | `npm run lint` / `npm run lint:architecture` | **PASSOU** | `0` findings ESLint, `0` novas violações, `0` dependências circulares em `309` módulos |
| Regressão Obrigatória: Diários de uma Apotecária | `npm run test:apothecary-diaries` | **PASSOU** | Todas as 9 baterias (incluindo TMDB 220542 ao vivo: T1=24, T2=24, T3=9 publicados) intactas |
| Suíte Smart Stream Engine (39 cenários §18) | `npm run test:smart-stream-engine` | **PASSOU** | 30/30 blocos determinísticos cobrindo todos os 39 cenários obrigatórios |
| Suíte Completa de Estabilidade | `npm run test:stability` | **PASSOU** | Todas as 155+ suítes do repositório aprovadas (0 regressões) |
| Build API + Frontend Produção | `npm run build` (`build:api` + `vite build`) | **PASSOU** | `api/index.mjs` (3,5 MB) e `dist/` (`smartStreamOrchestrator` code-split em 13,24 kB gzip) gerados sem erros |
| Revisão Independente de Código | Auditoria independente de `git diff main` | **`APPROVE`** | 1 P0, 7 P1 e 1 P2 identificados e corrigidos integralmente; 0 defeitos P0/P1 remanescentes |

### Cobertura dos 39 Cenários Obrigatórios (`tests/smart_stream_engine.test.ts`)
1. Provedor offline (`MANIFEST_UNREACHABLE`, nunca `online`)
2. Manifesto inválido (HTML em HTTP 200 rejeitado)
3. Manifesto válido sem streams (`NO_RESULT_FOR_TEST`, nunca `PLAYABLE_SOURCE_CONFIRMED`)
4. HTTP 200 retornando HTML — **inclusive em URL `.m3u8`** (`MIME_INVALID` / `REJECTED`)
5. HTTP 401 (`HTTP_AUTH` / `REJECTED`)
6. HTTP 403 (`HTTP_AUTH` / `REJECTED`)
7. HTTP 404 (`HTTP_NOT_FOUND` / `UNAVAILABLE`)
8. HTTP 415 (`HTTP_UNSUPPORTED_MEDIA` / `INCOMPATIBLE`)
9. HTTP 429 + respeito a `Retry-After` (segundos e HTTP-date) com pausa no `providerScheduler`
10. HTTP 502 (`HTTP_SERVER_ERROR` → `TEMPORARILY_FAILED` e `STREAM_ENDPOINT_UNREACHABLE` no health check)
11. Timeout (classificado `TEMPORARILY_FAILED` / `pending`, nunca indisponibilidade definitiva nem `ready_for_playback`)
12. Falha de DNS (`DNS_FAILURE`)
13. Erro de CORS (`CORS_BLOCKED` → sonda provisória sem bloqueio definitivo)
14. MIME inválido (`application/json`, `image/png`, HLS sem `#EXTM3U`; HLS válido promove apenas até `TECHNICALLY_READY`, nunca `PLAYBACK_CONFIRMED`)
15. Redirecionamento inseguro (`127.0.0.1`, `10.0.0.5`, `169.254.169.254`, `hugedomains`, `javascript:` → `UNSAFE_REDIRECT`)
16. Codec/contêiner incompatível (4K HEVC MKV DTS eliminado antes da pontuação — jamais vence 720p H.264 AAC mesmo com histórico positivo; corrigido bug `Math.max(100)` na P6)
17. Torrent sem motor local (`INCOMPATIBLE` / `TORRENT_NO_ENGINE`)
18. Provedor somente de metadados (`METADATA_ONLY` preservado sem erro e excluído de consultas `/stream`; nenhuma fabricação de domínio `.test`)
19. Título errado (`IDENTITY_MISMATCH` / `REJECTED`)
20. Temporada errada (`S01E01` rejeitado para `S02E01`)
21. Episódio errado (`S02E05` rejeitado para `S02E01`)
22. Idioma de áudio errado (Latino/Espanhol nunca promovido a PT-BR)
23. Fonte dublada PT-BR válida (`dubbed_ptbr_confirmed` vence quando `preferDubbed: true`)
24. Fonte legendada PT-BR válida + `"PT-BR"` solto **NÃO** promovido a dublado confirmado; vence dublado quando `preferDubbed: false`
25. Falha de buffering (`BUFFERING_EXCESSIVE` → `switch_source`)
26. Stall após início (TV `decideTvStallAction` + watchdog desktop corrigido para não zerar `stallTimerRef` pós-confirmação)
27. Falha mid-playback após confirmação (retry único controlado para 5xx transitório, troca imediata para erro de codec)
28. Troca automática para segunda fonte (preservação de contexto e contabilização de `fallbackRecoveries`)
29. Esgotamento de todas as fontes (limite estrito de 5 tentativas, zero loop infinito, sem retorno a rejeitadas)
30. Requisições fora de ordem (`isRequestActive(oldId) === false`, respostas atrasadas descartadas)
31. Troca rápida A → B → C (sessões A e B canceladas via `AbortController`)
32. Cancelamento pelo usuário (`USER_CANCELLED` nunca penaliza circuit breaker nem `SourceQualityMemory`)
33. Retorno do player (`disposeSession` encerra sessão ativa)
34. Limpeza de recursos (`activeRequestId === null`, in-flight dedup limpo)
35. Circuit breaker em 3 estados (`CLOSED → OPEN → HALF_OPEN → re-OPEN (backoff exponencial) → CLOSED`)
36. Cache multi-camada (6 namespaces, TTL, isolamento `(canonicalSeriesId, season, episode, deviceProfileKey)`, invalidação direcionada por obra, negativo apenas quando conclusivo)
37. Recuperação após falha temporária (decaimento 24h na `SourceQualityMemory` + retry fase 2 em `providerRegistry` nunca zera circuit breakers)
38. Ranking específico por dispositivo (Fire TV `eco` prioriza 1080p HLS H.264 sobre 4K MP4; Desktop `high` aproveita 4K MP4; memória isolada por `deviceProfileKey`)
39. Telemetria e sanitização (zero tokens/URLs assinadas/cookies/PII em cache, memória ou snapshot administrativo)

---

## 3. Validação End-to-End Real de Reprodução (Chromium Real + Mídia Aberta Licenciada)

Executada contra o servidor real da ZapiTV servindo o bundle de produção (`dist/` + `server.ts`) com usuário autenticado local e mídia aberta licenciada (sem mocks de `<video>`):

| Teste E2E Real | Mídia / Protocolo | TTFF Real | Resolução Decodificada | Avanço `currentTime` | Frames Reais (`totalVideoFrames`) | Dropped Frames | Seek / Pause / Resume | Limpeza Player Unmount | Erros Críticos |
|---|---|---:|---|---:|---:|---:|---|---|---:|
| **A. HLS Adaptativo** | *Tears of Steel (4K UHD)* (`open-tears-of-steel`, Unified Streaming `.m3u8`) | `3.831 ms` | `224×100` (ABR inicial) | `+2,08 s` | `61` (`+49` na janela) | `0` | Seek OK / Pause OK / Resume OK | 0 `<video>` de player após saída (1 `<video>` de `<ZapiAnimatedLogo>` na barra desktop) | `0` |
| **B1. Vídeo Direto WebM** | *Steamboat Willie (1928)* (`open-steamboat-willie-1928`, Wikimedia `.webm`) | `3.716 ms` | `1296×1080` | `+2,05 s` | `61` | `0` | Contínuo confirmado | Limpo | `0` |
| **B2. Falha Simulada HTTP 502 → Fallback Automático** | *Tears of Steel* (`tmdb-133701`): Primária MP4 interceptada com **HTTP 502** (2 hits) → Fallback automático para Secundária HLS | `6.244 ms` (inclui falha + troca) | `1680×750` (`avc1 cfhd`) | `+2,04 s` | `107` | `0` | Recuperação automática confirmada (24 segmentos HLS 200 OK) | 0 `<video>` de player após saída | `0` |

> **Transparência sobre Áudio:** Durante o Teste A em Chromium headless, o elemento `<video>` reportou `webkitAudioDecodedByteCount = 23.244` bytes decodificados, confirmando processamento do fluxo de áudio no demuxer/decodificador. Entretanto, como o ambiente é headless sem hardware acústico de saída, **não se declara validação auditiva física por alto-falante**.

---

## 4. Auditoria Completa dos 22 Provedores Cadastrados

Todos os **22 provedores** presentes em `DEFAULT_PROVIDERS` (`src/core/providers/providerRegistry.ts`) e `FACTORY_AUTHORIZED_ADDONS` (`src/server/providers/authorizedAddonsRegistry.ts`) foram auditados ao vivo em `2026-12-02T09:09:03Z` **sem ativar nenhum provedor desabilitado** e **sem fabricar confirmação de reprodução** (`playbackConfirmedByAudit = false` até evidência real no player):

| # | ID do Provedor | Nome | Hab. Padrão | Requer Config | Manifesto | `/stream` | Candidatos (Direto / Torrent) | Tipo Observado | Latência | Classificação Real | Observação Honesta |
|---:|---|---|---:|---:|---|---|---:|---|---:|---|---|
| 1 | `zapitv-show-subtitle-pt-br` | Show Subtitle PT-BR (Stremio Oficial) | Sim | Não | 200 Válido | 200 OK | `1` (`1` / `0`) | `hls` | `1638 ms` | `DIRECT_HTTP_AVAILABLE` | Interno autenticado; entregou stream HLS direto. |
| 2 | `zapitv-mico-leao-dublado` | Mico-Leão Dublado (Stremio Addon) | Sim | Não | 200 Válido | 200 OK | `27` (`0` / `27`) | `torrent_infohash` | `17 ms` | `TORRENT_ONLY` | Interno; entregou 27 torrents (requer Stremio Engine local). |
| 3 | `froststream-http` | FrostStream (HTTP Streams PT-BR) | Sim | Não | 200 Válido | 200 OK | `1` (`0` / `0`) | `empty` | `90 ms` | `NO_RESULT_FOR_TEST` | Manifesto e `/stream` OK; payload de teste sem URL direta reproduzível. |
| 4 | `fenixflix-animes` | FenixFlix (Animes Dublados PT-BR & Zeus) | Sim | Não | 200 Válido | 200 OK | `1` (`1` / `0`) | `http_direct` | `68 ms` | `DIRECT_HTTP_AVAILABLE` | Externo operacional; retornou stream HTTP direto para anime teste. |
| 5 | `torrentio-brazuca` | Torrentio Brazuca (Stremio Addon) | Sim | Não | 200 Válido | 200 OK | `385` (`0` / `385`) | `torrent_infohash` | `25 ms` | `TORRENT_ONLY` | Externo; entrega apenas torrents P2P (incompatível sem motor local). |
| 6 | `torrentio-global` | Torrentio Oficial (Multi-Idioma) | Sim | Não | 200 Válido | 200 OK | `500` (`0` / `500`) | `torrent_infohash` | `29 ms` | `TORRENT_ONLY` | Externo; entrega apenas torrents P2P (incompatível sem motor local). |
| 7 | `zapitv-cinema-aberto` | Cinema Aberto & Acervo Nacional PT-BR | Sim | Não | 200 Válido | 200 OK | `1` (`1` / `0`) | `hls` | `5 ms` | `DIRECT_HTTP_AVAILABLE` | Interno; stream aberto verificado (validado E2E em Chromium). |
| 8 | `zapitv-archive-org` | Internet Archive Cinema Aberto | Sim | Não | 200 Válido | 200 OK | `1` (`1` / `0`) | `hls` | `2 ms` | `DIRECT_HTTP_AVAILABLE` | Interno; catálogo de domínio público operacional. |
| 9 | `zapitv-wikimedia-commons` | Wikimedia Commons Vídeos & Documentários | Sim | Não | 200 Válido | 200 OK | `1` (`1` / `0`) | `hls` | `3 ms` | `DIRECT_HTTP_AVAILABLE` | Interno; acervo CC-BY operacional (WebM validado E2E). |
| 10 | `zapitv-open-culture` | Open Culture Cinema Clássico | Sim | Não | 200 Válido | 200 OK | `1` (`1` / `0`) | `hls` | `2 ms` | `DIRECT_HTTP_AVAILABLE` | Interno; acervo clássico operacional. |
| 11 | `magnetflix-animes` | Magnetflix (Animes e Séries PT-BR Backup) | Sim | Não | Erro DNS | N/A | `0` (`0` / `0`) | `none` | `27 ms` | `MANIFEST_UNREACHABLE` | Host externo `ENOTFOUND`; isolado automaticamente pelo circuit breaker. |
| 12 | `zapitv-blender-open` | Blender Open Movies & Séries Abertas | Sim | Não | 200 Válido | 200 OK | `0` (`0` / `0`) | `empty` | `8 ms` | `NO_RESULT_FOR_TEST` | Interno; manifesto e `/stream` OK (0 resultados para IDs de teste). |
| 13 | `zapitv-public-domain` | Domínio Público Mundial (Stremio Oficial) | Sim | Não | 200 Válido | 200 OK | `1` (`1` / `0`) | `hls` | `4 ms` | `DIRECT_HTTP_AVAILABLE` | Interno; stream direto operacional. |
| 14 | `stremio-public-domain-web` | Public Domain Movies (Community Addon) | **Não** | Não | Erro DNS | N/A | `0` (`0` / `0`) | `none` | `49 ms` | `MANIFEST_UNREACHABLE` | Desabilitado por padrão; domínio externo `ENOTFOUND`. |
| 15 | `stremio-cinemeta` | Cinemeta (Stremio Oficial) | **Não** | Não | 200 Válido | N/A | `0` (`0` / `0`) | `none` | `34 ms` | `METADATA_ONLY` | Somente metadados; preservado intacto e excluído de consultas `/stream`. |
| 16 | `stremio-opensubtitles` | OpenSubtitles v3 (Stremio Oficial) | **Não** | Não | 200 Válido | N/A | `0` (`0` / `0`) | `none` | `13 ms` | `METADATA_ONLY` | Somente legendas; preservado intacto e excluído de consultas `/stream`. |
| 17 | `cinetorrent-pt` | CineTorrent (Multi-Idioma & PT-BR) | **Não** | Não | 200 Válido | 200 OK | `0` (`0` / `0`) | `empty` | `748 ms` | `NO_RESULT_FOR_TEST` | Desabilitado por padrão; respondeu vazio para o item de teste. |
| 18 | `thepiratebay-plus` | ThePirateBay+ | **Não** | Não | Erro DNS | N/A | `0` (`0` / `0`) | `none` | `26 ms` | `MANIFEST_UNREACHABLE` | Desabilitado por padrão; domínio externo `ENOTFOUND`. |
| 19 | `brazuca-torrents` | Brazuca Torrents (PT-BR) | **Não** | Não | 200 Válido | **HTTP 500** | `0` (`0` / `0`) | `none` | `1319 ms` | `STREAM_ENDPOINT_ERROR` | Desabilitado por padrão; **antes gerava falso positivo `online`** pelo manifesto 200, agora classificado corretamente como erro em `/stream`. |
| 20 | `orion-addon` | Orion (Orionoid Indexer & Debrid) | **Não** | **Sim** | 200 Válido | N/A | `0` (`0` / `0`) | `none` | `33 ms` | `REQUIRES_CONFIG` | Desabilitado por padrão; exige chave de API do usuário (`panel.orionoid.com`). |
| 21 | `my-cine` | MY CINE (Debrid Streams) | **Não** | Não | Erro DNS | N/A | `0` (`0` / `0`) | `none` | `5378 ms` | `MANIFEST_UNREACHABLE` | Desabilitado por padrão; domínio externo `ENOTFOUND`. |
| 22 | `aiostreams` | AIOStreams (Agregador Multi-Provedor) | **Não** | **Sim** | 200 Válido | N/A | `0` (`0` / `0`) | `none` | `218 ms` | `REQUIRES_CONFIG` | Desabilitado por padrão; exige URL personalizada de manifesto. |

**Totais dos 22 provedores:** `7` `DIRECT_HTTP_AVAILABLE`, `3` `TORRENT_ONLY`, `3` `NO_RESULT_FOR_TEST`, `2` `METADATA_ONLY`, `2` `REQUIRES_CONFIG`, `1` `STREAM_ENDPOINT_ERROR`, `4` `MANIFEST_UNREACHABLE` (`13` habilitados e `9` desabilitados por padrão — zero alterações indevidas de habilitação).

---

## 5. Desempenho e Navegação Fire TV (Emulação Chromium Silk `AFTMM`)

| Métrica Medida | Fire TV `960×540` (Emulado) | Fire TV `1920×1080` (Emulado) | Observação |
|---|---:|---:|---|
| Tempo de boot `/tv` | `2.779 ms` | `2.791 ms` | Com autenticação e catálogo carregado |
| Heap JS usado (`usedJSHeapSize`) | `26,40 MB` (total `39,43 MB`) | `27,79 MB` (total `40,20 MB`) | Bem abaixo dos limites críticos de memória |
| Responsividade UI (`rAF` p50 / p95) | `7,0 ms` / `7,5 ms` | `7,0 ms` / `7,2 ms` | Acima de 60 fps estáveis durante navegação |
| Overflow horizontal | `false` | `false` | Layout intacto em ambos viewports |
| `<video>` residuais após sair | `0` | `0` | Desmontagem limpa confirmada |
| Erros críticos JS (`pageerror`) | `0` | `0` | Zero exceções |

---

## 6. Comparação Antes vs. Depois & Defeitos Críticos Corrigidos

1. **Eliminação de falsos positivos de provedores** (`/api/admin/providers/health`, `/api/admin/providers/test`, `providerRegistry.checkProviderHealth`, `authorizedAddonsRegistry`): `/stream` com HTTP 500 (caso real de `brazuca-torrents`) ou HTTP 200 sem streams não é mais marcado como `online` nem `PLAYABLE_SOURCE_CONFIRMED`; `METADATA_ONLY` nunca mais é sobrescrito; domínios `.test` sintéticos não são mais fabricados.
2. **Preservação de circuit breakers em retries da fase 2** (`providerRegistry.ts`): `isRetryAttempt` não zera mais globalmente todos os circuit breakers; HTTP `429` agora propaga e respeita `Retry-After` (segundos e HTTP-date) tanto no proxy (`metadataProxy.ts`) quanto no cliente (`providerScheduler.ts`).
3. **Correção do cache e HTML-em-200 na validação de fontes** (`mediaSourceValidationService.ts` + `server.ts:/api/validate-stream`): TTL de rejeições corrigido de 24h para 6h (e 3m para transitórios), HTML em HTTP 200 rejeitado inclusive em `.m3u8`, e timeouts/CORS jamais promovidos a `ready_for_playback`.
4. **Correção de detecção iOS e compatibilidade real de codecs** (`deviceCapabilityDetector.ts` + `sourceReadiness.ts`): iOS não é mais classificado como `android_mobile`; codecs/contêineres são sondados via APIs reais do navegador.
5. **Correção da ressurreição na Prioridade 6** (`sourceSelectionService.ts` + `smartSourceRanker.ts`): `Math.max(100, rawScore)` não ressuscita mais fontes `SUSPICIOUS`, torrents sem motor ou formatos MKV/HEVC/AV1/DTS incompatíveis; `preferDubbed` e `preferredQuality` respeitados; `"PT-BR"` solto não gera falso positivo de dublagem.
6. **Correção do watchdog de stall no Desktop e detecção TV** (`ZapiPlayer.tsx`): stalls pós-confirmação (`waiting` + `readyState < 3`) agora são recuperados e alternados dentro do teto seguro; `isTvPlayback` respeita `tvModeService.isTvMode()`; TTFF real é medido e registrado em `SourceQualityMemory` e `PlaybackOptimizerService`.
7. **Endurecimento SSRF de `/api/proxy` e expansão do `sourceMemory`** (`server.ts`, `src/server/database/sourceMemory.ts`): verificação literal de IP privado/loopback precede autenticação e DNS público; os 22 provedores cadastrados são aceitos em `permittedProviders`.

---

## 7. Limitações Externas e Riscos Residuais

- **Dependência de provedores externos de terceiros:** Dos 13 provedores habilitados por padrão, 1 (`magnetflix-animes`) está atualmente com host offline (`ENOTFOUND`), 3 (`zapitv-mico-leao-dublado`, `torrentio-brazuca`, `torrentio-global`) entregam apenas torrents (incompatíveis sem Stremio Engine local) e 1 (`froststream-http`) não retornou URL direta para o ID de teste comercial. O Smart Stream Engine isola falhas automaticamente sem travar a reprodução, mas a disponibilidade de catálogo comercial depende dos provedores upstream.
- **Ausência de validação em hardware físico Fire TV / Smart TV neste ciclo:** Embora validado em Chromium emulado `960×540` e `1920×1080` com UA Fire TV Silk (`AFTMM`), decodificação por hardware H.264/HEVC, comportamento real do controle remoto infravermelho/Bluetooth e passthrough HDMI ARC/E-AC-3 precisam ser confirmados em dispositivo físico no ambiente Preview.
- **Validação auditiva física:** Confirmada decodificação de bytes de áudio no decodificador (`webkitAudioDecodedByteCount > 0`), mas saída acústica física não pode ser verificada em ambiente headless.

---

## 8. Veredito Objetivo

**VEREDITO LOCAL: `GO PARA DRAFT PR E VALIDAÇÃO EM PREVIEW`** (com pendência explícita de validação em Preview da Vercel e hardware físico Fire TV antes de qualquer promoção futura a Produção).
