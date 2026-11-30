# **AUTONMAX Storefront vNext — 01\. Arquitetura da Fusão, Runtime Único, Mídia Multi-Tenant & Schema SQLite (Migration 005\)**

**Versão:** 1.0 (Especificação Oficial de Fusão)  
Base de Origem: autonmax-vnext@4.0.0-vnext (Baseline Camadas 1–8, Migrations 001–004, 72 testes verdes) \+ transplante cirúrgico da vitrine catalogo-casa-do-chocolate  
Runtime Alvo: Node.js \>= 24.0.0 (CommonJS), node:http, node:sqlite (DatabaseSync WAL), 3 dependências externas (@whiskeysockets/baileys, link-preview-js, qrcode), orçamento estrito de 512 MB RAM (Render Starter \+ disco persistente /var/data de 2 GB)  
Documentos Relacionados: Doc 02 (Checkout Determinístico & Trava Atômica), Doc 03 (Contratos REST, Mídia & Segurança), Doc 04 (UI/UX Dual, PWA & Android), Doc 05 (Ondas de Build, Suíte Layer 9 & Prompts Prontos)

# **1\. Visão Macro da Fusão & Princípios Arquiteturais Invioláveis**

Este projeto funde o motor transacional multi-tenant de atendimento autônomo 1:1 no WhatsApp (AUTONMAX vNext Baseline Camadas 1–8) com a vitrine digital aberta sem cadastro (Casa do Chocolate), criando uma plataforma unificada onde:

1. O consumidor navega pelo link aberto `/loja/:slug` **sem login, sem senha e sem cadastro**, monta o carrinho no navegador (ou seleciona um serviço) e dispara o pedido/agendamento direto para o WhatsApp da loja via `wa.me`.  
2. A rastreabilidade transacional nasce exclusivamente no WhatsApp, onde o **MAX** (com a Trava Atômica em 3 Elos) valida preços reais direto do SQLite, coleta deterministicamente entrega/retirada, endereço completo, forma de pagamento (dinheiro, Pix, débito, crédito parcelado ou híbrido dinheiro \+ cartão) e troco exato em centavos, executando baixa atômica de estoque em `BEGIN IMMEDIATE`.  
3. O lojista gerencia **um único catálogo canônico** (`catalog_items`) acessível a partir de dois dashboards dentro da mesma aplicação PME (aba de Catálogo e Dashboard dedicado da Vitrine), preservando tanto `PRODUCT` quanto `SERVICE`.

## **1.1 Estratégia de Construção: Híbrido com Pasta Doadora Embarcada (Somente Leitura)**

* **Pasta Base (Clone Limpo):** O novo diretório de trabalho (ex.: `autonmax-storefront-vnext/`) nasce a partir de uma cópia limpa da pasta original **Vnext Autonmax \- sem grupos whatsapp** (Baseline Camadas 1–8, `72/72` testes verdes no minuto zero), mantendo a pasta original 100% intocada como backup.  
* **Pasta Doadora Embarcada para Consulta Direta (`./catalogo-casa-do-chocolate/`):** Como agentes de código na IDE operam dentro da sandbox do workspace aberto, uma cópia da pasta **catalogo-casa-do-chocolate** deve ser colocada diretamente na raiz do novo workspace (`./catalogo-casa-do-chocolate/`) em modo estritamente **SOMENTE LEITURA** durante as Ondas 1 a 5\. Isso permite que o agente leia fielmente o HTML, CSS (`store.css`), JS (`store.js`), `media.js`, `db.js` e `admin.js` sem depender de memória ou acesso fora do workspace.  
* **4 Travas de Blindagem da Pasta Doadora (Zero Contaminação de Runtime ou Git):**  
  * **`.gitignore`:** Adicionar `catalogo-casa-do-chocolate/` imediatamente ao `.gitignore` da raiz do novo workspace (no mesmo padrão já usado para `max_atendente_certificado area de trabalho/`), impedindo qualquer commit acidental.  
  * **Zero Imports Cruzados:** É estritamente proibido qualquer `require()` ou `import` apontando para `./catalogo-casa-do-chocolate/`. Todo código aproveitado deve ser transplantado, convertido para CommonJS/multi-tenant e salvo nos diretórios canônicos (`core/`, `storefront-web/`, `app-web/`).  
  * **Isolamento de Build & Verificação:**`scripts/build_web.js`, `scripts/sync_android.js` e `scripts/verify.js` nunca empacotam nem importam arquivos de `./catalogo-casa-do-chocolate/`.  
  * **Desacoplamento Pós-Onda 5:** Assim que a Onda 5 fechar com `npm run verify` (`88/88` testes verdes) e o visual de `/loja/:slug` for homologado, a pasta temporária `./catalogo-casa-do-chocolate/` é removida da raiz do novo projeto antes do commit/deploy final.  
* **Normalização do Transplante:** A vitrine original da pasta `catalogo-casa-do-chocolate` (ESM, single-tenant, preços `REAL`) é transplantada e normalizada para o padrão do vNext (CommonJS, multi-tenant por `partner_id`, centavos inteiros `INTEGER`, SQL restrito a `core/storage/repositories/` e `core/storage/migrations/`).

## **1.2 As 8 Invariantes Invioláveis do Sistema Fundido**

1. **Intocabilidade do PromptPin:** `core/prompts/pme_base.v1.md` permanece 100% intocado (`SHA-256 = f63c0d56c7f136c0d2f311383d12d67fdfb5f8cb86e3e3287e9b5f85df2ed00a`). Todas as instruções de vitrine, checkout determinístico e horário entram exclusivamente nos blocos dinâmicos de `AgentEngine.buildContext()` e nos contratos de domínio.  
2. **Zero Novas Dependências Externas:** `package.json` mantém estritamente `@whiskeysockets/baileys`, `link-preview-js` e `qrcode`. Proibidos `express`, `fastify`, `sharp`, `multer`, `better-sqlite3`, `sqlite3`, `puppeteer` ou SDKs de LLM.  
3. **Isolamento Estrito de Camadas (`scripts/verify.js`):**  
   * Zero SQL bruto fora de `core/storage/repositories/` e `core/storage/migrations/`.  
   * Zero cores hex hardcoded, zero `font-family` fixo e zero referências diretas a `@capacitor/`, `indexedDB` ou `localStorage` em `app-web/src/views/` e `app-web/src/components/`.  
4. **Isolamento Multi-Tenant Total (Zero IDOR):** Toda tabela, consulta SQL, cache em RAM, pasta de mídia em disco e rota REST privada exige escopo explícito por `partner_id`.  
5. **100% Centavos Inteiros (`INTEGER`):** Todo preço base, preço promocional, subtotal, frete futuro, split de pagamento, parcela, cédula e troco é armazenado e calculated em inteiros (`*_cents`), eliminando erros de ponto flutuante IEEE-754.  
6. **Zero Escrita na Vitrine Pública (Zero TOCTOU por Design):** Visitar `/loja/:slug`, buscar produtos e manipular o carrinho executam **0 escritas no SQLite**. Toda disputa de concorrência por estoque ocorre exclusivamente no `OrderService` sob `BEGIN IMMEDIATE`.  
7. **Orçamento de 512 MB RAM & Lifecycle Limpo:** `NODE_OPTIONS=--max-old-space-size=384`, todos os timers com `.unref()`, todos os caches em RAM com teto rígido (eviction) e encerramento coordenado em LIFO pelo `LifecycleManager` sem `process.exit()`.  
8. **Retrocompatibilidade Total da Baseline:** As 8 suítes existentes (72 testes) permanecem 100% verdes (com atualização controlada apenas das asserções literais de versão de migration em `layer1` e contagem de arquivos de views em `layer6`), acrescidas da nova suíte ofensiva `layer9_storefront_checkout.test.js`.

# **2\. Topologia de Runtime Único (Render Starter — 512 MB RAM / 2 GB Disco)**

## **2.1 Por que 1 Único Runtime Modularizado**

No Render Starter, um Persistent Disk (`/var/data`) só pode ser montado em **1 Web Service**. Um único processo Node.js 24 oferece:

* Acesso local direto ao SQLite WAL (latência \< 1 ms, sem serialização de rede nem banco pago externo);  
* Compartilhamento instantâneo de estado entre mutação no Painel PME e invalidação do cache da Vitrine Pública;  
* Pico de memória consolidado muito abaixo do teto de 512 MB.

## **2.2 Segregação Estática Dual Dentro do Mesmo Servidor (`Server.js`)**

O mesmo processo Server.js entrega dois front-ends estáticos fisicamente separados:

| Diretório | Rotas Servidas | Identidade Visual | Vai no APK Android (sync\_android.js)? | Auditado pelas 7 Invariantes (verify.js)? | Interceptado pelo app-web/sw.js? |
| :---- | :---- | :---- | :---- | :---- | :---- |
| `app-web/dist/` | `/`, `/index.html`, `/app.bundle.js`, `/src/*`, `/assets/*`, `/manifest.webmanifest`, `/sw.js` | Dark Cyber Neon / Glassmorphism (`tokens.css`) | **Sim** (mantém APK leve \~1,4 MB) | **Sim** (100% rígido) | **Sim** (PWA offline do lojista) |
| `storefront-web/` | `/loja/:slug`, `/storefront/css/*`, `/storefront/js/*` | **100% fiel ao original da Casa do Chocolate** (`store.css`) | **Não** (vitrine pública do consumidor final) | **Não** (liberdade de CSS próprio e `localStorage` guest por slug) | **Não** (bypass explícito obrigatório no `sw.js`) |

## **2.3 Orçamento de Memória RAM (Teto 512 MB / Heap 384 MB)**

| Componente em RAM | Consumo Estimado | Trava de Segurança |
| :---- | :---- | :---- |
| Núcleo vNext Baseline (20 tenants, Baileys, SQLite WAL, 900 msgs — medido em Layer 7\) | \~197 MB RSS pico | Limites já auditados no `WhatsAppBaileysAdapter` |
| Cache de Snapshot JSON da Vitrine (`StorefrontCache`) | \~2 a 5 MB (50 lojas × \~60 KB) | Teto rígido de `100` tenants em LRU \+ limite de `512 KB` por snapshot |
| Rate Limiter das Rotas Públicas (`PublicRateLimiter`) | \< 1 MB | Teto rígido de `2.000` entradas (eviction FIFO \+ purge periódica `.unref()`) |
| Buffers de Streaming de Mídia (`/media/*`) | \~2 a 4 MB | Streaming via `fs.createReadStream` (nunca carrega arquivo inteiro em RAM) \+ upload limitado a `2 MiB` após WebP no cliente |
| **Total Estimado de Pico** | **\~210 MB RSS** | **\~300 MB de margem livre** (59% de folga abaixo dos 512 MB) |

## **2.4 Orçamento de Disco Persistente (`/var/data` — `sizeGB: 2`)**

| Diretório em /var/data | Conteúdo | Projeção 24 Meses (1 a 10 PMEs) |
| :---- | :---- | :---- |
| `/var/data/autonmax.db` \+ `-wal`/`-shm` | SQLite transacional | \~450 MB |
| `/var/data/autonmax.db.shadow.bak` | Shadow backup atômico (`SqliteResilienceService`) | \~450 MB |
| `/var/data/sessions/` | Credenciais `baileys_auth` sanitizadas | \~40 MB |
| `/var/data/media/<partnerId>/` | Fotos WebP (\~80–150 KB/foto), capas e logos | \~300 MB (cobre \~2.000 a 3.000 fotos WebP otimizadas) |
| **Folga Operacional & Compactação WAL** | Margem de segurança | **\~760 MB livres** |

*(Nota de escala a custo R\$ 0: ativar Cloudflare Free na frente do domínio entrega cache de borda para `/storefront/*` e `/media/*`, absorvendo \>90% do tráfego de pico em datas como Páscoa ou Dia das Mães antes de atingir o container Render.)*

# **3\. Estratégia de Alta Concorrência Zero-TOCTOU na Vitrine (Custo Zero)**

## **3.1 Separação Física Leitura vs. Escrita**

1. **Vitrine Pública (`GET /loja/:slug`, `GET /api/v1/public/store/:slug/config`, `GET /api/v1/public/store/:slug/catalog`):**  
   * Nenhuma escrita no banco; nenhuma sessão de usuário; carrinho 100% client-side em `localStorage` (`autonmax_sf_cart_v1:<slug>`).  
   * O `StorefrontService` mantém em memória um `Map<partnerId, { payloadJson: string, etag: string, builtAt: number }>` (LRU limitado a `100` lojas).  
   * Requisições enviando `If-None-Match: "<etag>"` recebem `304 Not Modified` com corpo vazio em \< 1 ms (zero leitura SQLite, zero serialização JSON).  
   * **Invalidação Imediata:** qualquer `POST/PUT/DELETE/PATCH` em catálogo, categorias, configuração da vitrine, status manual de pausa/feriado ou baixa de estoque (`decrementStockAtomic` no `OrderService`) chama `storefrontService.invalidatePartnerCache(partnerId)`.  
2. **Fechamento no WhatsApp (`OrderService` \+ `CatalogRepository`):**  
   * Quando múltiplos compradores enviam pedidos simultâneos pelo WhatsApp disputando as últimas unidades de um produto com `track_stock = 1`, o `OrderService` executa dentro de `dbManager.transaction` (`BEGIN IMMEDIATE` com retry automático para `SQLITE_BUSY`):  
     * Revalida `active = 1`, `manual_sold_out = 0` e preço autorizativo direto do SQLite;  
     * Executa `decrementStockAtomic(id, partnerId, qty)` com predicado atômico `WHERE id = ? AND partner_id = ? AND active = 1 AND manual_sold_out = 0 AND track_stock = 1 AND stock_quantity >= ?`;  
     * Se falhar, faz rollback integral e retorna `409 INSUFFICIENT_STOCK` (com `available` exato), sem *overselling*.

# **4\. Arquitetura de Mídia Multi-Tenant (`MEDIA_DIR`)**

## **4.1 Variável de Ambiente & Estrutura em Disco**

* Nova variável: `MEDIA_DIR` (padrão local: `./workspace/media`; no `render.starter.yaml`: `/var/data/media`; no `render.free.yaml`: `./workspace/media`).  
* Estrutura física estritamente isolada por parceiro (usando `DatabaseManager.sanitizeKey(partnerId)` para segurança NTFS/Linux):

```
<MEDIA_DIR>/
└── <sanitizedPartnerId>/
    ├── products/
    │   └── <timestamp>-<randomHex12>.<webp|jpg|png>
    ├── cover/
    │   └── current-<timestamp>.<webp|jpg|png>
    └── logo/
        └── brand-<timestamp>.<webp|jpg|png|svg>
```

* **Por que nomes com `<timestamp>` em `cover` e `logo` (diferente do nome fixo `current.ext` da Casa do Chocolate):**  
  1. Evita colisão entre tenants (isolado por `<sanitizedPartnerId>`).  
  2. Permite `Cache-Control: public, max-age=31536000, immutable` com *cache busting* natural no Cloudflare/navegador sem nunca servir imagem antiga.  
  3. Ao substituir capa/logo ou foto de produto, o arquivo anterior daquele parceiro é removido do disco **somente após** o `COMMIT` no SQLite (prevenindo perda de arquivo se o banco falhar).  
* **Prevenção de Arquivos Órfãos:** Diferente do admin original da Casa do Chocolate (que subia o arquivo no evento `change` antes de salvar o formulário), o Painel PME guarda o Blob WebP comprimido em memória do formulário e envia o upload apenas no clique de **Salvar** (ou vincula o upload em fluxo transacional com rotina leve de limpeza de arquivos órfãos não referenciados em `catalog_items.photo_url` / `storefront_configs.{cover_url,logo_url}` com idade \> 24h).

# **5\. Schema SQLite Completo — Migration `005_storefront_and_checkout.js` (`version: 5`)**

Arquivo: `core/storage/migrations/005_storefront_and_checkout.js`  
Executado automaticamente pelo runner core/storage/migrations/index.js em transação BEGIN IMMEDIATE ... COMMIT. Todas as instruções ALTER TABLE devem ser idempotentes via verificação prévia com PRAGMA table\_info(...) (seguindo exatamente o padrão das migrations `002` e `003`).

## **5.1 Novas Tabelas**

```
-- 1) Configuração da Vitrine & Parâmetros de Checkout por Parceiro (1:1 com partners)
CREATE TABLE IF NOT EXISTS storefront_configs (
  partner_id TEXT PRIMARY KEY REFERENCES partners(id) ON DELETE CASCADE,
  slug TEXT UNIQUE NOT NULL,
  published INTEGER NOT NULL DEFAULT 0 CHECK(published IN (0, 1)),
  title TEXT,
  subtitle TEXT DEFAULT '',
  hero_text TEXT DEFAULT '',
  footer_text TEXT DEFAULT '',
  store_emoji TEXT NOT NULL DEFAULT '🛍️',
  whatsapp_override TEXT DEFAULT NULL,
  phone TEXT DEFAULT '',
  contact_info TEXT DEFAULT '',
  cover_url TEXT DEFAULT NULL,
  logo_url TEXT DEFAULT NULL,
  color_primary TEXT NOT NULL DEFAULT '#4a2511',
  color_accent TEXT NOT NULL DEFAULT '#d97706',
  pix_key TEXT DEFAULT NULL,
  pix_key_type TEXT DEFAULT NULL CHECK(pix_key_type IS NULL OR pix_key_type IN ('CPF', 'CNPJ', 'EMAIL', 'PHONE', 'EVP')),
  max_credit_installments INTEGER NOT NULL DEFAULT 1 CHECK(max_credit_installments >= 1 AND max_credit_installments <= 24),
  manual_closed_override INTEGER NOT NULL DEFAULT 0 CHECK(manual_closed_override IN (0, 1)),
  manual_closed_reason TEXT DEFAULT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_storefront_configs_slug
  ON storefront_configs(slug);

-- 2) Categorias Estruturadas do Catálogo Unificado (Multi-Tenant)
CREATE TABLE IF NOT EXISTS storefront_categories (
  id TEXT PRIMARY KEY,
  partner_id TEXT NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  description TEXT DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0, 1)),
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(partner_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_sf_categories_partner_order
  ON storefront_categories(partner_id, active, sort_order, name);
```

## **5.2 Extensões Idempotentes em `catalog_items`**

```
-- Colunas adicionadas em catalog_items (verificar PRAGMA table_info antes de cada ALTER TABLE):
ALTER TABLE catalog_items ADD COLUMN short_code TEXT DEFAULT NULL;
ALTER TABLE catalog_items ADD COLUMN sku TEXT DEFAULT NULL;
ALTER TABLE catalog_items ADD COLUMN brand TEXT DEFAULT NULL;
ALTER TABLE catalog_items ADD COLUMN category_id TEXT REFERENCES storefront_categories(id) ON DELETE SET NULL;
ALTER TABLE catalog_items ADD COLUMN photo_url TEXT DEFAULT NULL;
ALTER TABLE catalog_items ADD COLUMN promo_price_cents INTEGER DEFAULT NULL CHECK(promo_price_cents IS NULL OR promo_price_cents > 0);
ALTER TABLE catalog_items ADD COLUMN manual_sold_out INTEGER NOT NULL DEFAULT 0 CHECK(manual_sold_out IN (0, 1));

-- Índices compostos multi-tenant para o catálogo unificado e lookup anti-fraude por código curto:
CREATE UNIQUE INDEX IF NOT EXISTS idx_catalog_partner_short_code
  ON catalog_items(partner_id, short_code)
  WHERE short_code IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_catalog_partner_category
  ON catalog_items(partner_id, category_id, active);
```

**Regras de Backfill na Migration `005`:**

* Para todos os `partners` já existentes que ainda não possuem linha em `storefront_configs`, a migration gera automaticamente um registro com `published = 0`, `title = partner.display_name`, e `slug` sanitizado derivado de `display_name` (com sufixo curto em caso de colisão ou palavra reservada).  
* Para todos os `catalog_items` já existentes com `short_code IS NULL`, a migration gera códigos curtos sequenciais determinísticos por parceiro (`P01`, `P02`... para `PRODUCT`; `S01`, `S02`... para `SERVICE`).

## **5.3 Extensões Idempotentes em `orders` (Checkout Determinístico \+ Preparação Silenciosa de Frete)**

```
-- Colunas adicionadas em orders (verificar PRAGMA table_info antes de cada ALTER TABLE):
ALTER TABLE orders ADD COLUMN origin TEXT NOT NULL DEFAULT 'WHATSAPP_DIRECT';
ALTER TABLE orders ADD COLUMN subtotal_cents INTEGER DEFAULT NULL;
ALTER TABLE orders ADD COLUMN delivery_fee_cents INTEGER NOT NULL DEFAULT 0 CHECK(delivery_fee_cents >= 0);
ALTER TABLE orders ADD COLUMN payment_splits_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE orders ADD COLUMN cash_tendered_cents INTEGER DEFAULT NULL CHECK(cash_tendered_cents IS NULL OR cash_tendered_cents >= 0);
ALTER TABLE orders ADD COLUMN change_due_cents INTEGER DEFAULT NULL CHECK(change_due_cents IS NULL OR change_due_cents >= 0);
ALTER TABLE orders ADD COLUMN after_hours_flag INTEGER NOT NULL DEFAULT 0 CHECK(after_hours_flag IN (0, 1));
ALTER TABLE orders ADD COLUMN next_open_label TEXT DEFAULT NULL;
ALTER TABLE orders ADD COLUMN checkout_metadata_json TEXT NOT NULL DEFAULT '{}';

-- Backfill seguro de subtotal_cents para pedidos históricos da Baseline:
UPDATE orders SET subtotal_cents = total_cents WHERE subtotal_cents IS NULL;

-- Índice para o Dashboard da Vitrine (métricas por origem e período sem tabela extra de analytics):
CREATE INDEX IF NOT EXISTS idx_orders_partner_origin_created
  ON orders(partner_id, origin, created_at);
```

**Valores Canônicos de `orders.origin`:**

* `'STOREFRONT_DIRECT'` — cliente veio direto da vitrine (zero histórico recente 1:1 antes do carrinho chegar no WhatsApp).  
* `'WHATSAPP_ASSISTED_STOREFRONT'` — cliente iniciou atendimento direto 1:1 no WhatsApp, recebeu/usou o link da vitrine e retornou com o carrinho para finalizar.  
* `'WHATSAPP_DIRECT'` — pedido montado e fechado integralmente na conversa WhatsApp sem payload de vitrine.  
* `'PANEL_MANUAL'` — pedido criado diretamente via API REST / Painel PME.

**Preparação Silenciosa para Taxa de Entrega Futura:** `delivery_fee_cents` nasce sempre `0` e **não aparece em nenhum input ou card da UI**. `total_cents = subtotal_cents + delivery_fee_cents`. Se um PME solicitar taxa fixa/por bairro no futuro, o schema, os cálculos e o recibo evoluem sem migração destrutiva.

# **6\. Contratos de Repositórios (Camada 1 — 100% SQL Isolado)**

## **6.1 Novo Repositório: core/storage/repositories/StorefrontRepository.js**

Segue rigorosamente o padrão DatabaseManager.runInTransaction e exige partnerId em todo método privado:

* **Configuração da Vitrine:**  
  * `ensureConfig(partnerId, defaults = {})` — cria linha padrão idempotentemente se ausente (chamado no `POST /auth/register`, `AccountSeeder` e sob demanda).  
  * `findConfigByPartnerId(partnerId)` — retorna objeto hidratado ou `null`.  
  * `findConfigBySlug(slug)` — lookup público (case-insensitive normalizado lowercase) usado por `/loja/:slug` e `/api/v1/public/store/:slug/*`.  
  * `isSlugAvailable(slug, excludePartnerId = null)` — verifica colisão em `storefront_configs`.  
  * `upsertConfig(partnerId, patch)` — valida unicidade de `slug` (retornando erro de conflito `409 SLUG_ALREADY_TAKEN`), persiste campos da vitrine, Pix, parcelas máximas e override de feriado/pausa.  
* **Categorias (`storefront_categories`):**  
  * `listCategories(partnerId, { activeOnly = false } = {})` — ordenadas por `sort_order ASC, name ASC`.  
  * `findCategoryById(id, { partnerId })`  
  * `createCategory(partnerId, data)` — gera `slug` único por parceiro (com sufixo `-${Date.now().toString(36)}` em colisão, preservando o comportamento da Casa do Chocolate).  
  * `updateCategory(id, partnerId, patch)`  
  * `deleteCategory(id, partnerId)` — em `BEGIN IMMEDIATE`, executa `UPDATE catalog_items SET category_id = NULL WHERE partner_id = ? AND category_id = ?` antes de deletar a categoria.  
* **Métricas Agregadas do Dashboard da Vitrine (Leitura Pura sobre `orders`):**  
  * `getStorefrontMetrics(partnerId, { dateFrom, dateTo } = {})` — retorna em uma única query agregada: contagem e faturamento (`total_cents`) por `origin` (`STOREFRONT_DIRECT`, `WHATSAPP_ASSISTED_STOREFRONT`, `WHATSAPP_DIRECT`), ticket médio, contagem de pedidos fora do expediente (`after_hours_flag = 1`), top 5 produtos mais pedidos e distribuição por método de pagamento (`payment_splits_json` / `payment_method`), sempre ignorando pedidos `CANCELLED`.  
* **Higiene de Mídia:**  
  * `listReferencedMediaUrls(partnerId)` — retorna `Set<string>` com todos os `photo_url`, `cover_url` e `logo_url` ativos do parceiro para coleta segura de arquivos órfãos.

## **6.2 Extensões em `core/storage/repositories/CatalogRepository.js`**

* **`computeVersionHash(fields)` (Retrocompatível):**  
  * Se `promoPriceCents == null` (ou `undefined`): preserva literalmente `${id}|${itemType}|${name}|${description}|${priceCents}|${durationMinutes}` (mantendo 100% compatível com o teste `layer2_domain.test.js`).  
  * Se `promoPriceCents != null`: `${id}|${itemType}|${name}|${description}|${priceCents}|${durationMinutes}|promo:${promoPriceCents}`.  
* **Geração Automática de `short_code`:**  
  * No `create(data)`, se `short_code` não vier explícito, gera automaticamente o próximo código disponível por parceiro (`P01`..`P999` para `PRODUCT`, `S01`..`S999` para `SERVICE`) dentro da transação `BEGIN IMMEDIATE`. Se o usuário fornecer `sku` alfanumérico curto válido (`^[A-Z0-9_-]{2,16}$`) e não colidir, pode ser usado como `short_code` ou mantido separado em `sku` (regra canônica: `short_code` imutável e curto gerado automaticamente garante estabilidade nos links `wa.me` mesmo se o lojista trocar o SKU depois).  
* **Novos métodos / campos hidratados:**  
  * `hydrateItem(row)` passa a expor `effective_price_cents` (`promo_price_cents > 0 && promo_price_cents < price_cents ? promo_price_cents : price_cents`), `is_sold_out` (`Boolean(row.manual_sold_out === 1 || (row.track_stock === 1 && (row.stock_quantity ?? 0) <= 0))`), `category_name` (via `LEFT JOIN storefront_categories`).  
  * `findByShortCode(partnerId, shortCode)` — lookup O(1) via `idx_catalog_partner_short_code` para o parser determinístico de pedidos vindos da vitrine.  
  * `setManualSoldOut(id, partnerId, soldOut)` — toggle rápido sem alterar estoque numérico.  
  * `decrementStockAtomic(id, partnerId, qty)` — inclui `AND manual_sold_out = 0` na cláusula `WHERE` para impedir venda de item pausado manualmente.

## **6.3 Extensões em `core/storage/repositories/OrderRepository.js`**

* **Correção da perda de `version_hash` no `create()`:** atualizar o `.map()` de `items_json` (linhas 87–100 da Baseline) para preservar integralmente `{ catalog_item_id, short_code, name, base_price_cents, promo_price_cents, price_cents, qty, subtotal_cents, version_hash }`.  
* Persistir e hidratar todos os novos campos: `origin`, `subtotal_cents`, `delivery_fee_cents`, `payment_splits` (parseado de `payment_splits_json`), `cash_tendered_cents`, `change_due_cents`, `after_hours_flag` (boolean), `next_open_label` e `checkout_metadata` (parseado de `checkout_metadata_json`).

# **7\. Integração no Boot (`bin/start.js`) & `LifecycleManager`**

## **7.1 Ordem de Instanciação Adicional em `bin/start.js`**

1. **Camada 1 (após `QueueRepository`):** instanciar `StorefrontRepository({ dbManager })`.  
2. **Seed (`AccountSeeder.js`):** após criar ou encontrar o parceiro default, chamar `storefrontRepository.ensureConfig(partner.id, { title: partner.display_name })`.  
3. **Camada 2 (Domínio):** instanciar `StoreHoursService()`, `PaymentCalculator()`, `MediaStorageService({ mediaDir: process.env.MEDIA_DIR || path.join(path.dirname(resolvedDbPath), 'media') })` e `StorefrontService({ dbManager, storefrontRepository, catalogRepository, partnerRepository, storeHoursService, mediaStorageService })`.  
4. **Injeção cruzada limpa (respeitando matriz de dependências):**  
   * `OrderService` recebe `storefrontRepository`, `paymentCalculator`, `storeHoursService` e callback opcional `onStockMutated: (partnerId) => storefrontService.invalidatePartnerCache(partnerId)`.  
   * `AgentEngine` recebe `storefrontService`, `storeHoursService` e `paymentCalculator` (via serviços da Camada 2 — zero import de `core/gateway` ou `core/messaging`).  
   * `GatewayServer` recebe `storefrontRepository`, `storefrontService`, `mediaStorageService` e `publicRateLimiter` (além das 16 dependências já existentes).  
5. **Registro no `LifecycleManager` (LIFO):**  
   * Registrar `'storefront-cache-and-limiter'` para limpar `StorefrontCache`, timer de limpeza de mídia órfã (`.unref()`) e timer do `PublicRateLimiter` (`.unref()`) antes de fechar o `http-gateway` e o `sqlite-db`.

## **7.2 Novas Variáveis de Ambiente (`.env.example`, `render.starter.yaml` e `render.free.yaml`)**

* `MEDIA_DIR=./workspace/media` (em `render.starter.yaml`: `/var/data/media`; em `render.free.yaml`: `./workspace/media`).  
* `PUBLIC_BASE_URL=` (opcional; fallback para `RENDER_EXTERNAL_URL` ou `http://localhost:${PORT}` — usado pelo `AgentEngine` para enviar o link completo `https://.../loja/:slug` nas conversas diretas 1:1 e pelo Open Graph).  
* `STOREFRONT_RATE_LIMIT_PER_MIN=120` (teto por IP nas rotas públicas da vitrine).

