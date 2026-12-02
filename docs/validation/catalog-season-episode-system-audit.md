# ZapiTV — Auditoria e Correção Sistêmica de Temporadas e Episódios

**Data da Auditoria:** 2026-12-02 (`America/Sao_Paulo`)  
**Repositório:** `https://github.com/Gebelson/zapitv`  
**Produção (somente referência, não alterada):** `https://zapitv-stream.vercel.app/`  
**Commit Base Analisado (`main`):** `ddbaf2248f17cd42adee8395bda86ba35b277531`  
**Branch Isolada:** `fix/systemic-season-episode-integrity-20261202`  
**Status de Publicação:** Somente Draft PR isolado (sem merge em `main`, sem deploy em Production, sem alteração nos PRs #3, #4 e #5).

---

## 1. Versão, Escopo e Preservação Obrigatória

### 1.1 Estado Base Auditado
- `main` sincronizado em `ddbaf2248f17cd42adee8395bda86ba35b277531` (`fix(anime): normalize flattened TMDB seasons and canonical episode coordinates for The Apothecary Diaries`).
- Commits recentes inspecionados:
  - `ddbaf22` — Normalização de *Diários de uma Apotecária* (TMDB `220542`, Episode Group `6782169d78cfcd77ed4e89be`).
  - `cd695d5` — Correção de inicialização do watcher de elegibilidade agendada.
  - `516d13e` — Bootstrap de foco espacial na Smart TV (#2).

### 1.2 Proteções Existentes Confirmadas e Preservadas (NÃO reimplementadas)
1. **Diários de uma Apotecária (`APOTHECARY_DIARIES_CANONICAL` e `tests/apothecary_diaries_seasons.test.ts`):** Mantidos integralmente intocados como guarda de regressão obrigatória.
2. **Isolamento de eras de Doctor Who (`121` 1963 / `57243` 2005 / `239770` 2024):** Preservado e reforçado contra falsos positivos por substring.
3. **Geometria e contratos da Smart TV (`TvDetailsModal.tsx`, `TvPlayerControls.tsx`):** Carrossel `translate3d`, `CARD_GAP = 20`, `TARGET_CARD_WIDTH = 270`, chaves de foco Norigin, hierarquia do botão Voltar e `tests/tv_season_duplication.test.ts` integralmente preservados.
4. **Isolamento por `key` em Desktop/Mobile (`App.tsx`):** `key={'content-detail-' + selectedContent.id}` já presente e preservado.

---

## 2. Fluxo Atual de Metadados, Interface, Player e Continuidade

```mermaid
flowchart LR
  P["Provedores Externos\n(TMDB / Cinemeta / AniList / MAL / Kitsu)"] --> N["Normalização & Identidade\nanimeSeasonNormalizer.ts\nanimeSeasonMappingService.ts\nseriesSeasonMappingService.ts\ncatalogDeduplication.ts"]
  N --> T["Cliente & Cache\ntmdbClient.ts\n(TTL adaptativo + dedup in-flight)"]
  T --> A["Disponibilidade & Ciclo de Vida\nepisodeAvailabilityService.ts\nepisodeLoadingGuard.ts"]
  A --> UI["Interfaces\nDesktop/Mobile: ContentDetailModal.tsx\nSmart TV/Fire TV: TvDetailsModal.tsx + TvApp.tsx"]
  UI --> PL["Resolução & Validação de Streams\nsourceVerificationService.ts\nproviderRegistry.ts\nstreamValidator.ts\nsourceConfidenceEngine.ts"]
  PL --> PUI["Player & Drawer\nZapiPlayer.tsx\nTvPlayerControls.tsx"]
  PUI --> ST["Continuidade & Progresso\nstorageService.ts\n(progresso isolado por temporada + limites dinâmicos)"]
  ST --> UI
```

### Ordem de Prioridade de Metadados Auditada
1. **Identidade canônica:** `animeSeasonMappingService.resolveAnimeTmdbIdentity` (e fallback dinâmico `discoverAnimeTmdbIdentity`) + `seriesSeasonMappingService` + `canonicalIdentityService`.
2. **Temporadas disponíveis:** TMDB `getDetails` (com interceptação de obras achatadas via `shouldUseTmdbEpisodeGroupSplitting` / `dynamicFlattenedTmdbShows`, e fallback normalizado Cinemeta em `getDetailsByImdb`), filtradas por `episodeAvailabilityService.getAvailableSeasons`.
3. **Episódios da temporada selecionada:** TMDB `getSeasonEpisodes` (com deduplicação de `episode_number`, descarte de `<= 0`, cache adaptativo 30min em exibição / 24h concluída e deduplicação in-flight) → fallback Cinemeta normalizado → `item.episodes` local → filtragem de estreia oficial `filterAiredEpisodes`.
4. **Proteção de estado na UI:** `EpisodeLoadingGuard` com geração monotônica + posse `(itemKey, season)` em Desktop, Mobile e Smart TV.
5. **Correspondência episódio ↔ player:** `sourceVerificationService` (resolução canônica + `absoluteEpisode`) → `providerRegistry` → `streamValidator` + `sourceConfidenceEngine`.

---

## 3. Problemas Reais Encontrados, Reprodução e Causas Raízes

Todos os defeitos abaixo foram confirmados por inspeção direta do código-fonte e reproduzidos em testes automatizados (fase **RED** antes das correções):

| # | Severidade | Arquivo(s) | Sintoma Reproduzido (RED) | Causa Raiz |
|---|---|---|---|---|
| **1** | **CRÍTICA** | `src/core/series/seriesSeasonMappingService.ts:204` | Séries/animes não relacionados com `'121'` no ID (`tmdb-1215`, `anilist-12189` *Hyouka*, `tmdb-21210`, `tt12109876`) eram classificados como *Doctor Who*, inflando temporadas para `15` e corrompendo validação de streams. | `idStr.includes('121')`, `includes('57243')`, `includes('239770')` faziam busca de substring solta em vez de correspondência exata do identificador numérico. |
| **2** | **ALTA** | `src/core/episodes/episodeAvailabilityService.ts:591-593` | Qualquer série convencional com 14+ temporadas (ex: *Supernatural* T13E23 → T14E01) recebia título hardcoded `"Space Babies"`. | Condição `if (nextSeason === 14 && fallbackEp === 1)` executava sem validar se a obra era *Doctor Who*. |
| **3** | **CRÍTICA** | `src/core/tmdb/tmdbClient.ts:1263-1268, 1390-1400, 1142-1170` | (a) Fallback Cinemeta em `getDetailsByImdb` somava Season 0 (Especiais) na Season 1 (`3` eps em vez de `2`), omitia `air_date` e inventava lacunas via `Math.max`; (b) `getSeasonEpisodes` mantinha `episode_number: 0` e episódios duplicados `[0, 2, 1, 2, 3]`; (c) `getDetails` não registrava contagem de episódios por temporada para séries convencionais, quebrando continuidade S01E07 → S02E01. | Uso de `v.season || 1` e `Math.max` em vez de `normalizeCinemetaVideosToSeasons`; ausência de deduplicação por `episode_number` na entrada TMDB; `recordDynamicSeasonStructure` chamado apenas para obras achatadas. |
| **4** | **CRÍTICA** | `src/core/anime/animeSeasonNormalizer.ts:630, 752-860, 1131` | (a) `selectCanonicalSeasonEpisodeGroup` escolhia `"TV (Cours)"` antes de `"Seasons"`; (b) `normalizeTmdbEpisodeGroupResponse` duplicava `season_number: 3` (`[1, 2, 3, 3]`) e **sobrescrevia Part 1 com Part 2** quando um grupo dividia uma temporada em `"Season 3 Part 1"` + `"Season 3 Part 2"`; (c) `resolveCanonicalEpisodeCoordinates` não expunha `canonicalSeriesId` + `canonicalEpisodeKey`. | Regex `/\b(?:seasons?\|temporadas?\|tv)\b/i` aceitava `"TV (Cours)"`; loop por subgrupo emitia um `seasons.push` e sobrescrevia `episodesBySeason[seasonNumber]` por grupo sem consolidar partes da mesma temporada. |
| **5** | **CRÍTICA** | `components/ContentDetailModal.tsx`, `src/components/tv/TvDetailsModal.tsx`, `src/pages/tv/TvApp.tsx` | (a) `loadedEpisodesSeasonRef` guardava apenas `number \| null` sem identidade da obra — trocar Obra A (T1) → Obra B (T1) herdava posse falsa e podia preservar episódios da Obra A em erro de rede; (b) ausência de geração monotônica para descartar respostas assíncronas fora de ordem (T1 lento após T3 rápido); (c) clique em semelhante sem `onSelectContent` em `ContentDetailModal` não resetava temporadas/episódios; (d) `TvDetailsModal` não recebia `key` por `item.id` em `TvApp.tsx`, não validava `isSameWork` em `fetchMetadata`, não sincronizava retorno `initialSeason`/`initialEpisode` sem remount e "Assistir Agora" fixava episódio `1`. | Controle assíncrono baseado apenas em booleano `active` + `loadedEpisodesSeasonRef` numérico desvinculado de `itemKey`. |
| **6** | **CRÍTICA** | `src/pages/tv/TvApp.tsx:676-684, 838-848` | Ao avançar de temporada dentro do player TV (ex: S01E24 → `/tv/assistir/.../t/2/e/1`), sair do player revertia `TvDetailsModal` para Temporada 1 Episódio 24. | Efeito de sincronização da rota de reprodução retornava cedo sem atualizar `playingItem.season`/`playingItem.episode` quando a URL avançava de temporada/episódio. |
| **7** | **ALTA** | `src/components/player/TvPlayerControls.tsx:875-898` | Drawer de episódios do player TV fabricava 10 episódios fictícios (`Math.max(props.episode, 10)`) quando `props.episodes` estava vazio, não sincronizava `selectedSeason` após avanço de temporada e assumia `[1]` para `availableSeasons`. | Fallback artificial `Array.from({ length: Math.max(props.episode, 10) })` e ausência de `useEffect` sincronizando `selectedSeason` com `props.season`. |
| **8** | **ALTA** | `src/core/providers/sourceVerificationService.ts:196-250, 382-430` | Etapa 1 construía `canonicalIdentity` sem resolver `animeSeasonMappingService` nem propagar `absoluteEpisode`; Etapa 2 rejeitava sequências AniList por diferença de ano (`Math.abs(r.year - targetYear) > 1`). | Falta de integração com `animeSeasonMappingService.resolveAnimeTmdbIdentity`, `resolveCanonicalEpisodeCoordinates`, `stripSeasonSuffixFromTitle` e `matchSplitAnimeSeasonEntry`. |
| **9** | **ALTA** | `src/core/providers/streamValidator.ts:485-535`, `src/core/identity/sourceConfidenceEngine.ts:333-345` | (a) Release fansub sem marcador de temporada (`[SubsPlease] Kusuriya no Hitorigoto - 01 (1080p).mkv`, que é S01E01) era aceito em requisição de S02E01 (`abs=25`); (b) streams `Season 0` / `S00` e `OVA` / `OAD` vazavam em solicitações de episódios regulares (`season > 0`). | Regra 4.5 aceitava `titleEp === episode` mesmo em `season > 1` com `absoluteEpisode !== episode` sem marcador da temporada; regra 3 ignorava `sFound === 0` e não bloqueava `OVA`/`OAD`. |
| **10** | **MÉDIA** | `src/core/catalog/catalogDeduplication.ts:76-148` | OVA/ONA/Especial do mesmo ano com prefixo antes de `:` (ex: `"Attack on Titan: Ilse's Notebook OVA"`, 2013) colidia na chave `title_bucket:anime:attackontitan:2013` e era fundido na série TV principal (`2 -> 1` item). | `aniListClient` atribui `mediaFormat: 'series'` a OVAs/ONAs; chaves de deduplicação usavam namespace `anime:` em vez de namespace isolado `special:`. |
| **11** | **MÉDIA** | `src/core/episodes/episodeAvailabilityService.ts:474-509` | (a) `getAvailableSeasons` fabricava `[1]` mesmo quando todas as temporadas informadas pelo provedor eram estritamente futuras (`2027`); (b) inexistia classificação explícita distinguindo os 7 estados do ciclo de vida (`nonexistent`, `announced`, `airing`, `published`, `incomplete_metadata`, `provider_error`, `published_no_sources`). | Fallback incondicional `Array.from({ length: Math.max(1, fallbackCount) })` quando `validSeasons.length === 0`. |

### Achados Adicionais Capturados Durante Validação Chromium + Revisão Independente (Corrigidos Antes do PR)
- **[P0 capturado em conjunto pelo teste Chromium e pelo Revisor Independente]:** `isKnownFlattenedTmdbShow` consultava `dynamicSeasonStructures.has(clean)`, o que marcava séries convencionais (como *Doctor Who* `57243` e *Breaking Bad* `1396`) como achatadas após `getDetails()`. **Corrigido** separando `dynamicFlattenedTmdbShows` (preenchido apenas com `{ isFlattened: true }` em `normalizeTmdbEpisodeGroupResponse` e `sliceFlatEpisodesByCanonicalSeasons`).
- **[Médio — Revisor Independente]:** (1) Incremento de `nextImplicitSeason` quando um grupo sem número explícito seguia partes unificadas (`Season 3 Part 1` + `Part 2` + `Final Arc`); (2) Regex `sp\s*\d+` em `streamValidator.ts` restrita a `${streamTitle} ${streamDesc}` (excluindo `urlPath`/`streamName` para não colidir com CDNs `/sp01/`); (3) `currentSeasonRef` + `episodeFocusTrigger` em `TvDetailsModal.tsx` evitando spinner infinito se `initialSeason` atualizar para a temporada já ativa e garantindo re-foco quando apenas `initialEpisode` muda.
- **[Menores — Revisor Independente]:** Avaliação de `air_date` futura antes de `episode_count <= 0` em `getAvailableSeasons`; guarda `!Number.isInteger(sNum)` em `classifySeasonStatus`; suporte a `seriesContext.id` em `getNextAvailableEpisode`; ampliação da detecção de numerais romanos em fansubs com subtítulo; checagem de `episodeGuardRef.hasLoaded` em `nextEpisodeInfo` e uso de `handleSeasonChange` em `handleNextEpisode` no `ContentDetailModal.tsx`.

---

## 4. Arquivos Alterados e Correções Implementadas

| Arquivo | Tipo | Resumo das Alterações |
|---|---|---|
| `src/core/episodes/episodeLoadingGuard.ts` | Novo (leaf, 0 imports) | Implementa `EpisodeLoadingGuard` e `buildEpisodeOwnerKey` (geração monotônica + posse `(itemKey, season)` compartilhada entre Desktop, Mobile e TV). |
| `src/core/series/seriesSeasonMappingService.ts` | Modificado | Substitui substring `.includes('121')` por extração estrita de ID exato em `isDoctorWho`. |
| `src/core/episodes/episodeAvailabilityService.ts` | Modificado | Adiciona `classifySeasonStatus` (7 estados); impede `getAvailableSeasons` de fabricar `[1]` para obras apenas futuras (incluindo `episode_count: 0`); restringe `"Space Babies"` estritamente a *Doctor Who*. |
| `src/core/anime/animeSeasonNormalizer.ts` | Modificado | Adiciona `canonicalSeriesId` e `canonicalEpisodeKey` em `ResolvedEpisodeCoordinates`; separa `dynamicFlattenedTmdbShows` de `dynamicSeasonStructures`; evita colisão `"TV (Cours)"` em `selectCanonicalSeasonEpisodeGroup`; unifica partes/cours da mesma temporada sem sobrescrever Part 1 nem pular temporadas implícitas. (`APOTHECARY_DIARIES_CANONICAL` intocado.) |
| `src/core/tmdb/tmdbClient.ts` | Modificado | Registra limites reais de temporada em `getDetails` para séries convencionais (`isFlattened: false`); migra fallback Cinemeta de `getDetailsByImdb` para `normalizeCinemetaVideosToSeasons`; deduplica `episode_number` e filtra `<= 0` em `getSeasonEpisodes`. |
| `src/core/catalog/catalogDeduplication.ts` | Modificado | Isola OVAs/ONAs/Especiais sob namespace `special:` impedindo fusão com séries TV do mesmo ano. |
| `src/core/providers/streamValidator.ts` | Modificado | Bloqueia `Season 0`/`S00` e `OVA`/`OAD`/`SP` (restrito a título/descrição, preservando CDNs `/sp01/`); bloqueia fansub sem marcador de temporada (`- 01`) quando `season > 1` e `absoluteEpisode !== episode`. |
| `src/core/identity/sourceConfidenceEngine.ts` | Modificado | Espelha bloqueio de `Season 0`/`OVA`/`OAD` e fansub sem qualificação de temporada para `season > 1` com `absoluteEpisode !== episode`. |
| `src/core/providers/sourceVerificationService.ts` | Modificado | Integra `animeSeasonMappingService.resolveAnimeTmdbIdentity` e `resolveCanonicalEpisodeCoordinates` (`absoluteEpisode`) na Etapa 1; aplica `stripSeasonSuffixFromTitle` e `matchSplitAnimeSeasonEntry` com tolerância de ano para sequências na Etapa 2. |
| `components/ContentDetailModal.tsx` | Modificado | Integra `EpisodeLoadingGuard` e `metadataRequestIdRef`; corrige closure obsoleta de `currentSeason`; reseta estado completo ao trocar título semelhante; protege `stablePlayerItem`, `nextEpisodeInfo` e `handleNextEpisode`; passa `item` para `getNextAvailableEpisode`. |
| `src/components/tv/TvDetailsModal.tsx` | Modificado | Integra `EpisodeLoadingGuard`, `metadataRequestIdRef` e `canonicalIdentityService.isSameWork`; sincroniza `initialSeason`/`initialEpisode` com `currentSeasonRef` e `episodeFocusTrigger`; corrige "Assistir Agora" para respeitar continuidade/`firstEpisode`; reseta posse na troca de título semelhante preservando 100% do foco Norigin e do carrossel. |
| `src/pages/tv/TvApp.tsx` | Modificado | Passa `key={'tv-details-' + selectedDetailItem.id}` ao `<TvDetailsModal>`; sincroniza `playingItem.season`/`playingItem.episode` quando a rota `/tv/assistir/...` avança durante a reprodução; preserva coordenadas mais recentes em `handleClosePlayer`. |
| `src/components/player/TvPlayerControls.tsx` | Modificado | Sincroniza `selectedSeason` com `props.season`; remove fabricação de 10 episódios fictícios (`Math.max(props.episode, 10)`) preservando contratos do drawer. |
| `tests/systemic_season_episode_matrix.test.ts` | Novo | Matriz determinística completa com todos os 20 cenários exigidos + regressões P0/Medium/Minor. |
| `package.json` | Modificado | Registra `test:systemic-seasons` e inclui na bateria `test:stability`. |
| `api/index.mjs` | Recompilado | Bundle oficial gerado por `npm run build:api` refletindo as alterações de `src/core/*`. |

---

## 5. Testes RED → GREEN e Validações Executadas

### 5.1 Matriz Sistêmica de 20 Cenários (`tests/systemic_season_episode_matrix.test.ts`)

- **Execução RED (antes das correções):** `3/20 PASSARAM | 17/20 FALHARAM` (`#02`, `#03`, `#10` já protegidos; `#01`, `#04`–`#09`, `#11`–`#20` falharam reproduzindo exatamente os 11 defeitos sistêmicos).
- **Execução GREEN (após correções + ajustes da revisão independente):** **`20/20 PASSARAM | 0 FALHARAM`**.

| # | Cenário da Matriz | RED | GREEN |
|---|---|---|---|
| 01 | Anime com 1 temporada + coordenadas canônicas verificáveis | FAIL | PASS |
| 02 | Anime com 2 temporadas (separação limpa T1/T2) | PASS | PASS |
| 03 | Anime com 3+ temporadas (incl. proteção Diários de uma Apotecária) | PASS | PASS |
| 04 | Anime com temporadas separadas no AniList (identidade + verificação de fonte) | FAIL | PASS |
| 05 | Anime com temporadas achatadas no TMDB (`"Seasons"` > `"TV (Cours)"`) | FAIL | PASS |
| 06 | Anime com numeração absoluta (aceita `- 25` / `2nd Season - 01`; rejeita bare `- 01`) | FAIL | PASS |
| 07 | Anime dividido em partes/cours (`Part 1` + `Part 2` + `Final Arc` → `[1, 2, 3, 4]`) | FAIL | PASS |
| 08 | Anime com especiais/OVAs (isolado na deduplicação, rejeitado no player, CDN `/sp01/` preservado) | FAIL | PASS |
| 09 | Série convencional multi-temporadas (sem `"Space Babies"` nem falso positivo ID `121`) | FAIL | PASS |
| 10 | Série com reboot ou múltiplas eras (*Doctor Who* 1963 / 2005 / 2024 isoladas) | PASS | PASS |
| 11 | Temporada futura (`air_date` 2027, incl. `episode_count: 0`, status `announced`) | FAIL | PASS |
| 12 | Temporada recém-lançada (`filterAiredEpisodes` + status `airing`) | FAIL | PASS |
| 13 | Metadados incompletos (Cinemeta `getDetailsByImdb` sem T0→T1 nem lacunas + `incomplete_metadata`) | FAIL | PASS |
| 14 | Provedor indisponível (`provider_error`) vs publicado sem fonte (`published_no_sources`) | FAIL | PASS |
| 15 | Alternância rápida `T1 → T2 → T3 → T1` (`EpisodeLoadingGuard`) | FAIL | PASS |
| 16 | Requisições assíncronas fora de ordem (T1 lento não sobrescreve T3) | FAIL | PASS |
| 17 | Troca de título com modal aberto (reseta posse + isolamento em Desktop/Mobile/TV) | FAIL | PASS |
| 18 | Episódios duplicados e `episode_number <= 0` deduplicados na entrada TMDB | FAIL | PASS |
| 19 | Continuidade entre temporadas (`getDetails` → S01E07→S02E01, progresso isolado, `isKnownFlattenedTmdbShow === false`) | FAIL | PASS |
| 20 | Retorno do player TV após avanço de temporada + drawer sem fabricação de 10 episódios | FAIL | PASS |

### 5.2 Regressão Obrigatória: Diários de uma Apotecária
- Comando: `npm run test:apothecary-diaries`
- Resultado: **PASS (9/9 + verificação ao vivo TMDB `220542`)**:
  - `T1`: 24 episódios (`S01E01..S01E24`, abs `1..24`).
  - `T2`: 24 episódios (`S02E01..S02E24`, abs `25..48`).
  - `T3`: 9 episódios publicados (`S03E01..S03E09`, abs `49..57`), de 12 brutos no TMDB; Cour 2 (abril/2027) estritamente bloqueado; Filme *Bouhi no Hihou* e ONA *Maomao no Hitorigoto* isolados.
- `tests/apothecary_diaries_seasons.test.ts` e `APOTHECARY_DIARIES_CANONICAL`: **0 alterações**.

### 5.3 Integração ao Vivo em Títulos Reais do Catálogo
Verificação executada via `tmdbService.getDetails` + `episodeAvailabilityService.getAvailableSeasons` + `getKnownSeasonEpisodeCount`:
- *Diários de uma Apotecária* (`220542`): `availableSeasons: [1, 2, 3]`, `s1KnownCount: 24`.
- *Solo Leveling* (`127532`): `availableSeasons: [1, 2]`, `s1KnownCount: 12`.
- *Frieren e a Jornada para o Além* (`209867`): `availableSeasons: [1, 2]`, `s1KnownCount: 28`.
- *Breaking Bad* (`1396`): `availableSeasons: [1, 2, 3, 4, 5]`, `s1KnownCount: 7` (registrado dinamicamente sem hardcode; `isKnownFlattenedTmdbShow === false`).
- *Doctor Who (2005)* (`57243`): `availableSeasons: [1..15]`, `s1KnownCount: 13`, T14/T15 preservadas (`test:doctor-who` 12/12 PASS).

### 5.4 Qualidade, Arquitetura, Desempenho e Build Completo
- `npm run lint` (`tsc --noEmit` + ESLint): **PASS** (`findings: 0, newViolations: 0`).
- `npm run lint:architecture`: **PASS** (`newViolations: 0`, 300 módulos, **0 novas dependências circulares**).
- `npm run test:stability` (~150+ suítes, incluindo `test:systemic-seasons`, `test:apothecary-diaries`, `test:doctor-who`, `test:dr-stone-episodes`, `test:one-piece-accuracy`, `test:season-matching`, `test:tv-season-duplication`, `test:tv-episodes-carousel`, `test:tv-player-drawers`, `test:tv-contextual-next-episode`, `test:continuity`, `test:catalog-identity`, `test:canonical-title-matching`, `test:desktop-detail-modal`): **PASS**.
- `npm run test:tv-perf`: **PASS (16/16)** — zero regressão de desempenho (1000 normalizações em `1.40ms`).
- `npm run build:api` + `vite build`: **PASS** (`api/index.mjs 3.5mb`, bundle Vite limpo).

### 5.5 Revisão Independente
Submetido a revisão independente dedicada do diff contra `main`:
1. **Rodada 1 (`REQUEST_CHANGES`):** Identificou o P0 `dynamicFlattenedTmdbShows`, 3 pontos médios e 5 menores.
2. **Rodada 2 (`REQUEST_CHANGES`):** Validou todas as correções anteriores e capturou o caso de borda `currentSeasonRef` em `TvDetailsModal.tsx`.
3. **Rodada 3 (`APPROVE`):** Aprovou integralmente o escopo, integridade de *Diários de uma Apotecária*, foco TV e ausência de regressões.

---

## 6. Verificação de Interfaces (Separação Estrita de Evidências)

### 6.1 Comprovado por Testes Locais em Chromium Real (Playwright + Componentes Reais)
Executado em Chromium headless real (`1280×720` Desktop, `390×844` Mobile com `isMobile/hasTouch`, `1280×720` Smart TV) com `0` erros JS (`pageErrors: []`):
1. **Desktop (`ContentDetailModal`, `1280×720`):**
   - Teste determinístico com gate de Promise mantendo `/season/1` pendente até **depois** da renderização completa da `Temporada 3`: ao liberar `T1`, a resposta atrasada foi descartada (`lateT1Blocked: true`), preservando integralmente os 4 episódios da `T3`, com `Season 0` e `Season 4 (2027)` ocultas (`['Temporada 1', 'Temporada 2', 'Temporada 3']`).
   - Regressão ao vivo de *Diários de uma Apotecária* (TMDB `220542`): `['Temporada 1', 'Temporada 2', 'Temporada 3']`, sem vazamento de numeração absoluta na T3.
2. **Celular (`ContentDetailModal`, `390×844`):**
   - Alternância rápida `T1 → T2 → T3 → T1` concluída exibindo exclusivamente episódios da `T1`.
   - Troca de título com modal aberto (`Obra A Teste` → clique em semelhante `Obra B Teste`): limpeza imediata e renderização exclusiva dos 3 episódios de `Obra B`, zero vazamento da `Obra A`.
3. **Smart TV (`TvDetailsModal`, `1280×720`):**
   - Teste determinístico de race fora de ordem (`T1` retida até após `T3`): `lateT1Blocked: true`, cabeçalho mantido em `Episódios da Temporada 3 (4)` e exatamente `3` botões únicos de temporada (`tv-details-season-1/2/3`).
   - Simulação de retorno do player após avanço `S01E06 → S02E01`: modal sincronizou imediatamente para `Episódios da Temporada 2 (5)` e acionou `onPlay(item, 2, 1)`.

### 6.2 Ambiente Preview Isolado
- **Ainda não validado neste documento:** o deployment Preview isolado da branch `fix/systemic-season-episode-integrity-20261202` será gerado após o push e abertura do Draft PR. Nenhuma alteração foi feita em Production nem nos previews dos PRs #3, #4 e #5.

### 6.3 Hardware Real (Smart TV, Fire TV Stick e Celular Físico)
- **Não validado neste ambiente local:** validação com controle remoto D-pad físico em Fire TV Stick / Smart TV real e toque nativo em smartphone físico permanece pendente para aceitação humana antes de qualquer promoção a Production.

---

## 7. Limitações de Provedores Externos e Riscos Residuais

### Limitações Externas Conhecidas
- **TMDB:** Novos animes achatados em Season 1 dependem da existência de um Episode Group `type === 6` publicado na comunidade TMDB (ou entrada canônica/Cinemeta) para divisão automática; enquanto não houver Episode Group, permanecerão em Season 1 sem invenção de divisões arbitrárias.
- **Cinemeta / Stremio:** Fornece metadados majoritariamente em inglês e pode atrasar algumas horas em estreias semanais recentes.
- **Addons de streaming externos:** Releases sem qualquer marcador de temporada ou número absoluto confiável são rejeitados de forma segura em vez de reproduzir o episódio errado, exibindo indisponibilidade legítima quando nenhuma fonte compatível existir.

### Riscos Residuais
- **Validação em hardware real (Fire TV Stick / Smart TV física):** Embora `test:tv-perf`, `test:tv-episodes-carousel`, `test:tv-season-duplication` e Chromium `1280×720` tenham aprovado 100%, a fluidez de D-pad real em hardware Fire TV de baixa memória deve ser conferida no Preview do Draft PR.
- **Cache de navegador de usuários existentes:** Episódios já salvos em cache de sessão expiram naturalmente pelo TTL adaptativo (30 min em exibição / 24 h concluídas), sem limpeza destrutiva global de cache nem apagamento de histórico do usuário.

---

## 8. Resultado Final: GO / NO-GO

- **Para abertura de Draft PR e validação em Preview isolado:** **GO**  
  Todos os 11 defeitos sistêmicos confirmados (+ achados da revisão independente) foram corrigidos na causa raiz, comprovados em **RED → GREEN** (20/20 cenários), validados em Chromium real (Desktop, Mobile e Smart TV), com regressão de *Diários de uma Apotecária* 100% preservada, zero violações arquiteturais e veredito **APPROVE** na revisão independente.
- **Para merge automático em `main` ou publicação em Production:** **NO-GO (bloqueado por política)**  
  Aguarda revisão humana do Draft PR, validação no Preview isolado e autorização explícita do desenvolvedor.
