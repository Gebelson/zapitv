# ZapiTV Smart Stream Engine — Arquitetura Técnica Completa

**Versão:** 1.0 (Entrega Integral)  
**Data:** 2026-12-02  
**Escopo:** Descoberta, validação progressiva, compatibilidade por dispositivo, ranqueamento por evidência, entrega segura, reprodução resiliente, recuperação categorizada, aprendizado estatístico e observabilidade real de fontes de vídeo.

---

## 1. Arquitetura Anterior vs. ZapiTV Smart Stream Engine

| Dimensão | Arquitetura Anterior (Legada) | ZapiTV Smart Stream Engine |
|---|---|---|
| **Saúde de Provedores** | Manifesto 200 ou payload genérico marcava provedor `online` e `PLAYABLE_SOURCE_CONFIRMED` mesmo quando `/stream` falhava ou retornava 0 fontes; corrompia `METADATA_ONLY`. | Separação explícita em **6 níveis**: configurado, habilitado, manifesto válido, endpoint `/stream` operacional, candidatos tecnicamente compatíveis e reprodução real confirmada no player. |
| **Circuit Breakers & 429** | `resolveStreamsFresh` limpava TODOS os circuit breakers globalmente em retries da fase 2 (`isRetryAttempt`); ausência de respeito a `Retry-After` em HTTP `429`. | Circuit breaker de **3 estados** (`CLOSED → OPEN → HALF_OPEN`) com backoff exponencial, respeito estrito a `Retry-After` (segundos e HTTP-date) e preservação em retries automáticos. |
| **Validação Técnica** | `mediaSourceValidationService` aplicava TTL de 24h a rejeições, ignorava HTML em `.m3u8` e marcava timeouts/CORS como `ready_for_playback`. | **Validação progressiva em 3 camadas**: Camada 1 (zero-rede), Camada 2 (sonda limitada de cabeçalhos/Range/MIME/`#EXTM3U`/redirect SSRF-safe com máx. 2 probes simultâneos) e Camada 3 (confirmação real de frames no `<video>`). |
| **Compatibilidade de Dispositivo** | Heurística estática de User-Agent (classificava iOS como `android_mobile`); sem sondagem real de codecs de vídeo/contêiner. | Sondagem real via `HTMLMediaElement.canPlayType`, `MediaSource.isTypeSupported`, `navigator.mediaCapabilities.decodingInfo`, `navigator.connection` e matriz de modelos Fire TV (`AFT*`). |
| **Ranking de Fontes** | `Math.max(100, rawScore)` na Prioridade 6 ressuscitava fontes `SUSPICIOUS`, codecs incompatíveis e torrents; `preferDubbed` e `preferredQuality` ignorados. | **Filtros eliminatórios antes da pontuação** (identidade, episódio, segurança, compatibilidade), hierarquia verificada de idioma (nunca rotula "PT-BR" solto como dublado), adaptação por dispositivo e memória estatística `SourceQualityMemory`. |
| **Recuperação & Watchdog** | Watchdog desktop zerava `stallTimerRef` quando `readyState < 3 || isLoading` mesmo após início confirmado; `isTvPlayback` perdia `tvModeService.isTvMode()`. | Recuperação categorizada por causa (`FailureCategory`), limite estrito de 5 fallbacks sem loops infinitos, watchdog desktop calibrado para stalls pós-confirmação e medição real de TTFF. |
| **Telemetria & Diagnóstico** | Contadores de rejeição e provedores pouco alimentados; sem visão unificada de funil e circuit breakers. | Telemetria real sanitizada em tempo real via `smartStreamOrchestrator.getTelemetrySnapshot()`, `/api/catalog/diagnostic` e `CatalogDiagnosticModal` (exclusivo para administradores). |

---

## 2. Fluxo Completo End-to-End

```mermaid
flowchart TD
    A["1. Seleção de Obra / Temporada / Episódio"] --> B["2. Sessão Imutável + Cancelamento de Obsoletas (PlaybackRequestContext)"]
    B --> C["3. Resolução Canônica (TMDB / IMDb / AniList / Kitsu / Episódio Absoluto)"]
    C --> D["4. Detecção Real de Capacidades do Dispositivo (DeviceCapabilityDetector)"]
    D --> E["5. Lookup em Cache Multi-Camada (6 Namespaces + In-Flight Dedup)"]
    E -->|Hit fresco| K
    E -->|Miss ou Stale| F["6. Agendamento Concorrente de Provedores (ProviderScheduler + 3-State CB + 429)"]
    F --> G["7. Camada 1: Identidade, Temporada/Episódio, Quarentena, Segurança e Compatibilidade"]
    G -->|Inválido| R1["REJECTED / INCOMPATIBLE (Eliminado antes do ranking)"]
    G -->|Válido| H["8. Camada 2: Sonda Técnica Limitada (máx 2 simultâneos, Range, MIME, #EXTM3U, Redirect SSRF-safe)"]
    H -->|HTML-em-200 / 4xx / Unsafe| R2["REJECTED / UNAVAILABLE / INCOMPATIBLE"]
    H -->|Timeout / CORS| P1["TEMPORARILY_FAILED / Provisório (TTL curto, nunca definitivo)"]
    H -->|Aprovado| I["TECHNICALLY_READY"]
    I --> K["9. Ranking Dinâmico por Evidência (SmartSourceRanker + SourceQualityMemory + sourceMemory)"]
    P1 --> K
    K --> L["10. Entrega Progressiva ao ZapiPlayer (PLAYBACK_STARTING)"]
    L --> M["11. Camada 3: Confirmação Real (frames > 0, avanço de tempo, dimensões > 0)"]
    M -->|Confirmado| N["12. PLAYBACK_CONFIRMED -> Monitoramento Contínuo -> PLAYBACK_STABLE"]
    M -->|Falha / Stall / Buffering| O["13. Recuperação Categorizada (handlePlaybackFailure, máx 5 fallbacks)"]
    O -->|Próxima fonte compatível| L
    O -->|Esgotado| Q["14. Estado Final Honesto (sem loop infinito) + Limpeza Total"]
    N --> S["15. Atualização Estatística (SourceQualityMemory + Telemetria Admin Sanitizada)"]
```

---

## 3. Integração Modular e Arquitetura Acíclica

Todos os módulos novos vivem em `src/core/stream-engine/` com direção estrita de dependências (verificada via `npm run lint:architecture` — **0 dependências circulares, 0 violações novas**):

### Camada Folha (`src/core/stream-engine/`)
- `types.ts` — Tipos de domínio imutáveis (`SourceLifecycleState`, `FailureCategory`, `DeviceCapabilityProfile`, `ProviderHealthDimensions`, `PlaybackRequestContext`, `SmartSourceCandidate`, `SourceQualityMemoryRecord`, `EngineTelemetrySnapshot`).
- `sourceStateMachine.ts` — Máquina de estados finita controlada + classificador unificado `classifyFailureCategory`.
- `deviceCapabilityDetector.ts` — Sondagem real de codecs, contêineres, MSE/HLS/DASH, rede e perfil Fire TV / Mobile / iOS / Smart TV / Desktop.
- `smartStreamCache.ts` — Cache multi-camada com 6 namespaces independentes, SWR, deduplicação em voo e sanitização de chaves.
- `sourceQualityMemory.ts` — Memória estatística determinística persistida com TTL de 14 dias, decaimento exponencial (meia-vida de 7 dias), teto de 300 registros e zero persistência de tokens/URLs assinadas.
- `providerScheduler.ts` — Agendador concorrente com prazo global, early-start, retry com backoff+jitter, suporte a `429`/`Retry-After` e circuit breaker de 3 estados.
- `progressiveSourceValidator.ts` — Validação progressiva em 3 camadas com proteção SSRF de redirecionamentos e inspeção de `#EXTM3U`/`<MPD`/HTML-em-200.
- `smartSourceRanker.ts` — Filtros eliminatórios pré-ranking + classificação verificada de idioma + pontuação adaptativa por dispositivo e histórico real.

### Orquestração & Integração Existente
- `src/core/stream-engine/smartStreamOrchestrator.ts` — Coordenador central de sessões imutáveis, descoberta, validação, confirmação real, fallback categorizado e telemetria.
- `src/core/providers/providerRegistry.ts` — Saúde de provedores em 6 dimensões sem falsos positivos, circuit breaker sincronizado com `providerScheduler`, proteção contra reset em retries da fase 2 e respeito a `429`/`Retry-After`.
- `src/core/providers/mediaSourceValidationService.ts` — TTLs diferenciados (24h ready / 6h rejected / 3m transient), rejeição de HTML mesmo em `.m3u8` e não-promoção de timeout/CORS para `ready_for_playback`.
- `src/core/providers/sourceReadiness.ts` — Delega `getDevicePlaybackProfile()` ao `deviceCapabilityDetector` real (corrigindo iOS e capacidades).
- `src/core/selection/sourceSelectionService.ts` — Integra compatibilidade real do dispositivo, `SourceQualityMemory`, respeito a `preferDubbed`/`preferredQuality` e corrige o bug `Math.max(100)` na Prioridade 6.
- `src/core/providers/sourceVerificationService.ts` — Sincroniza telemetria de tentativas e sessões com `diagnosticService` e `smartStreamOrchestrator`, preservando entrega progressiva.
- `src/core/playback/PlaybackOptimizerService.ts` — Combina métricas locais de dispositivo com `SourceQualityMemory` preservando políticas de buffer do Fire TV.
- `components/ContentDetailModal.tsx` — Emite `engineRequestId` por solicitação de reprodução e descarta sessões obsoletas ao trocar título/episódio ou fechar.
- `src/components/player/ZapiPlayer.tsx` — Reporta `PLAYBACK_STARTING`, mede TTFF real, reporta `PLAYBACK_CONFIRMED` e `PLAYBACK_STABLE`, integra `handlePlaybackFailure`, corrige watchdog desktop pós-confirmação e shadowing de `isTvPlayback`.
- `src/components/catalog/CatalogDiagnosticModal.tsx` — Painel exclusivo para administradores exibindo telemetria real do Smart Stream Engine, circuit breakers ativos, falhas por categoria e matriz de saúde em 6 níveis.
- `server.ts`, `src/server/metadataProxy.ts`, `src/server/providers/authorizedAddonsRegistry.ts`, `src/server/database/sourceMemory.ts` — Segurança SSRF em `/api/proxy`, propagação de `Retry-After` em 429, remoção de falsos positivos em `/api/admin/providers/health` e `/api/admin/providers/test`, endurecimento de `/api/validate-stream`, telemetria sanitizada em `/api/catalog/diagnostic` e suporte completo aos 22 provedores em `sourceMemory`.

---

## 4. Máquina de Estados das Fontes (11 Estados Canônicos)

```mermaid
stateDiagram-v2
    [*] --> DISCOVERED
    DISCOVERED --> IDENTITY_VERIFIED : Identidade, episódio e segurança OK
    DISCOVERED --> REJECTED : Título/episódio errado ou quarentena
    DISCOVERED --> INCOMPATIBLE : Codec/contêiner/torrent sem suporte

    IDENTITY_VERIFIED --> TECHNICALLY_READY : Sonda Camada 2 OK ou provisória (CORS)
    IDENTITY_VERIFIED --> TEMPORARILY_FAILED : Timeout / 5xx / 429 na sonda
    IDENTITY_VERIFIED --> REJECTED : HTML em 200 / 401 / 403 / redirect inseguro
    IDENTITY_VERIFIED --> INCOMPATIBLE : HTTP 415 / formato inválido
    IDENTITY_VERIFIED --> UNAVAILABLE : HTTP 404 / 410 confirmado

    TECHNICALLY_READY --> PLAYBACK_STARTING : Player iniciou carregamento
    TEMPORARILY_FAILED --> TECHNICALLY_READY : Recuperação após nova sonda
    TEMPORARILY_FAILED --> PLAYBACK_STARTING : Tentativa provisória no player

    PLAYBACK_STARTING --> PLAYBACK_CONFIRMED : Frames > 0 + avanço > 0 + dimensões > 0
    PLAYBACK_STARTING --> TEMPORARILY_FAILED : Falha transitória / buffering
    PLAYBACK_STARTING --> INCOMPATIBLE : MEDIA_ERR_SRC_NOT_SUPPORTED / decode fatal
    PLAYBACK_STARTING --> REJECTED : Erro definitivo / conteúdo incorreto
    PLAYBACK_STARTING --> UNAVAILABLE : Origem 404/410

    PLAYBACK_CONFIRMED --> PLAYBACK_STABLE : Reprodução sustentada >= 15s sem falha
    PLAYBACK_CONFIRMED --> TEMPORARILY_FAILED : Stall / queda mid-playback
    PLAYBACK_STABLE --> TEMPORARILY_FAILED : Queda de rede / buffering persistente
```

**Invariante inviolável:** `SourceStateMachine.transition('PLAYBACK_CONFIRMED', ...)` recusa categoricamente qualquer transição sem evidência real (`decodedFrames > 0 && timeAdvancedSec > 0 && videoWidth > 0 && videoHeight > 0`). HTTP 200 ou sonda técnica jamais promovem um candidato além de `TECHNICALLY_READY`.

---

## 5. Ranking Baseado em Evidência

1. **Etapa Eliminatória (Pré-Pontuação):**
   - Estados `REJECTED`, `INCOMPATIBLE` ou `UNAVAILABLE` recebem `eliminated: true` e escore negativo eliminatório (`-1_000_000` / `-500_000`).
   - Uma fonte de episódio errado ou codec incompatível **nunca** pode vencer uma fonte compatível por resolução maior (ex.: 4K HEVC MKV) ou histórico positivo.
2. **Hierarquia Verificada de Idioma (`classifyVerifiedLanguage`):**
   - `dubbed_ptbr_confirmed` (exige evidência explícita de dublagem) > `dual_audio_ptbr_confirmed` > `original_with_ptbr_sub` > `original_confirmed` > `unknown_language`.
   - Menção isolada de `"PT-BR"` sem indicador explícito de dublagem é classificada conservadoramente como `original_with_ptbr_sub`, nunca como dublado confirmado.
   - Respeita `preferDubbed: false` (invertendo a preferência para áudio original com legenda PT-BR).
3. **Compatibilidade, Protocolo, Contêiner, Codec e Resolução por Dispositivo:**
   - Fire TV `eco` e redes lentas penalizam 4K MP4 de alto bitrate e priorizam HLS ABR H.264/AAC até 1080p/720p.
   - Desktop `high` aproveita 4K/1080p MP4/HLS H.264/HEVC conforme capacidade real sondada.
4. **Aprendizado Estatístico (`SourceQualityMemory`) + `sourceMemory`:**
   - Chave sanitizada `(providerId, deviceProfileKey, mediaFormat, protocol, compatProfile)`.
   - Suavização de Laplace na taxa de sucesso, EWMA para TTFF real, taxa de buffering, meia-vida de 7 dias e decaimento de penalidade de falhas em 24h para permitir recuperação automática de provedores corrigidos.

---

## 6. Concorrência, Cache, Segurança e Privacidade

- **Concorrência & Cancelamento:** Cada nova seleção cria um `PlaybackRequestContext` imutável com `requestId` monotônico e aborta imediatamente a sessão anterior. Eventos `USER_CANCELLED` nunca penalizam circuit breakers nem a memória estatística.
- **Cache Multi-Camada (`SmartStreamCache`):** 6 namespaces independentes (`metadata` 15m, `candidates` 10m, `validation` 10m, `providerPerf` 30m, `compatibility` 60m, `negative` 20s) isolados por `(canonicalSeriesId, season, episode, deviceProfileKey)`. Cache negativo só é gravado quando a ausência é **conclusiva** (jamais em timeout/erro técnico).
- **Segurança de Proxy & SSRF:** `/api/proxy` bloqueia alvos literais privados/loopback antes mesmo de autenticação, exige `mandatoryAuth` para alvos externos, aplica rate-limit, resolve DNS público real (`resolvePublicTarget`) e valida redirecionamentos. `/api/validate-stream` rejeita HTML em HTTP 200 inclusive em `.m3u8` e valida `#EXTM3U`.
- **Privacidade & Sanitização:** Chaves de cache, registros de `SourceQualityMemory` e telemetria administrativa sanitizam e removem query strings sensíveis, URLs assinadas, tokens (`token=`, `sig=`, `Bearer`), cookies e PII antes de armazenar ou retornar dados.
