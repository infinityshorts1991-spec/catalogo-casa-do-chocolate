# **AUTONMAX Storefront vNext — Manual Oficial de Execução**

**Versão:** 1.1 (Estratégia de Workspace com Pasta Doadora Embarcada, 5 Ondas, Suíte Layer 9 & Prompts de Build)  
**Meta Final:** `npm run verify` verde com **88/88 testes aprovados em 9 suítes** (`exit code 0`), `PromptPin` intacto, Static Boundary Audit 100% aprovado, `storefront-web/` fiel à Casa do Chocolate, desacoplamento limpo da pasta doadora e APK Android sincronizado.  
**Pré-requisito:** Executar o Passo Zero da Seção 0 (copiar `Vnext Autonmax - sem grupos whatsapp` para a nova pasta de trabalho e embarcar `./catalogo-casa-do-chocolate/` em modo somente leitura com entrada imediata no `.gitignore`).

# **0\. Preparação do Workspace & Pasta Doadora Embarcada (Passo Zero)**

Para garantir zero bloqueio de sandbox em IDEs/agentes de IA ao ler arquivos de referência visual/contrato e manter o projeto original intocado, siga estes passos rigorosos antes de iniciar a Onda 1:

1. **1\. Criar Workspace de Trabalho:** Copie a pasta inteira de `Vnext Autonmax - sem grupos whatsapp/` para a sua nova pasta de trabalho (ex.: `autonmax-storefront-vnext/`), preservando a pasta de origem intacta.  
2. **2\. Embarcar Pasta Doadora em Modo Somente Leitura:** Copie a pasta `catalogo-casa-do-chocolate/` para dentro da raiz da sua nova pasta de trabalho, resultando em `./catalogo-casa-do-chocolate/`. Trate-a estritamente como \*\*SOMENTE LEITURA\*\* para consulta de layouts, CSS, JS e regras legacy.  
3. **3\. Isolar no Git Imensamente:** Adicione imediatamente a linha `catalogo-casa-do-chocolate/` no arquivo `.gitignore` da raiz da nova pasta de trabalho, garantindo que nenhum arquivo doador seja versionado no novo repositório.  
4. **4\. Validar Linha de Base no Minuto Zero:** Na raiz da nova pasta de trabalho, execute `npm run verify` e confirme que a baseline de 8 camadas está verde com **72/72 testes passando (exit code 0\)** antes de escrever qualquer código da Onda 1\.  
5. **5\. Mapa de Consulta Obrigatória por Onda:** Utilize a tabela abaixo para consultar pontualmente a pasta doadora embarcada em cada etapa:

| Onda | Caminhos Obrigatórios para Leitura em ./catalogo-casa-do-chocolate/ | Propósito da Consulta / O que Absorver |
| :---- | :---- | :---- |
| **Onda 1** | `./catalogo-casa-do-chocolate/src/db.js``./catalogo-casa-do-chocolate/src/routes/public.js` | Analisar chaves `store.*` da tabela `settings`, schema de categorias e cálculo de `preco_final` para desenhar a Migration `005` sem quebrar dados existentes. |
| **Onda 2** | `./catalogo-casa-do-chocolate/public/js/store.js` (Linhas 80–84 e 285–349) | Entender `cleanWhatsappDigits` e o formato exato da mensagem do `wa.me` para alinhar a regex e o parser determinístico de anti-fraude no `AgentEngine.js`. |
| **Onda 3** | `./catalogo-casa-do-chocolate/src/media.js``./catalogo-casa-do-chocolate/src/routes/public.js``./catalogo-casa-do-chocolate/src/routes/admin.js` | Verificar tratamento de imagens, cabeçalhos de segurança (CSP sandbox em SVG), contratos de `PATCH /sold-out` e projeção pública do catálogo. |
| **Onda 4** | `./catalogo-casa-do-chocolate/public/index.html``./catalogo-casa-do-chocolate/public/css/store.css``./catalogo-casa-do-chocolate/public/js/store.js``./catalogo-casa-do-chocolate/public/js/admin.js``./catalogo-casa-do-chocolate/public/css/admin.css` | Transplante 100% fiel da vitrine pública para `storefront-web/` e referência estrutural/design para as abas de Catálogo Unificado, Categorias e Aparência no Painel PME Glassmorphism. |
| **Onda 5** | `./catalogo-casa-do-chocolate/` (Raiz completa) | Auditoria estática para confirmar ZERO imports/referências em tempo de execução e remoção física antes da homologação final. |

# **1\. Estratégia de Execução em 5 Ondas (Zero Big-Bang)**

Cada onda entrega uma camada fechada, auditada e travada por npm run verify (exit code 0\) antes de avançar para a próxima:

| Onda | Foco Principal | Principais Arquivos Criados / Alterados | Critério de Saída |
| :---- | :---- | :---- | :---- |
| **Onda 1** | **Storage & Migration `005` (Camada 1\)** | `005_storefront_and_checkout.js`, `StorefrontRepository.js`, `CatalogRepository.js`, `OrderRepository.js`, `AccountSeeder.js`, ajuste de versão em `tests/layer1_storage.test.js`. | `npm run verify` verde (**72/72** \+ Migration `005` e backfill validados). |
| **Onda 2** | **Domínio de Checkout, Pagamentos Híbridos, IA & Elo 3 (Camadas 2–4)** | `PaymentCalculator.js`, `StoreHoursService.js`, `StorefrontService.js`, `OrderService.js`, `CatalogService.js`, `BookingService.js`, `PdfService.js`, `AgentEngine.js`, `AtomicOutputGuard.js`, `SessionManager.js`. | `npm run verify` verde (**72/72**) \+ `PromptPin` intocado \+ zero regressão na Baseline. |
| **Onda 3** | **Gateway Público/Privado, Mídia WebP, Cache `ETag`, Open Graph & Boot (Camada 5\)** | `MediaStorageService.js`, `PublicRateLimiter.js`, `PublicStorefrontRoutes.js`, `StorefrontRoutes.js`, `CatalogRoutes.js`, `OrderRoutes.js`, `ChannelRoutes.js`, `AuthMiddleware.js`, `Server.js`, `bin/start.js`, `.env.example`, `render.*.yaml`. | `npm run verify` verde (**72/72**) \+ rotas públicas/privadas e LIFO validados. |
| **Onda 4** | **UI Dual (`storefront-web/` Fiel \+ Painel PME Glassmorphism) & PWA (Camada 6\)** | `storefront-web/{index.html,css/store.css,js/store.js}`, `StorefrontView.js`, `CatalogView.js`, `OrdersView.js`, `DashboardView.js`, `AppShell.js`, `FrontendInitConfig.js`, `EnvironmentPorts.js`, `Icons.js`, `tokens.css`, `bootstrap.js`, `app-web/sw.js`, `verify.js`, ajuste de contagem em `tests/layer6_offline_deploy.test.js`. | `npm run verify` verde (**72/72**) \+ Static Boundary Audit OK \+ Web Build OK \+ `sw.js` bypass OK. |
| **Onda 5** | **Suíte Ofensiva Layer 9 (16 Testes), Sync Android & Certificação Final** | `tests/layer9_storefront_checkout.test.js`, registro em `scripts/verify.js`, execução de `scripts/sync_android.js` \+ verificação final completa. | `npm run verify` verde com **88/88 testes em 9 suítes (`exit code 0`)** \+ APK assets sincronizados. |

# **2\. Especificação da Suíte Ofensiva `tests/layer9_storefront_checkout.test.js` (16 Testes Obrigatórios)**

Todos os testes executam em SQLite WAL real em arquivo temporário em disco, com `LifecycleManager.shutdown()` limpo (zero timers/handles pendentes) e zero dependências externas:

1. **Teste 1 — Migration `005`, Backfill & Isolamento Multi-Tenant de `slug` e Categorias:**  
   * Valida criação idempotente de `storefront_configs` e `storefront_categories`, geração automática de `short_code` (`P01`/`S01`), bloqueio de `RESERVED_SLUGS` (`400 INVALID_SLUG`) e colisão cross-tenant (`409 SLUG_ALREADY_TAKEN`).  
2. **Teste 2 — Vitrine Pública Zero-Auth, Cache em RAM, `ETag`/`304` & Invalidação Imediata:**  
   * `GET /loja/:slug` retorna HTML com Open Graph (`og:title`, `og:description`, `og:image`) escapado contra XSS; `GET /api/v1/public/store/:slug/catalog` retorna `200` com `ETag`; repetição com `If-None-Match` retorna `304 Not Modified`; editar preço no Painel invalida cache e retorna novo `ETag` com `200`; vitrine com `published = 0` retorna `404`.  
3. **Teste 3 — Zero Vazamento de Dados Privados & `PublicRateLimiter`:**  
   * Confirma ausência de `pix_key`, `owner_jid`, `email`, `password_hash` e `stock_quantity` nos payloads públicos; rajada acima do teto retorna `429 RATE_LIMIT_EXCEEDED` com `Retry-After` e encerra timer `.unref()` limpo.  
4. **Teste 4 — Mídia Multi-Tenant, Magic Bytes, Anti-Path-Traversal & CSP em SVG:**  
   * Upload válido grava em `<MEDIA_DIR>/<partnerId>/products/...` e serve com `200` e `Cache-Control: immutable`; payload com magic bytes falsos retorna `400`; `GET /media/../...` retorna `403`; SVG em `logo` serve com `Content-Security-Policy: sandbox; default-src 'none'`; troca/remoção limpa arquivo antigo do disco.  
5. **Teste 5 — Anti-Fraude de Preço Adulterado no `wa.me` & Preço Promocional Autorizativo:**  
   * Produto cadastrado a R\$ 50,00 com promoção a R\$ 39,90 (`[#P01]`); cliente envia mensagem adulterada dizendo `2x Produto [#P01] — R$ 5,00 (Total R$ 10,00)`; `quote_order` e `create_order` ignoram o texto e cobram exatamente `7980` centavos (R\$ 79,80) do SQLite, preservando `version_hash` e `promo_price_cents` em `items_json`.  
6. **Teste 6 — Recusa Atômica `MISSING_CHECKOUT_FIELDS` & Pergunta no Mesmo Turno (+ Fallback):**  
   * LLM tenta chamar `create_order` sem `delivery_type` e sem pagamento \-\> `OrderService` recusa com `MISSING_CHECKOUT_FIELDS` listando todas as pendências; no mesmo turno, LLM pergunta ao cliente (sem gravar pedido no SQLite). Testa também estouro de `MAX_TOOL_ITERATIONS` acionando fallback determinístico sem silenciar.  
7. **Teste 7 — Entrega vs. Retirada (Obrigatoriedade de Endereço & Nota de Frete a Combinar):**  
   * `delivery_type: 'DELIVERY'` sem `address` \-\> bloqueia com `MISSING_CHECKOUT_FIELDS` (`address`); com endereço completo \-\> commita com `delivery_fee_cents === 0` e recibo determinístico exibindo endereço \+ *"Taxa de entrega: A combinar com a loja"*. `PICKUP` commita sem exigir endereço.  
8. **Teste 8 — Pagamento em Dinheiro com Troco Exato & Bloqueio de Cédula Insuficiente:**  
   * Pedido de R\$ 63,50 (`6350`) pago com nota de R\$ 100,00 (`10000`) \-\> `change_due_cents === 3650` (R\$ 36,50) validado e whitelisteado no Elo 3\. Nota de R\$ 50,00 (`5000`) \-\> bloqueia com `400 INSUFFICIENT_CASH_FOR_TOTAL`.  
9. **Teste 9 — Crédito Parcelado com Trava `max_credit_installments` & Pix com Chave Oficial:**  
   * Loja configurada com `max_credit_installments = 3` e `pix_key = '12345678000199'`: pedido em `4x` \-\> bloqueia com `400 INSTALLMENTS_EXCEED_LIMIT`; pedido em `3x` de R\$ 100,00 \-\> calcula `3334 + 3333 + 3333 = 10000` centavos exatos e passa no Elo 3; pedido via `PIX` \-\> recibo injeta a chave Pix direto do SQLite.  
10. **Teste 10 — Pagamento Híbrido (Dinheiro \+ Cartão Débito/Crédito) com Troco Exato:**  
    * Pedido de R\$ 120,00: R\$ 70,00 no Crédito em 2x \+ R\$ 50,00 em Dinheiro com nota de R\$ 100,00 \-\> backend valida soma exata (`12000`), calcula parcelas (`3500` × 2\) e troco (`5000` \= R\$ 50,00), grava `payment_splits_json`, e `AtomicOutputGuard` aprova todos os valores sem `PRICE_HALLUCINATION` enquanto ainda bloqueia qualquer valor alucinado fora dos splits.  
11. **Teste 11 — Link da Vitrine em Conversas Diretas & Detecção Determinística de Origem (`messages`):**  
    * Conversa nova recebendo payload da vitrine \-\> `orders.origin === 'STOREFRONT_DIRECT'`; conversa com histórico 1:1 prévio que recebe link da vitrine e retorna com carrinho \-\> `orders.origin === 'WHATSAPP_ASSISTED_STOREFRONT'`; conversa sem payload de vitrine \-\> `orders.origin === 'WHATSAPP_DIRECT'`. Confirma injeção da URL oficial em `AgentEngine.buildContext` com `PromptPin` intacto.  
12. **Teste 12 — Suporte a `SERVICE` na Vitrine & Elo 1 Intacto:**  
    * Parceiro híbrido (`PRODUCT` \+ `SERVICE`): `GET /api/v1/public/store/:slug/catalog` retorna ambos (`hasProducts: true`, `hasServices: true`, `durationMinutes` no serviço); tentar fechar `SERVICE` em `create_order` continua falhando com `INVALID_ITEM_TYPE`, enquanto agendamento via `BookingService` funciona com `promo_price_cents`.  
13. **Teste 13 — Loja Aberta / Fechada (Grade `weekly` \+ Override Feriado) Sem Travar 24h:**  
    * Com `manual_closed_override = 1` (ou fora do horário `weekly`), `/config` reporta `storeHours.isOpen === false` com `nextOpenLabel`; pedido via WhatsApp ainda commita normalmente (`200`/`CONFIRMED`) com `after_hours_flag = 1`, `next_open_label` preenchido e aviso determinístico anexado ao recibo.  
14. **Teste 14 — Concorrência TOCTOU: Estoque Controlado \+ Toggle Manual `manual_sold_out` \+ Cache Invalidation:**  
    * 20 pedidos simultâneos via `Promise.all` em item com `track_stock = 1, stock_quantity = 2` \-\> exatamente `2` confirmados e `18` rejeitados com `409 INSUFFICIENT_STOCK`; item com `manual_sold_out = 1` rejeita com `409 ITEM_SOLD_OUT` e marca `isSoldOut: true` na vitrine imediatamente.  
15. **Teste 15 — `PdfService` ASCII, Dashboard de Métricas Agregadas & Matriz Multi-Tenant Hostil:**  
    * `GET .../orders/pdf` gera `%PDF-1.4` ASCII puro contendo modalidade, endereço, pagamento/híbrido/troco, origem e observações sem `?` de emojis; `GET .../storefront/dashboard` agrega corretamente por `origin` e `paymentMethod` excluindo `CANCELLED`; Tenant A tentando acessar/mutar config/categorias/upload/dashboard de Tenant B recebe `100% 403/404`.  
16. **Teste 16 — Fronteiras PWA (`sw.js` Bypass), 7 Invariantes, `storefront-web/` Fora do APK & `ChannelRoutes` `phoneNumber`:**  
    * Verifica bypass de `/loja/`, `/storefront/` e `/media/` em `app-web/sw.js`; confirma que `app-web/dist/` não contém `storefront-web/`; valida `phoneNumber` em `GET /api/v1/channels/sessions` alimentando o WhatsApp automático da vitrine com override manual; e auditando estaticamente a ausência de qualquer importação ou referência em runtime à pasta doadora `catalogo-casa-do-chocolate/`.

# **3\. Cabeçalho Padrão de Regras de Build & Invioláveis (Obrigatório em Todas as Ondas)**

```
### REGRAS DE BUILD & INVIOLÁVEIS (LEITURA OBRIGATÓRIA ANTES DE QUALQUER ALTERAÇÃO)
- **Repositório e Workspace de Trabalho:** Opere exclusivamente no novo repositório criado a partir de `Vnext Autonmax - sem grupos whatsapp` (Camadas 1–8).
- **Pasta Doadora Embarcada (`./catalogo-casa-do-chocolate/`):** A pasta doadora está embarcada na raiz do workspace para consulta rápida em modo **ESTRITAMENTE SOMENTE LEITURA**. Consulte-a livremente para extrair layout, CSS, JS e comportamentos originais, mas **NUNCA** altere, mova, delete ou crie vínculos de runtime (`require`/`import`) apontando para ela.
- **Intocabilidade do PromptPin:** NUNCA altere 1 byte de `core/prompts/pme_base.v1.md` (SHA-256 `f63c0d56c7f136c0d2f311383d12d67fdfb5f8cb86e3e3287e9b5f85df2ed00a` obrigatório). Nunca use nenhum dos 9 `FORBIDDEN_PATTERNS` em blocos dinâmicos.
- **Zero Novas Dependências:** Não adicione pacotes ao `package.json` (mantenha apenas `@whiskeysockets/baileys`, `link-preview-js` e `qrcode`; use módulos nativos do Node.js 24+ CommonJS).
- **Auditoria Estática de Fronteiras (`scripts/verify.js`):**
  - ZERO SQL bruto fora de `core/storage/repositories/` e `core/storage/migrations/`.
  - ZERO cores hex hardcoded (`#[0-9a-fA-F]{3,8}`), ZERO `font-family` fora de `var(--...)` e ZERO referências diretas a `@capacitor/`, `indexedDB` ou `localStorage` em `app-web/src/views/` e `app-web/src/components/`.
- **Centavos Inteiros & Multi-Tenant Estrito:** Toda moeda em `INTEGER` (`*_cents`); toda tabela/query/cache/mídia escopada por `partner_id`.
- **Orçamento 512 MB RAM & Lifecycle Limpo:** Todo `setInterval`/`setTimeout` deve chamar `.unref()` e ser limpo no `LifecycleManager`; todo cache em RAM deve ter teto rígido.
- **Validação Obrigatória:** Ao fim da onda, execute `npm run verify` e confirme `exit code 0` (PromptPin OK + Static Boundary Audit OK + Web Build OK + 100% dos testes verdes, sem handles/timers pendentes).
- **Git:** NÃO execute `git commit` nem `git push` — deixe tudo pronto e validado para revisão humana.
```

# **4\. Prompts Prontos por Onda (Copiar e Colar na IDE)**

## **4.1 Prompt — Onda 1 (Storage, Migration `005` & Repositórios Canônicos)**

```
### REGRAS DE BUILD & INVIOLÁVEIS (LEITURA OBRIGATÓRIA ANTES DE QUALQUER ALTERAÇÃO)
- **Repositório e Workspace de Trabalho:** Opere exclusivamente no novo repositório criado a partir de `Vnext Autonmax - sem grupos whatsapp` (Camadas 1–8).
- **Pasta Doadora Embarcada (`./catalogo-casa-do-chocolate/`):** A pasta doadora está embarcada na raiz do workspace em modo **ESTRITAMENTE SOMENTE LEITURA**. NUNCA edite, mova, apague nem faça `require()`/`import` apontando para ela.
- **Intocabilidade do PromptPin:** NUNCA altere 1 byte de `core/prompts/pme_base.v1.md` (SHA-256 `f63c0d56c7f136c0d2f311383d12d67fdfb5f8cb86e3e3287e9b5f85df2ed00a` obrigatório). Nunca use nenhum dos 9 `FORBIDDEN_PATTERNS` em blocos dinâmicos.
- **Zero Novas Dependências:** Não adicione pacotes ao `package.json` (mantenha apenas `@whiskeysockets/baileys`, `link-preview-js` e `qrcode`; use módulos nativos do Node.js 24+ CommonJS).
- **Auditoria Estática de Fronteiras (`scripts/verify.js`):**
  - ZERO SQL bruto fora de `core/storage/repositories/` e `core/storage/migrations/`.
  - ZERO cores hex hardcoded (`#[0-9a-fA-F]{3,8}`), ZERO `font-family` fora de `var(--...)` e ZERO referências diretas a `@capacitor/`, `indexedDB` ou `localStorage` em `app-web/src/views/` e `app-web/src/components/`.
- **Centavos Inteiros & Multi-Tenant Estrito:** Toda moeda em `INTEGER` (`*_cents`); toda tabela/query/cache/mídia escopada por `partner_id`.
- **Orçamento 512 MB RAM & Lifecycle Limpo:** Todo `setInterval`/`setTimeout` deve chamar `.unref()` e ser limpo no `LifecycleManager`; todo cache em RAM deve ter teto rígido.
- **Validação Obrigatória:** Ao fim da onda, execute `npm run verify` e confirme `exit code 0` (PromptPin OK + Static Boundary Audit OK + Web Build OK + 100% dos testes verdes, sem handles/timers pendentes).
- **Git:** NÃO execute `git commit` nem `git push` — deixe tudo pronto e validado para revisão humana.

CONSULTA OBRIGATÓRIA NA PASTA DOADORA (SOMENTE LEITURA):
- Abra e leia `./catalogo-casa-do-chocolate/src/db.js` para analisar a estrutura legada das tabelas `settings` (chaves `store.*`), `categories` e `products`.
- Abra e leia `./catalogo-casa-do-chocolate/src/routes/public.js` para entender a regra de geração de slug de categoria e o cálculo de `preco_final` (preço promocional autorizativo).

SUA TAREFA ATUAL: Executar a **ONDA 1 — Storage, Migration 005 & Repositórios Canônicos (Camada 1)** seguindo rigorosamente o **Doc 01**.

ESCOPO EXATO DE ARQUIVOS:
1. Crie `core/storage/migrations/005_storefront_and_checkout.js` (`version: 5`) com execução 100% idempotente (usando `PRAGMA table_info` antes de cada `ALTER TABLE`):
   - Tabelas novas: `storefront_configs` (com índice único em `slug`) e `storefront_categories` (com `UNIQUE(partner_id, slug)` e índice composto).
   - Colunas novas em `catalog_items`: `short_code`, `sku`, `brand`, `category_id`, `photo_url`, `promo_price_cents`, `manual_sold_out` + índices `idx_catalog_partner_short_code` e `idx_catalog_partner_category`.
   - Colunas novas em `orders`: `origin`, `subtotal_cents`, `delivery_fee_cents` (sempre 0 hoje — preparação silenciosa), `payment_splits_json`, `cash_tendered_cents`, `change_due_cents`, `after_hours_flag`, `next_open_label`, `checkout_metadata_json` + índice `idx_orders_partner_origin_created`.
   - Backfill automático dentro da migration para `partners` existentes (gerando `storefront_configs` com `published = 0` e slug único), `catalog_items` existentes (gerando `short_code` `P01..`/`S01..`) e `orders.subtotal_cents = total_cents`.
2. Crie `core/storage/repositories/StorefrontRepository.js` com todos os métodos do Doc 01 Seção 6.1 (`ensureConfig`, `findConfigByPartnerId`, `findConfigBySlug`, `isSlugAvailable`, `upsertConfig`, CRUD de categorias com nullificação atômica de `catalog_items.category_id` no delete, `getStorefrontMetrics`, `listReferencedMediaUrls`).
3. Evolua `core/storage/repositories/CatalogRepository.js`:
   - `computeVersionHash` retrocompatível (mantém hash idêntico quando `promoPriceCents == null`; inclui `|promo:${promoPriceCents}` quando presente).
   - Geração automática de `short_code` único por parceiro no `create()`.
   - Hidratação de `effective_price_cents`, `is_sold_out` e `category_name` (`LEFT JOIN storefront_categories`).
   - Novos métodos `findByShortCode(partnerId, shortCode)` e `setManualSoldOut(id, partnerId, soldOut)`.
   - Em `decrementStockAtomic`, incluir `AND manual_sold_out = 0` na cláusula `WHERE`.
4. Evolua `core/storage/repositories/OrderRepository.js`:
   - Preservar `version_hash`, `short_code`, `base_price_cents` e `promo_price_cents` no `.map()` de `items_json` (corrigindo o descarte anterior).
   - Persistir e hidratar `origin`, `subtotal_cents`, `delivery_fee_cents`, `payment_splits`, `cash_tendered_cents`, `change_due_cents`, `after_hours_flag`, `next_open_label` e `checkout_metadata`.
5. Atualize `core/lifecycle/AccountSeeder.js` para garantir `storefrontRepository.ensureConfig(...)` quando fornecido.
6. Atualize `tests/layer1_storage.test.js` ajustando a asserção de migrations aplicadas para `[1, 2, 3, 4, 5]` / `currentVersion === 5` e validando a existência de `storefront_configs` e `storefront_categories`.

CRITÉRIO DE SAÍDA:
Execute `npm run verify` e garanta `exit code 0` com 72/72 testes verdes. Apresente o resumo conciso dos arquivos criados/editados e a saída completa do `verify`.
```

## **4.2 Prompt — Onda 2 (Domínio Transacional, Pagamentos Híbridos, IA, Elo 3 & `SessionManager`)**

```
### REGRAS DE BUILD & INVIOLÁVEIS (LEITURA OBRIGATÓRIA ANTES DE QUALQUER ALTERAÇÃO)
- **Repositório e Workspace de Trabalho:** Opere exclusivamente no novo repositório criado a partir de `Vnext Autonmax - sem grupos whatsapp` (Camadas 1–8).
- **Pasta Doadora Embarcada (`./catalogo-casa-do-chocolate/`):** A pasta doadora está embarcada na raiz do workspace em modo **ESTRITAMENTE SOMENTE LEITURA**. NUNCA edite, mova, apague nem faça `require()`/`import` apontando para ela.
- **Intocabilidade do PromptPin:** NUNCA altere 1 byte de `core/prompts/pme_base.v1.md` (SHA-256 `f63c0d56c7f136c0d2f311383d12d67fdfb5f8cb86e3e3287e9b5f85df2ed00a` obrigatório). Nunca use nenhum dos 9 `FORBIDDEN_PATTERNS` em blocos dinâmicos.
- **Zero Novas Dependências:** Não adicione pacotes ao `package.json` (mantenha apenas `@whiskeysockets/baileys`, `link-preview-js` e `qrcode`; use módulos nativos do Node.js 24+ CommonJS).
- **Auditoria Estática de Fronteiras (`scripts/verify.js`):**
  - ZERO SQL bruto fora de `core/storage/repositories/` e `core/storage/migrations/`.
  - ZERO cores hex hardcoded (`#[0-9a-fA-F]{3,8}`), ZERO `font-family` fora de `var(--...)` e ZERO referências diretas a `@capacitor/`, `indexedDB` ou `localStorage` em `app-web/src/views/` e `app-web/src/components/`.
- **Centavos Inteiros & Multi-Tenant Estrito:** Toda moeda em `INTEGER` (`*_cents`); toda tabela/query/cache/mídia escopada por `partner_id`.
- **Orçamento 512 MB RAM & Lifecycle Limpo:** Todo `setInterval`/`setTimeout` deve chamar `.unref()` e ser limpo no `LifecycleManager`; todo cache em RAM deve ter teto rígido.
- **Validação Obrigatória:** Ao fim da onda, execute `npm run verify` e confirme `exit code 0` (PromptPin OK + Static Boundary Audit OK + Web Build OK + 100% dos testes verdes, sem handles/timers pendentes).
- **Git:** NÃO execute `git commit` nem `git push` — deixe tudo pronto e validado para revisão humana.

CONSULTA OBRIGATÓRIA NA PASTA DOADORA (SOMENTE LEITURA):
- Abra e leia `./catalogo-casa-do-chocolate/public/js/store.js` (especificamente as linhas 80–84 e 285–349).
- Verifique a função `cleanWhatsappDigits` e a montagem da mensagem formatada para `wa.me` (carrinho, itens, total e dados do cliente).
- Garanta que o parser de mensagem do `AgentEngine.js` compreenda com 100% de precisão esse formato exato para extrair os itens sem ser enganado por valores adulterados no texto.

SUA TAREFA ATUAL: Executar a **ONDA 2 — Motor Transacional de Checkout, Pagamentos Híbridos, Trava Atômica (Elos 1–3) & Continuidade WhatsApp (Camadas 2–4)** seguindo rigorosamente o **Doc 02**.

ESCOPO EXATO DE ARQUIVOS:
1. Crie `core/domain/PaymentCalculator.js`:
   - Validação e cálculo 100% em centavos inteiros para `CASH`, `PIX`, `DEBIT_CARD`, `CREDIT_CARD` (com `installments <= max_credit_installments` e divisão exata sem perda de centavo) e pagamentos híbridos (`CASH` + `DEBIT_CARD`/`CREDIT_CARD` ou combinações válidas).
   - Suporte a `amount_cents: 'REMAINDER'` em 1 split, cálculo de `change_due_cents = cash_tendered_cents - cashSplit.amount_cents`, erros `INSUFFICIENT_CASH_FOR_TOTAL`, `INSTALLMENTS_EXCEED_LIMIT`, `PAYMENT_SUM_MISMATCH`, `INVALID_PAYMENT_SPLITS`, e retorno de `allowedWhitelistCents`.
2. Crie `core/domain/StoreHoursService.js`:
   - Avaliação em `America/Sao_Paulo` combinando `manual_closed_override` + `working_hours.weekly` (e legado), calculando `isOpen`, `closesAt`, `nextOpenLabel` (varrendo até 7 dias) e `warningText` padronizado, **nunca** bloqueando atendimento 24h.
3. Crie `core/domain/StorefrontService.js`:
   - Orquestração de config (com blacklist `RESERVED_SLUGS` e validação de regex), categorias, cache LRU em RAM (`max 100` lojas, `ETag` SHA-256 curto) para catálogo público, método `invalidatePartnerCache(partnerId)`, resolução automática de WhatsApp (`whatsappOverride` -> sessão Baileys conectada -> `phone`) e dashboard agregado.
4. Evolua `core/domain/CatalogService.js`:
   - Valide `promoPriceCents > 0 && promoPriceCents < priceCents` (`INVALID_PROMO_PRICE`).
   - **Mantenha literal** `CatalogService.formatContextLine(item)` (exigido por `layer2_domain.test.js`) e adicione `CatalogService.formatAgentCatalogLine(item)` incluindo `[#shortCode]`, oferta ativa e `[ESGOTADO]`.
5. Evolua `core/domain/OrderService.js`:
   - Adicione `quoteOrder({ partnerId, items, paymentSplits })` (leitura pura autorizativa aceitando `item_id` ou `short_code`).
   - Em `createOrder`, mantenha `strictCheckout = false` por default (retrocompatibilidade total dos 72 testes); quando `strictCheckout === true`, execute o portão `MISSING_CHECKOUT_FIELDS` devolvendo TODAS as pendências de uma vez + `totalCents` + `allowedWhitelistCents`.
   - Use `effective_price_cents`, valide `manual_sold_out !== 1` (`409 ITEM_SOLD_OUT`), calcule `paymentSplits` via `PaymentCalculator`, grave `after_hours_flag`/`next_open_label` via `StoreHoursService`, `subtotal_cents`, `delivery_fee_cents = 0`, `origin` e chame `onStockMutated(partnerId)` pós-commit.
6. Evolua `core/domain/BookingService.js` para usar `effective_price_cents` no snapshot de agendamento (mantendo 100% da lógica de `resolveWorkingWindow` e Elo 1).
7. Evolua `core/domain/PdfService.js` (`buildOrdersPdf` e `buildReceiptPdf`) imprimindo modalidade, endereço, pagamento/parcelas/híbrido, troco, origem, telefone, observações e aviso fora de horário em **ASCII puro** (`0x20`–`0x7E`, zero emojis).
8. Evolua `core/ai/AgentEngine.js` (SEM tocar em `core/prompts/pme_base.v1.md`):
   - Injete URL oficial da vitrine em `[CATÁLOGO OFICIAL]` (quando `published === 1`), `[REGRAS DE CHECKOUT & PAGAMENTO]` e `[CONTEXTO DE ORIGEM DA CONVERSA]` (detectando `STOREFRONT_DIRECT` vs. `WHATSAPP_ASSISTED_STOREFRONT` vs. `WHATSAPP_DIRECT` a partir de `rawHistory` da tabela `messages` + persistência em `customers.facts_json.last_order_origin`).
   - Adicione a tool `quote_order` e estenda `create_order` com `delivery_type`, `address`, `payment_splits`, `notes` e `short_code` nos itens (mantendo `/SOMENTE após o cliente confirmar explicitamente/i` na descrição e `strictCheckout: true`).
   - Garanta resposta perguntando pendências no mesmo turno sob `MISSING_CHECKOUT_FIELDS` (incluindo fallback determinístico caso o loop de tools se esgote).
9. Evolua `core/ai/AtomicOutputGuard.js`:
   - Estenda `collectAllowedCents` para aceitar `promo_price_cents`, `effective_price_cents` e `allowedWhitelistCents` vindos de `quote_order`/`create_order` (inclusive em erro `MISSING_CHECKOUT_FIELDS`), além de splits, parcelas e troco.
   - Expanda `formatDeterministicReceipt` com modalidade, endereço + nota de taxa de entrega a combinar (se entrega), pagamento detalhado/híbrido, troco, Chave Pix do SQLite (se split PIX), observações e aviso de expediente (se `after_hours_flag === 1`), preservando as linhas originais validadas em `layer3`.
10. Em `core/messaging/SessionManager.js`:
    - Enriqueça `listSessionsWithStatus()` com `phoneNumber` (sem expor `jid`) e adicione `getConnectedPhoneForPartner(partnerId)`.

CRITÉRIO DE SAÍDA:
Execute `npm run verify` e garanta `exit code 0` com 72/72 testes verdes e `PromptPin` intacto.
```

## **4.3 Prompt — Onda 3 (Gateway Público/Privado, Mídia Multi-Tenant, Open Graph & Boot)**

```
### REGRAS DE BUILD & INVIOLÁVEIS (LEITURA OBRIGATÓRIA ANTES DE QUALQUER ALTERAÇÃO)
- **Repositório e Workspace de Trabalho:** Opere exclusivamente no novo repositório criado a partir de `Vnext Autonmax - sem grupos whatsapp` (Camadas 1–8).
- **Pasta Doadora Embarcada (`./catalogo-casa-do-chocolate/`):** A pasta doadora está embarcada na raiz do workspace em modo **ESTRITAMENTE SOMENTE LEITURA**. NUNCA edite, mova, apague nem faça `require()`/`import` apontando para ela.
- **Intocabilidade do PromptPin:** NUNCA altere 1 byte de `core/prompts/pme_base.v1.md` (SHA-256 `f63c0d56c7f136c0d2f311383d12d67fdfb5f8cb86e3e3287e9b5f85df2ed00a` obrigatório). Nunca use nenhum dos 9 `FORBIDDEN_PATTERNS` em blocos dinâmicos.
- **Zero Novas Dependências:** Não adicione pacotes ao `package.json` (mantenha apenas `@whiskeysockets/baileys`, `link-preview-js` e `qrcode`; use módulos nativos do Node.js 24+ CommonJS).
- **Auditoria Estática de Fronteiras (`scripts/verify.js`):**
  - ZERO SQL bruto fora de `core/storage/repositories/` e `core/storage/migrations/`.
  - ZERO cores hex hardcoded (`#[0-9a-fA-F]{3,8}`), ZERO `font-family` fora de `var(--...)` e ZERO referências diretas a `@capacitor/`, `indexedDB` ou `localStorage` em `app-web/src/views/` e `app-web/src/components/`.
- **Centavos Inteiros & Multi-Tenant Estrito:** Toda moeda em `INTEGER` (`*_cents`); toda tabela/query/cache/mídia escopada por `partner_id`.
- **Orçamento 512 MB RAM & Lifecycle Limpo:** Todo `setInterval`/`setTimeout` deve chamar `.unref()` e ser limpo no `LifecycleManager`; todo cache em RAM deve ter teto rígido.
- **Validação Obrigatória:** Ao fim da onda, execute `npm run verify` e confirme `exit code 0` (PromptPin OK + Static Boundary Audit OK + Web Build OK + 100% dos testes verdes, sem handles/timers pendentes).
- **Git:** NÃO execute `git commit` nem `git push` — deixe tudo pronto e validado para revisão humana.

CONSULTA OBRIGATÓRIA NA PASTA DOADORA (SOMENTE LEITURA):
- Abra e leia `./catalogo-casa-do-chocolate/src/media.js` para observar como a mídia legada tratava uploads e tipos MIME.
- Abra e leia `./catalogo-casa-do-chocolate/src/routes/public.js` e `./catalogo-casa-do-chocolate/src/routes/admin.js` para analisar a rota pública do catálogo e os contratos da API de admin (incluindo `PATCH /sold-out` e validação de `settings`).

SUA TAREFA ATUAL: Executar a **ONDA 3 — Gateway REST (Público & Privado), Mídia Isolada, Open Graph, Rate Limit & Boot (Camada 5)** seguindo rigorosamente os **Docs 01 e 03**.

ESCOPO EXATO DE ARQUIVOS:
1. Crie `core/gateway/MediaStorageService.js`:
   - Armazenamento isolado em `<MEDIA_DIR>/<sanitizedPartnerId>/{products,cover,logo}/<filename>`, validação de magic bytes (WebP, PNG, JPEG; SVG apenas em `logo`), limite de `2 MiB` decodificado, streaming via `fs.createReadStream`, anti-path-traversal (`403`), `CSP: sandbox; default-src 'none'; style-src 'unsafe-inline'` em SVG, remoção segura de arquivos substituídos e coleta de órfãos (> 24h) com timer `.unref()`.
2. Crie `core/gateway/middlewares/PublicRateLimiter.js`:
   - Limite por IP configurável (`STOREFRONT_RATE_LIMIT_PER_MIN=120` e `STOREFRONT_MEDIA_RATE_LIMIT_PER_MIN=300`), `Map` com teto rígido de `2.000` entradas, `429 RATE_LIMIT_EXCEEDED` + `Retry-After` e timer de limpeza `.unref()`.
3. Crie `core/gateway/routes/PublicStorefrontRoutes.js` (todas `exempt: true`, somente `GET`/`HEAD` + `PublicRateLimiter`):
   - `GET /loja/:slug` (HTML de `storefront-web/index.html` com Open Graph escapado contra XSS e `window.__STOREFRONT_BOOT__`; `404` se inexistente ou `published !== 1`);
   - `GET /storefront/:assetPath` (estáticos de `storefront-web/` com proteção anti-path-traversal);
   - `GET /api/v1/public/store/:slug/config` (projeção pública sanitizada + `storeHours` + resolução automática/override de WhatsApp);
   - `GET /api/v1/public/store/:slug/catalog` (snapshot em RAM + `ETag` + `304 Not Modified`, sem vazar `stock_quantity` nem dados internos);
   - `GET /media/:partnerId/:subdir/:filename` (streaming via `MediaStorageService`).
4. Crie `core/gateway/routes/StorefrontRoutes.js` (autenticadas + `canAccessPartner`):
   - `GET/PUT /api/v1/partners/:partnerId/storefront/config`
   - `GET /api/v1/partners/:partnerId/storefront/dashboard`
   - `GET/POST/PUT/DELETE /api/v1/partners/:partnerId/storefront/categories(/:categoryId)`
   - `POST /api/v1/partners/:partnerId/storefront/media/upload` (`isUpload: true`, limite 4 MiB JSON)
   - `DELETE /api/v1/partners/:partnerId/storefront/media/:kind` (`cover` | `logo`)
5. Atualize `core/gateway/routes/CatalogRoutes.js` (novos campos, remoção segura de foto antiga pós-commit, invalidação de cache e nova rota `PATCH /api/v1/partners/:partnerId/catalog/:itemId/sold-out`), `core/gateway/routes/OrderRoutes.js` (novos campos em GET/POST + SSE), `core/gateway/routes/AuthRoutes.js` (chamar `storefrontRepository.ensureConfig` no registro) e `core/gateway/middlewares/AuthMiddleware.js` / `core/gateway/Server.js` (garantindo que rotas da vitrine casem antes de `_tryServeStatic` e que `PATCH` seja suportado em `CorsMiddleware` e `readJsonBody`).
6. Atualize `bin/start.js` (injeção de todos os novos serviços e registro de cleanup no `LifecycleManager`), `.env.example`, `render.starter.yaml` e `render.free.yaml` (`MEDIA_DIR`, `PUBLIC_BASE_URL`, `STOREFRONT_RATE_LIMIT_PER_MIN`).

CRITÉRIO DE SAÍDA:
Execute `npm run verify` e garanta `exit code 0` com 72/72 testes verdes e zero vazamento de timers.
```

## **4.4 Prompt — Onda 4 (UI Dual: `storefront-web/` Fiel \+ Painel PME Glassmorphism & PWA)**

```
### REGRAS DE BUILD & INVIOLÁVEIS (LEITURA OBRIGATÓRIA ANTES DE QUALQUER ALTERAÇÃO)
- **Repositório e Workspace de Trabalho:** Opere exclusivamente no novo repositório criado a partir de `Vnext Autonmax - sem grupos whatsapp` (Camadas 1–8).
- **Pasta Doadora Embarcada (`./catalogo-casa-do-chocolate/`):** A pasta doadora está embarcada na raiz do workspace em modo **ESTRITAMENTE SOMENTE LEITURA**. NUNCA edite, mova, apague nem faça `require()`/`import` apontando para ela.
- **Intocabilidade do PromptPin:** NUNCA altere 1 byte de `core/prompts/pme_base.v1.md` (SHA-256 `f63c0d56c7f136c0d2f311383d12d67fdfb5f8cb86e3e3287e9b5f85df2ed00a` obrigatório). Nunca use nenhum dos 9 `FORBIDDEN_PATTERNS` em blocos dinâmicos.
- **Zero Novas Dependências:** Não adicione pacotes ao `package.json` (mantenha apenas `@whiskeysockets/baileys`, `link-preview-js` e `qrcode`; use módulos nativos do Node.js 24+ CommonJS).
- **Auditoria Estática de Fronteiras (`scripts/verify.js`):**
  - ZERO SQL bruto fora de `core/storage/repositories/` e `core/storage/migrations/`.
  - ZERO cores hex hardcoded (`#[0-9a-fA-F]{3,8}`), ZERO `font-family` fora de `var(--...)` e ZERO referências diretas a `@capacitor/`, `indexedDB` ou `localStorage` em `app-web/src/views/` e `app-web/src/components/`.
- **Centavos Inteiros & Multi-Tenant Estrito:** Toda moeda em `INTEGER` (`*_cents`); toda tabela/query/cache/mídia escopada por `partner_id`.
- **Orçamento 512 MB RAM & Lifecycle Limpo:** Todo `setInterval`/`setTimeout` deve chamar `.unref()` e ser limpo no `LifecycleManager`; todo cache em RAM deve ter teto rígido.
- **Validação Obrigatória:** Ao fim da onda, execute `npm run verify` e confirme `exit code 0` (PromptPin OK + Static Boundary Audit OK + Web Build OK + 100% dos testes verdes, sem handles/timers pendentes).
- **Git:** NÃO execute `git commit` nem `git push` — deixe tudo pronto e validado para revisão humana.

CONSULTA OBRIGATÓRIA NA PASTA DOADORA (SOMENTE LEITURA):
- Transplante fiel da Vitrine Pública: Abra e leia `./catalogo-casa-do-chocolate/public/index.html`, `./catalogo-casa-do-chocolate/public/css/store.css` e `./catalogo-casa-do-chocolate/public/js/store.js` para copiar 100% da estrutura, classes, regras visuais e comportamentos para `storefront-web/`.
- Referência Estrutural do Painel: Abra e leia `./catalogo-casa-do-chocolate/public/js/admin.js` e `./catalogo-casa-do-chocolate/public/css/admin.css` para servir de base visual ao desenhar o Catálogo Unificado e as abas de Categorias/Loja no Painel PME em Glassmorphism (`app-web/src/views/`).

SUA TAREFA ATUAL: Executar a **ONDA 4 — Interface Dual (`storefront-web/` 100% Fiel + Painel PME Glassmorphism), PWA & Auditoria Estática (Camada 6)** seguindo rigorosamente o **Doc 04**.

REFERÊNCIA SOMENTE LEITURA: Consulte `./catalogo-casa-do-chocolate/public/{index.html,css/store.css,js/store.js}` para copiar fielmente o design, layout, cores e micro-interações da vitrine pública.

ESCOPO EXATO DE ARQUIVOS:
1. Crie `storefront-web/index.html`, `storefront-web/css/store.css` e `storefront-web/js/store.js`:
   - Preserve 100% do visual original da Casa do Chocolate (`store.css`, header sticky, hero com capa, chips de categoria, filtros, product-card, lightbox, modal Fale Conosco e drawer do carrinho).
   - Adapte para multi-tenant usando `window.__STOREFRONT_BOOT__`, `localStorage` escopado por `slug` (`autonmax_sf_cart_v1:<slug>` e `autonmax_sf_meta_v1:<slug>`), revalidação do `/catalog` via `If-None-Match` (`ETag` / `304`), selo Aberta/Fechada + aviso não-bloqueante 24h fora do expediente, suporte completo a cards de `SERVICE` (selo de duração + botão direto `Agendar pelo WhatsApp` + filtro de tipo em lojas híbridas), e template `wa.me` com `storeEmoji` configurável e `[#shortCode]`.
2. Evolua `app-web/` mantendo 100% das **7 Invariantes Puras** (zero hex, zero font-family fixo, zero `localStorage`/`indexedDB`/`@capacitor` em `views/` e `components/`):
   - Em `app-web/src/ports/EnvironmentPorts.js`: adicione `compressImage(file, { maxWidth, maxHeight, quality })` gerando WebP client-side (fallback JPEG).
   - Em `app-web/src/components/Icons.js`: adicione ícones SVG inline (`globe`, `external-link`, `copy`, `tag`, `credit-card`, `image`, `percent`).
   - Em `app-web/src/theme/tokens.css`: adicione classes utilitárias Glassmorphism para o catálogo rico, dashboard da vitrine, badges de origem/pagamento/troco/expediente e editor de horários semanal (mobile-first, touch targets >= 44x44px).
   - Evolua `app-web/src/views/CatalogView.js` como **Catálogo Unificado** (estrutura visual rica com foto, `#shortCode`, categoria, oferta/preço promocional, `SKU`, `brand`, controle de estoque ilimitado vs. controlado, botão rápido `Esgotar/Disponibilizar`, botão remover foto e suporte integral a `SERVICE` com `durationMinutes`), exportando também método/helper reutilizável para renderizar dentro do `StorefrontView.js`.
   - Crie `app-web/src/views/StorefrontView.js` com as 4 sub-abas do Doc 04 Seção 2.3 (Visão Geral/KPIs/Link/QR/Feriado/Publicar, Catálogo Unificado, Categorias CRUD, e Aparência/WhatsApp Automático+Override/Chave Pix/Parcelas Máximas).
   - Evolua `app-web/src/views/OrdersView.js` exibindo modalidade, endereço, pagamento detalhado (simples, parcelado, híbrido), troco, origem, badge fora do expediente, telefone e observações.
   - Evolua `app-web/src/views/DashboardView.js` adicionando editor estruturado de `working_hours.weekly` e atalho para a Vitrine, **preservando intactos os literais `PDFs X/5 & Imagens Y/10` e `data-pme-save-feedback="true"`** (exigidos por `layer5`).
   - Atualize `app-web/src/shell/AppShell.js`, `app-web/src/config/FrontendInitConfig.js` e `app-web/src/bootstrap.js` (conectando todas as rotas novas, upload WebP somente ao salvar, QR Code da vitrine e sincronização entre os dois dashboards do catálogo).
3. Atualize `app-web/sw.js` adicionando bypass explícito para `/loja/`, `/loja`, `/storefront/` e `/media/`.
4. Atualize `scripts/verify.js` (checando presença de `storefront-web/` e bypass no `sw.js`) e `tests/layer6_offline_deploy.test.js` (linha 309: `11` arquivos = 7 views + 4 components).

CRITÉRIO DE SAÍDA:
Execute `npm run verify` e garanta `exit code 0` com 72/72 testes verdes, Static Boundary Audit 100% limpo e Web Build OK.
```

## **4.5 Prompt — Onda 5 (Suíte Ofensiva Layer 9 — 16 Testes, Sync Android & Certificação 88/88)**

```
### REGRAS DE BUILD & INVIOLÁVEIS (LEITURA OBRIGATÓRIA ANTES DE QUALQUER ALTERAÇÃO)
- **Repositório e Workspace de Trabalho:** Opere exclusivamente no novo repositório criado a partir de `Vnext Autonmax - sem grupos whatsapp` (Camadas 1–8).
- **Pasta Doadora Embarcada (`./catalogo-casa-do-chocolate/`):** A pasta doadora está embarcada na raiz do workspace em modo **ESTRITAMENTE SOMENTE LEITURA**. NUNCA edite, mova, apague nem faça `require()`/`import` apontando para ela.
- **Intocabilidade do PromptPin:** NUNCA altere 1 byte de `core/prompts/pme_base.v1.md` (SHA-256 `f63c0d56c7f136c0d2f311383d12d67fdfb5f8cb86e3e3287e9b5f85df2ed00a` obrigatório). Nunca use nenhum dos 9 `FORBIDDEN_PATTERNS` em blocos dinâmicos.
- **Zero Novas Dependências:** Não adicione pacotes ao `package.json` (mantenha apenas `@whiskeysockets/baileys`, `link-preview-js` e `qrcode`; use módulos nativos do Node.js 24+ CommonJS).
- **Auditoria Estática de Fronteiras (`scripts/verify.js`):**
  - ZERO SQL bruto fora de `core/storage/repositories/` e `core/storage/migrations/`.
  - ZERO cores hex hardcoded (`#[0-9a-fA-F]{3,8}`), ZERO `font-family` fora de `var(--...)` e ZERO referências diretas a `@capacitor/`, `indexedDB` ou `localStorage` em `app-web/src/views/` e `app-web/src/components/`.
- **Centavos Inteiros & Multi-Tenant Estrito:** Toda moeda em `INTEGER` (`*_cents`); toda tabela/query/cache/mídia escopada por `partner_id`.
- **Orçamento 512 MB RAM & Lifecycle Limpo:** Todo `setInterval`/`setTimeout` deve chamar `.unref()` e ser limpo no `LifecycleManager`; todo cache em RAM deve ter teto rígido.
- **Validação Obrigatória:** Ao fim da onda, execute `npm run verify` e confirme `exit code 0` (PromptPin OK + Static Boundary Audit OK + Web Build OK + 100% dos testes verdes, sem handles/timers pendentes).
- **Git:** NÃO execute `git commit` nem `git push` — deixe tudo pronto e validado para revisão humana.

CONSULTA OBRIGATÓRIA NA PASTA DOADORA (SOMENTE LEITURA):
- Verificação de Autonomia: Certifique-se de que nenhum código em `core/`, `app-web/` ou `storefront-web/` possui qualquer `require()` ou `import` apontando para `./catalogo-casa-do-chocolate/`.

SUA TAREFA ATUAL: Executar a **ONDA 5 — Suíte Ofensiva Layer 9 (16 Testes Reais em SQLite WAL), Sync Android & Certificação Final (88/88)** seguindo rigorosamente a Seção 2 do **Doc 05**.

ESCOPO EXATO DE ARQUIVOS:
1. Crie `tests/layer9_storefront_checkout.test.js` usando `node:test` e `node:assert/strict`, rodando contra SQLite WAL real em disco (diretório temporário limpo no `after` + `LifecycleManager.shutdown()`), implementando rigorosamente **todos os 16 cenários obrigatórios** especificados na Seção 2 do Doc 05:
   1. Migration `005`, backfill, `short_code`, `RESERVED_SLUGS` (`400`) e `SLUG_ALREADY_TAKEN` (`409`).
   2. `/loja/:slug` com Open Graph escapado contra XSS, `/catalog` com `ETag`/`304`, invalidação imediata pós-edição e `404` quando `published = 0`.
   3. Zero vazamento de campos privados em rotas públicas + `PublicRateLimiter` (`429` + `Retry-After`).
   4. `MediaStorageService`: isolamento por `partnerId`, magic bytes, path traversal (`403`), `CSP sandbox` em SVG e remoção de arquivo antigo.
   5. Anti-fraude de preço adulterado no `wa.me` + `promo_price_cents` autorizativo + preservação de `version_hash` em `items_json`.
   6. Recusa atômica `MISSING_CHECKOUT_FIELDS` listando todas as pendências + pergunta no mesmo turno + fallback determinístico.
   7. `DELIVERY` exigindo endereço + `delivery_fee_cents = 0` + nota de frete a combinar vs. `PICKUP` sem endereço.
   8. Pagamento em dinheiro com troco exato em centavos + `400 INSUFFICIENT_CASH_FOR_TOTAL`.
   9. Crédito parcelado com trava `max_credit_installments` (`400 INSTALLMENTS_EXCEED_LIMIT`) + soma exata de parcelas + Chave Pix do SQLite no recibo.
   10. Pagamento híbrido (`CREDIT_CARD` parcelado + `CASH` com troco) com whitelist do Elo 3 validada (e bloqueio de valor alucinado fora dos splits).
   11. Injeção do link da vitrine no `AgentEngine` + detecção determinística de origem (`STOREFRONT_DIRECT`, `WHATSAPP_ASSISTED_STOREFRONT`, `WHATSAPP_DIRECT`) via tabela `messages`.
   12. `SERVICE` na vitrine pública (`hasServices`, `durationMinutes`) + Elo 1 impedindo `SERVICE` em `create_order` + `BookingService` aplicando `promo_price_cents`.
   13. `StoreHoursService` (`weekly` + `manual_closed_override`) reportando `isOpen = false` sem travar atendimento 24h + `after_hours_flag = 1` + aviso no recibo.
   14. Concorrência TOCTOU: 20 pedidos simultâneos em estoque `2` (`2x201` + `18x409`) + bloqueio imediato de `manual_sold_out = 1` (`409 ITEM_SOLD_OUT`) com invalidação de cache.
   15. `PdfService` ASCII puro imprimindo todos os novos campos sem `?` + `GET .../storefront/dashboard` agregado + matriz hostil multi-tenant (`403`/`404`).
   16. Bypass de `app-web/sw.js` (`/loja/`, `/storefront/`, `/media/`), ausência de `storefront-web/` em `app-web/dist/`, `phoneNumber` em `GET /api/v1/channels/sessions` e checagem de zero referências em runtime à pasta doadora `catalogo-casa-do-chocolate/`.
2. Registre `tests/layer9_storefront_checkout.test.js` em `scripts/verify.js` (`runContractTestSuite`) e no script `"test"` do `package.json`.
3. Execute `node scripts/sync_android.js` (validando espelhamento limpo para `android/app/src/main/assets/public` sem incluir `storefront-web/` e sem alterar keystores).
4. Execute `npm run verify` e confirme:
   - `[verify 1/4]` PromptPin OK (`f63c0d56c7f136c0...`)
   - `[verify 2/4]` Static Boundary Audit OK
   - `[verify 3/4]` Web Build OK
   - `[verify 4/4]` **88/88 testes passando em 9 suítes (`exit code 0`)**, zero handles/timers pendentes e benchmark multi-tenant `< 512 MB` preservado.

Entregue o relatório final com a saída completa de `sync_android.js` e `npm run verify`.
```

# **5\. Desacoplamento Limpo Pós-Onda 5 (Antes do Commit/Deploy Final)**

Após a conclusão bem-sucedida da Onda 5 e certificação dos 88 testes aprovados, execute este procedimento final para garantir que o projeto está 100% autônomo e pronto para ser commitado e implantado no Render Starter:

1. 1\. Certificação de Suíte Verde: Confirme que npm run verify reporta 88/88 testes verdes em 9 suítes (exit code 0).  
2. 2\. Homologação Visual e Transacional: Abra /loja/:slug no navegador e compare lado a lado com a vitrine original da Casa do Chocolate. Realize um pedido de teste no WhatsApp real para validar a montagem do carrinho e a resposta determinística do backend.  
3. 3\. Remoção Física da Pasta Doadora Temporária: Apague completamente a pasta temporária ./catalogo-casa-do-chocolate/ da raiz da sua pasta de trabalho.  
4. 4\. Verificação de Autonomia Total: Execute npm run verify uma última vez. O comando DEVE retornar exit code 0 com 88/88 testes passando, provando que nenhuma dependência ou importação em runtime ficou vinculada à pasta doadora.  
5. 5\. Commit Final de Produção: Execute git status para confirmar que a árvore de trabalho está limpa (sem resíduos do doador) e realize o git commit final para disponibilizar o build para produção.