# AUTONMAX Storefront vNext

Motor autônomo multi-tenant de atendimento via WhatsApp com Inteligência Artificial, Trava Atômica de Agendamentos e Pedidos sobre SQLite nativo (`node:sqlite`), **Vitrine Digital Pública** sem cadastro (`/loja/:slug`) com checkout determinístico em centavos (Pix, Dinheiro com troco, Débito, Crédito parcelado e Pagamento Híbrido), interface híbrida Offline-First (SPA/PWA + APK Android via Capacitor) e deploy calibrado para containers de 512 MB RAM.

---

## Arquitetura em Camadas

| Camada | Diretório | Responsabilidade |
| :--- | :--- | :--- |
| **1. Fundação & Storage** | `core/storage/`, `core/lifecycle/` | `DatabaseManager` (`node:sqlite` + WAL + PRAGMAs obrigatórios), Migrations `001`–`005` (`schema_migrations`), 9 repositórios isolados por `partner_id` (incluindo `StorefrontRepository`) e `LifecycleManager` (`SIGINT`/`SIGTERM` LIFO). |
| **2. Domínio PME & Storefront (Elos 1 e 2)** | `core/domain/` | `CatalogService` (`version_hash` SHA-256, `short_code`, `promo_price_cents`, `manual_sold_out`), `BookingService` (`SERVICE`-only, `BEGIN IMMEDIATE`), `OrderService` (`quoteOrder`, portão `MISSING_CHECKOUT_FIELDS`, baixa atômica de estoque), `PaymentCalculator`, `StoreHoursService` (24h não bloqueante), `StorefrontService` (LRU RAM cache + `ETag`), `CustomerService`, `PdfService` (ASCII puro) e `RegionalNormalizer`. |
| **3. Motor Agêntico (Elo 3) & Voz** | `core/ai/`, `core/prompts/` | `PromptPin` (`pme_base.v1.md` intocado via SHA-256), `InputGuard`, `LlmRouter` (Groq -> xAI -> OpenAI -> Gemini -> OpenRouter com `AbortController`), `AtomicOutputGuard` (whitelist dinâmica de preços + recibo determinístico), `AgentEngine` (parser `[#shortCode]`, classificação de origem e `quote_order`/`create_order`) e `VoiceAdapter`. |
| **4. Mensageria Resiliente** | `core/messaging/` | `ChannelAdapter`, `WhatsAppBaileysAdapter`, `SessionManager` (sanitização NTFS + `SESSIONS_DIR` + `getConnectedPhoneForPartner`), `MessageDebouncer`, `OutboundQueueWorker`, `SessionWatchdog` e `PauseController` (Soft-Pause no SQLite). |
| **5. Gateway REST, Vitrine & Mídia** | `core/gateway/`, `bin/start.js` | Servidor `node:http` nativo, Auth (`Bearer JWT` / `x-api-key` com `timingSafeEqual`), CORS estrito, `PublicRateLimiter` (cap 2.000 entradas + `TRUST_PROXY`), `MediaStorageService` (mídia isolada `<MEDIA_DIR>/<partnerId>` com magic bytes e streaming), rotas públicas (`/loja/:slug`, `/api/v1/public/store/:slug/*`, `/media/*`), rotas privadas (`/api/v1/partners/:partnerId/storefront/*`), SSE e Webhooks HMAC-SHA256. |
| **6. Interface Dual (PME + Vitrine) & Deploy** | `app-web/`, `storefront-web/`, `android/`, `render.*.yaml` | Painel PME Offline-First (`app-web/dist`, 7 Invariantes Puras, 7 views incluindo `StorefrontView`, APK Android via `scripts/sync_android.js`) + Vitrine Pública segregada (`storefront-web/`, bypass explícito no `sw.js`) e blueprints Render (`render.free.yaml` / `render.starter.yaml`). |

---

## Pré-requisitos

- **Node.js `>= 24.0.0`** (uso nativo de `node:sqlite`, `node:test`, `fetch`, `AbortController`)
- **npm** (apenas 3 dependências externas: `@whiskeysockets/baileys`, `link-preview-js`, `qrcode`)

---

## Configuração Rápida

1. Copie `.env.example` para `.env` e ajuste suas chaves:
   ```bash
   cp .env.example .env
   ```
2. Principais variáveis de ambiente:
   - `DB_PATH`: caminho do SQLite (padrão `./workspace/autonmax.db`; `/var/data/autonmax.db` no Render Starter)
   - `SESSIONS_DIR`: diretório de credenciais Baileys (padrão `./workspace/sessions`; `/var/data/sessions` no Render Starter)
   - `MEDIA_DIR`: diretório de mídia isolado por parceiro (padrão `./workspace/media`; `/var/data/media` no Render Starter)
   - `PUBLIC_BASE_URL`: URL pública base para links `/loja/:slug` e Open Graph (fallback para `RENDER_EXTERNAL_URL` ou `http://localhost:${PORT}`)
   - `STOREFRONT_RATE_LIMIT_PER_MIN` (`120`) e `STOREFRONT_MEDIA_RATE_LIMIT_PER_MIN` (`300`): rate limit por IP nas rotas públicas
   - `TRUST_PROXY`: definir `true` atrás de proxy reverso (obrigatório no Render / Cloudflare)
   - `JWT_SECRET` e `WEBHOOK_SIGNING_SECRET`: obrigatórios quando `NODE_ENV=production`
   - `SERVE_STATIC_UI`: `true` para servir `app-web/dist` diretamente pelo Gateway HTTP
   - `VOICE_STT_DRIVER=cloud` e `VOICE_TTS_DRIVER=off` (recomendado em containers de 512 MB RAM com `NODE_OPTIONS=--max-old-space-size=384`)

---

## Comandos Principais

```bash
# Instalar dependências de produção
npm install

# Gerar build estático da SPA/PWA em app-web/dist
npm run build:web

# Sincronizar build web para o projeto Android (Capacitor)
node scripts/sync_android.js

# Executar auditoria completa (PromptPin + Fronteiras Estáticas + Build Web + Suítes Layers 1..11)
npm run verify

# Executar apenas as suítes de testes (Layers 1 a 11)
npm test

# Iniciar o servidor e o motor de atendimento
npm start
```

---

## Suítes de Verificação (`tests/`)

- **Layer 1 (`layer1_storage.test.js`):** Schema SQLite WAL, Migrations `001`–`005` e isolamento multi-tenant.
- **Layer 2 (`layer2_domain.test.js`):** Domínio PME, Elos 1 e 2, preços em centavos e PDF nativo.
- **Layer 3 (`layer3_agent.test.js`):** PromptPin, InputGuard, LlmRouter, AtomicOutputGuard (Elo 3) e AgentEngine.
- **Layer 4 (`layer4_messaging.test.js`):** Debouncer, Soft-Pause, OutboundQueueWorker e SessionManager.
- **Layer 5 (`layer5_gateway.test.js`):** Gateway REST, JWT/API Key, SSE, Webhooks HMAC e endpoints PME.
- **Layer 6 (`layer6_offline_deploy.test.js`):** Frontend Offline-First, 7 Invariantes, Android Sync e manifests de deploy.
- **Layer 7 (`layer7_multitenant_stress.test.js`):** Stress multi-tenant e orçamento de memória 512 MB RAM.
- **Layer 8 (`layer8_security_race_toctou.test.js`):** Segurança, IDOR e corrida TOCTOU em estoque/agendamento.
- **Layer 9 (`layer9_storefront_checkout.test.js`):** Vitrine Pública, Mídia multi-tenant, Pagamentos Híbridos e Checkout Determinístico.
- **Layer 10 (`layer10_redteam_adversarial.test.js`):** Testes adversariais Red Team (XSS, path traversal, spoofing, rate limit e injection).
- **Layer 11 (`layer11_adherence_promise_vs_delivery.test.js`):** Auditoria ponta a ponta de aderência Prometido × Entregue (Blueprints, Vitrine × API, Views × `bootstrap.js`, jornada E2E completa e Deploy).

---

## Blueprints Oficiais (`docs/`)

- [Storefront 01 — Arquitetura da Fusão, Runtime Único, Mídia Multi-Tenant & Schema SQLite (Migration 005)](./docs/storefront/AUTONMAX%20Storefront%20vNext%20%E2%80%94%2001.%20Arquitetura%20da%20Fus%C3%A3o,%20Runtime%20%C3%9Anico,%20M%C3%ADdia%20Multi-Tenant%20&%20Schema%20SQLite%20%28Migration%20005%29.md)
- [Storefront 02 — Motor Transacional de Checkout, Pagamentos Híbridos, Trava Atômica (Elos 1–3) & Continuidade WhatsApp](./docs/storefront/AUTONMAX%20Storefront%20vNext%20%E2%80%94%2002.%20Motor%20Transacional%20de%20Checkout,%20Pagamentos%20H%C3%ADbridos,%20Trava%20At%C3%B4mica%20%28Elos%201%E2%80%933%29%20&%20Continuidade%20WhatsApp.md)
- [Storefront 05 — Roteiro de Execução em Ondas, Suíte Ofensiva Layer 9 & Prompts Prontos de Build](./docs/storefront/AUTONMAX%20Storefront%20vNext%20%E2%80%94%2005.%20Roteiro%20de%20Execu%C3%A7%C3%A3o%20em%20Ondas,%20Su%C3%ADte%20Ofensiva%20Layer%209%20&%20Prompts%20Prontos%20de%20Build.md)
- [Baseline 01 — Arquitetura Interna, Schema SQLite & Trava Atômica](./docs/markdown%20codigo%20historico/AUTONMAX%20vNext%20%E2%80%94%2001.%20Arquitetura%20Interna,%20Schema%20SQLite%20&%20Trava%20At%C3%B4mica.md)
- [Baseline 02 — Contrato de Interface & Portas Genéricas](./docs/markdown%20codigo%20historico/AUTONMAX%20vNext%20%E2%80%94%2002.%20Contrato%20de%20Interface%20&%20Portas%20Gen%C3%A9ricas%20%28Handoff%20Sala%20Central%29.md)
- [Baseline 03 — Manual de Transplante Cirúrgico & Roteiro do Codex](./docs/markdown%20codigo%20historico/AUTONMAX%20vNext%20%E2%80%94%2003.%20Manual%20de%20Transplante%20Cir%C3%BArgico%20&%20Roteiro%20do%20Codex.md)
- [Baseline 04 — Arquitetura Híbrida Offline-First (Capacitor) & Deploy Render](./docs/markdown%20codigo%20historico/AUTONMAX%20vNext%20%E2%80%94%2004.%20Arquitetura%20H%C3%ADbrida%20Offline-First%20%28Capacitor%29%20&%20Deploy%20Render.md)
