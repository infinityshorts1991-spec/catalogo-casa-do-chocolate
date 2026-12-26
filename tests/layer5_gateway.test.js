'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { DatabaseManager } = require('../core/storage/DatabaseManager');
const { PartnerRepository } = require('../core/storage/repositories/PartnerRepository');
const { AuthRepository } = require('../core/storage/repositories/AuthRepository');
const { CustomerRepository } = require('../core/storage/repositories/CustomerRepository');
const { ConversationRepository } = require('../core/storage/repositories/ConversationRepository');
const { AppointmentRepository } = require('../core/storage/repositories/AppointmentRepository');
const { OrderRepository } = require('../core/storage/repositories/OrderRepository');
const { QueueRepository } = require('../core/storage/repositories/QueueRepository');

const { CatalogService } = require('../core/domain/CatalogService');
const { BookingService } = require('../core/domain/BookingService');
const { OrderService } = require('../core/domain/OrderService');
const { CustomerService } = require('../core/domain/CustomerService');
const { PdfService } = require('../core/domain/PdfService');
const { StoreHoursService } = require('../core/domain/StoreHoursService');

const { PromptPin } = require('../core/ai/PromptPin');
const { LlmRouter } = require('../core/ai/LlmRouter');
const { AgentEngine } = require('../core/ai/AgentEngine');
const { DEFAULT_AGNOSTIC_SALES_PROMPT } = require('../core/ai/PersonaCompilerService');

const { WhatsAppBaileysAdapter } = require('../core/messaging/adapters/WhatsAppBaileysAdapter');
const { SessionManager } = require('../core/messaging/SessionManager');
const { MessageDebouncer } = require('../core/messaging/MessageDebouncer');
const { OutboundQueueWorker } = require('../core/messaging/OutboundQueueWorker');
const { PauseController } = require('../core/messaging/PauseController');

const { CorsMiddleware } = require('../core/gateway/middlewares/CorsMiddleware');
const { AuthMiddleware } = require('../core/gateway/middlewares/AuthMiddleware');
const { SseManager } = require('../core/gateway/events/SseManager');
const { WebhookDispatcher } = require('../core/gateway/events/WebhookDispatcher');
const { GatewayServer } = require('../core/gateway/Server');
const { LifecycleManager } = require('../core/lifecycle/LifecycleManager');
const { KeepAliveService } = require('../core/lifecycle/KeepAliveService');
const { SqliteResilienceService } = require('../core/lifecycle/SqliteResilienceService');
const { bootstrap } = require('../bin/start');

async function createE2EFixture(options = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autonmax-l5-'));
  const sessionsDir = path.join(tmpDir, 'sessions');
  const dbPath = path.join(tmpDir, 'e2e.db');

  const lifecycle = new LifecycleManager({ drainTimeoutMs: 2000 });
  const dbManager = new DatabaseManager({ dbPath });
  dbManager.init();
  lifecycle.register('sqlite-db', () => dbManager.close());

  const partnerRepository = new PartnerRepository(dbManager);
  const authRepository = new AuthRepository(dbManager);
  const customerRepository = new CustomerRepository(dbManager);
  const conversationRepository = new ConversationRepository(dbManager);
  const appointmentRepository = new AppointmentRepository(dbManager);
  const orderRepository = new OrderRepository(dbManager);
  const queueRepository = new QueueRepository(dbManager);

  const catalogService = new CatalogService({ dbManager });
  const storeHoursService = new StoreHoursService({ nowFn: options.nowFn });
  const bookingService = new BookingService({
    dbManager,
    appointmentRepository,
    partnerRepository,
    nowFn: options.nowFn,
  });
  const orderService = new OrderService({
    dbManager,
    orderRepository,
    storeHoursService,
  });
  const customerService = new CustomerService({ dbManager, customerRepository });
  const pdfService = new PdfService();
  const promptPin = new PromptPin();
  promptPin.verifyAtBoot({ strict: true });

  const mockRouter = options.llmRouter || {
    circuitBreaker: { groq: { status: 'CLOSED' } },
    async generate() {
      return {
        ok: true,
        status: 'SUCCESS',
        providerUsed: 'mock',
        model: 'mock-1',
        text: 'Olá!',
        toolCalls: [],
      };
    },
  };

  const agentEngine = new AgentEngine({
    dbManager,
    llmRouter: mockRouter,
    promptPin,
    catalogService,
    bookingService,
    orderService,
    customerService,
    partnerRepository,
    conversationRepository,
    appointmentRepository,
    orderRepository,
    storeHoursService,
    nowFn: options.nowFn,
  });

  const sentSockets = [];
  const mockSock = {
    user: { id: '5511000000000:1@s.whatsapp.net' },
    ev: new EventEmitter(),
    ws: { close() {} },
    end() {},
    async sendPresenceUpdate() {},
    async readMessages() {},
    async sendMessage(jid, content) {
      sentSockets.push({ jid, content });
      return { key: { id: `wa_out_${sentSockets.length}` } };
    },
  };

  let sessionManagerRef = null;
  const baileysAdapter = new WhatsAppBaileysAdapter({
    authDirResolver: (sk) => sessionManagerRef.resolveSessionPaths(sk).authDir,
    partnerIdResolver: () => 'prt-e2e',
    baileysLoader: () => ({
      makeWASocket: () => mockSock,
      useMultiFileAuthState: async () => ({
        state: { creds: {}, keys: {} },
        saveCreds: async () => {},
      }),
      DisconnectReason: { loggedOut: 401 },
      Browsers: { ubuntu: () => ['Ubuntu', 'Chrome', '22'] },
    }),
    qrCodeLoader: () => ({
      async toDataURL(qr) {
        return `data:image/png;base64,${Buffer.from(qr).toString('base64')}`;
      },
    }),
  });

  const pauseController = new PauseController({ conversationRepository });
  const debouncer = new MessageDebouncer({ windowMs: 25 });
  const outboxWorker = new OutboundQueueWorker({
    queueRepository,
    channelAdapter: baileysAdapter,
    minPresenceMs: 0,
    maxPresenceMs: 0,
  });

  const sessionManager = new SessionManager({
    dbManager,
    sessionsDir,
    channelAdapter: baileysAdapter,
    agentEngine,
    pauseController,
    debouncer,
    outboxWorker,
    partnerRepository,
    customerRepository,
    conversationRepository,
    queueRepository,
  });
  sessionManagerRef = sessionManager;
  sessionManager.bindInboundPipeline();
  lifecycle.register('messaging-sessions', () => sessionManager.close());

  const jwtSecret = 'test-jwt-secret-key-at-least-32-bytes';
  const webhookSecret = 'test-webhook-secret-key-32-bytes';
  const internalApiKey = 'test-internal-api-key';

  const authMiddleware = new AuthMiddleware({
    jwtSecret,
    internalApiKey,
    authRepository,
  });
  const sseManager = new SseManager({ heartbeatMs: 0 });
  const emitRealtime = (evt) => {
    try {
      if (evt && evt.eventType) {
        sseManager.broadcast(evt);
      }
    } catch {
      // Ignore realtime broadcast errors in fixture
    }
  };
  agentEngine.onRealtimeEvent = emitRealtime;
  sessionManager.onRealtimeEvent = emitRealtime;
  const webhookCalls = [];
  const webhookDispatcher = new WebhookDispatcher({
    signingSecret: webhookSecret,
    partnerRepository,
    sseManager,
    maxRetries: 0,
    fetchImpl: async (url, init) => {
      webhookCalls.push({ url, init, body: JSON.parse(init.body), rawBody: init.body });
      return { ok: true, status: 200, async text() { return 'ok'; } };
    },
  });

  const server = new GatewayServer({
    dbManager,
    partnerRepository,
    authRepository,
    conversationRepository,
    appointmentRepository,
    queueRepository,
    catalogService,
    bookingService,
    orderService,
    pdfService,
    promptPin,
    llmRouter: mockRouter,
    sessionManager,
    pauseController,
    corsMiddleware: new CorsMiddleware({ allowedOrigins: ['http://localhost:3000'] }),
    authMiddleware,
    sseManager,
    webhookDispatcher,
  });
  lifecycle.register('http-gateway', () => server.close());

  const listenInfo = await server.listen({ port: 0, host: '127.0.0.1' });

  return {
    tmpDir,
    baseUrl: listenInfo.baseUrl,
    internalApiKey,
    webhookSecret,
    lifecycle,
    dbManager,
    partnerRepository,
    customerRepository,
    conversationRepository,
    pauseController,
    sessionManager,
    outboxWorker,
    baileysAdapter,
    mockSock,
    sentSockets,
    sseManager,
    webhookCalls,
    async cleanup() {
      await lifecycle.shutdown('test-cleanup');
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

describe('Layer 5 — Gateway REST, Eventos/Webhooks & Boot E2E', () => {
  test('1. Proteção de Rotas: rotas protegidas sem credencial retornam 401; /health e /register são isentas', async () => {
    const fx = await createE2EFixture();
    try {
      // Exempt /health
      const healthRes = await fetch(`${fx.baseUrl}/health`);
      assert.equal(healthRes.status, 200);
      const healthJson = await healthRes.json();
      assert.deepEqual(healthJson, { ok: true, status: 'healthy' });

      // Protected route without auth -> 401
      const unauthCatalog = await fetch(
        `${fx.baseUrl}/api/v1/partners/prt-1/catalog`
      );
      assert.equal(unauthCatalog.status, 401);
      const unauthBody = await unauthCatalog.json();
      assert.equal(unauthBody.ok, false);
      assert.equal(unauthBody.error.code, 'UNAUTHORIZED');

      // Invalid API key -> 401
      const badKey = await fetch(`${fx.baseUrl}/api/v1/readiness`, {
        headers: { 'x-api-key': 'wrong-key' },
      });
      assert.equal(badKey.status, 401);

      // Valid API key -> 200 readiness
      const readyRes = await fetch(`${fx.baseUrl}/api/v1/readiness`, {
        headers: { 'x-api-key': fx.internalApiKey },
      });
      assert.equal(readyRes.status, 200);
      const readyJson = await readyRes.json();
      assert.equal(readyJson.ok, true);
      assert.equal(readyJson.data.status, 'READY');
      assert.equal(readyJson.data.checks.database.driver, 'node:sqlite');
      assert.equal(readyJson.data.checks.promptPin.status, 'MATCH');
    } finally {
      await fx.cleanup();
    }
  });

  test('2. Fluxo E2E de Agendamento: REST catalog -> Baileys mock -> AgentEngine -> GET /appointments + PDF', async () => {
    let step = 0;
    const fx = await createE2EFixture({
      nowFn: () => new Date('2026-12-03T14:00:00-03:00'),
      llmRouter: {
        circuitBreaker: {},
        async generate() {
          step += 1;
          if (step === 1) {
            return {
              ok: true,
              status: 'SUCCESS',
              providerUsed: 'mock',
              model: 'm1',
              text: '',
              toolCalls: [
                {
                  id: 'call_e2e_book',
                  name: 'book_service',
                  arguments: {
                    item_id: 'svc-e2e-1',
                    date_str: '2026-12-20',
                    time_slot: '14:00',
                    client_name: 'Maria Clara',
                    confirmed: true,
                  },
                },
              ],
            };
          }
          return {
            ok: true,
            status: 'SUCCESS',
            providerUsed: 'mock',
            model: 'm1',
            text: 'Seu agendamento de Corte E2E (R$ 75,00) está confirmado!',
            toolCalls: [],
          };
        },
      },
    });

    try {
      // Register partner via REST and obtain JWT Bearer token
      const regRes = await fetch(`${fx.baseUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prt-e2e',
          email: 'e2e@autonmax.dev',
          password: 'Password@123',
          displayName: 'Salão E2E',
        }),
      });
      assert.equal(regRes.status, 201);
      const regJson = await regRes.json();
      const token = regJson.data.token;
      const partnerId = regJson.data.partner.id;

      // Cross-tenant Bearer access blocked with 403
      const crossTenant = await fetch(
        `${fx.baseUrl}/api/v1/partners/other-partner/catalog`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      assert.equal(crossTenant.status, 403);

      // Create SERVICE item via REST
      const catRes = await fetch(
        `${fx.baseUrl}/api/v1/partners/${partnerId}/catalog`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            id: 'svc-e2e-1',
            name: 'Corte E2E',
            type: 'SERVICE',
            priceCents: 7500,
            durationMinutes: 30,
          }),
        }
      );
      assert.equal(catRes.status, 201);

      // Connect mock WhatsApp session via REST
      const sessRes = await fetch(`${fx.baseUrl}/api/v1/channels/sessions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ partnerId, lineId: 'default' }),
      });
      assert.equal(sessRes.status, 201);

      // Simulate WhatsApp inbound booking message via Baileys adapter
      fx.mockSock.ev.emit('messages.upsert', {
        type: 'notify',
        messages: [
          {
            key: {
              id: 'wa-e2e-book-1',
              fromMe: false,
              remoteJid: '5511999991234@s.whatsapp.net',
            },
            pushName: 'Maria Clara',
            message: {
              conversation: 'Quero confirmar Corte E2E dia 20/12/2026 às 14:00',
            },
          },
        ],
      });

      // Wait for debounce + AgentEngine + outbox commit
      await new Promise((r) => setTimeout(r, 90));
      const delivered = await fx.outboxWorker.processOnce();
      assert.equal(delivered.sent, 1);
      assert.match(fx.sentSockets[0].content.text, /\[COMPROVANTE OFICIAL DE AGENDAMENTO\]/);

      // Verify REST GET /appointments/summary and /appointments
      const sumRes = await fetch(
        `${fx.baseUrl}/api/v1/partners/${partnerId}/appointments/summary?date=2026-12-20`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      assert.equal(sumRes.status, 200);
      const sumJson = await sumRes.json();
      assert.equal(sumJson.data.confirmedCount, 1);
      assert.equal(sumJson.data.totalConfirmedCents, 7500);

      const listRes = await fetch(
        `${fx.baseUrl}/api/v1/partners/${partnerId}/appointments?date=2026-12-20&status=CONFIRMED`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      assert.equal(listRes.status, 200);
      const listJson = await listRes.json();
      assert.equal(listJson.data.length, 1);
      assert.equal(listJson.data[0].item_name_snapshot, 'Corte E2E');
      assert.equal(listJson.data[0].price_cents_snapshot, 7500);

      // Verify binary PDF endpoint
      const pdfRes = await fetch(
        `${fx.baseUrl}/api/v1/partners/${partnerId}/appointments/pdf?date=2026-12-20`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      assert.equal(pdfRes.status, 200);
      assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
      const pdfBytes = Buffer.from(await pdfRes.arrayBuffer());
      assert.ok(pdfBytes.toString('utf8').startsWith('%PDF-1.4'));
    } finally {
      await fx.cleanup();
    }
  });

  test('3. Fluxo E2E de Pedido: REST catalog -> Baileys mock -> AgentEngine -> GET /orders/summary com total_cents do SQLite', async () => {
    let step = 0;
    const fx = await createE2EFixture({
      nowFn: () => new Date('2026-12-03T14:00:00-03:00'),
      llmRouter: {
        circuitBreaker: {},
        async generate() {
          step += 1;
          if (step === 1) {
            return {
              ok: true,
              status: 'SUCCESS',
              providerUsed: 'mock',
              model: 'm1',
              text: '',
              toolCalls: [
                {
                  id: 'call_e2e_order',
                  name: 'create_order',
                  arguments: {
                    items: [{ item_id: 'prd-e2e-1', qty: 3 }],
                    client_name: 'Roberto',
                    delivery_type: 'PICKUP',
                    payment_method: 'PIX',
                    confirmed: true,
                  },
                },
              ],
            };
          }
          return {
            ok: true,
            status: 'SUCCESS',
            providerUsed: 'mock',
            model: 'm1',
            text: 'Pedido confirmado! Total de R$ 135,00.',
            toolCalls: [],
          };
        },
      },
    });

    try {
      const regRes = await fetch(`${fx.baseUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prt-e2e',
          email: 'orders@autonmax.dev',
          password: 'Password@123',
          displayName: 'Loja E2E',
        }),
      });
      const { token } = (await regRes.json()).data;

      // Create PRODUCT via REST (priceCents = 4500 => 3x = 13500)
      const catRes = await fetch(
        `${fx.baseUrl}/api/v1/partners/prt-e2e/catalog`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            id: 'prd-e2e-1',
            name: 'Kit Barba E2E',
            type: 'PRODUCT',
            priceCents: 4500,
          }),
        }
      );
      assert.equal(catRes.status, 201);

      await fetch(`${fx.baseUrl}/api/v1/channels/sessions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ partnerId: 'prt-e2e', lineId: 'default' }),
      });

      fx.mockSock.ev.emit('messages.upsert', {
        type: 'notify',
        messages: [
          {
            key: {
              id: 'wa-e2e-ord-1',
              fromMe: false,
              remoteJid: '5511999995678@s.whatsapp.net',
            },
            pushName: 'Roberto',
            message: { conversation: 'Quero 3 unidades do Kit Barba E2E, confirmado!' },
          },
        ],
      });

      await new Promise((r) => setTimeout(r, 90));
      const delivered = await fx.outboxWorker.processOnce();
      assert.equal(delivered.sent, 1);
      assert.match(fx.sentSockets[0].content.text, /\[COMPROVANTE OFICIAL DE PEDIDO\]/);

      const sumRes = await fetch(
        `${fx.baseUrl}/api/v1/partners/prt-e2e/orders/summary`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      assert.equal(sumRes.status, 200);
      const sumJson = await sumRes.json();
      assert.equal(sumJson.data.confirmedCount, 1);
      assert.equal(sumJson.data.totalRevenueCents, 13500);
      assert.equal(sumJson.data.orders[0].total_cents, 13500);
    } finally {
      await fx.cleanup();
    }
  });

  test('4. Painel de Chaves (403 FEATURE_DISABLED), Idempotência Offline (X-Idempotency-Key), 409 SLOT_TAKEN e Webhooks HMAC', async () => {
    const fx = await createE2EFixture();
    try {
      const regRes = await fetch(`${fx.baseUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prt-flags',
          email: 'flags@autonmax.dev',
          password: 'Password@123',
          displayName: 'Flags Store',
        }),
      });
      const { token } = (await regRes.json()).data;

      // Enable webhooks & configure target URL
      await fetch(`${fx.baseUrl}/api/v1/partners/prt-flags/features`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ webhooks: true, orders: false }),
      });
      await fetch(`${fx.baseUrl}/api/v1/partners/prt-flags/webhooks`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ targetUrl: 'https://hooks.example.test/autonmax' }),
      });

      // Create SERVICE and PRODUCT
      await fetch(`${fx.baseUrl}/api/v1/partners/prt-flags/catalog`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          id: 'svc-flag',
          name: 'Atendimento VIP',
          type: 'SERVICE',
          priceCents: 10000,
          durationMinutes: 30,
        }),
      });
      await fetch(`${fx.baseUrl}/api/v1/partners/prt-flags/catalog`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          id: 'prd-flag',
          name: 'Produto Bloqueado',
          type: 'PRODUCT',
          priceCents: 2500,
        }),
      });

      // 4a. Disabled "orders" feature returns HTTP 403 FEATURE_DISABLED
      const blockedOrder = await fetch(
        `${fx.baseUrl}/api/v1/partners/prt-flags/orders`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            clientName: 'Cliente X',
            items: [{ itemId: 'prd-flag', qty: 1 }],
            confirmed: true,
          }),
        }
      );
      assert.equal(blockedOrder.status, 403);
      const blockedJson = await blockedOrder.json();
      assert.equal(blockedJson.error.code, 'FEATURE_DISABLED');

      // 4b. Offline Idempotency via X-Idempotency-Key returns original without duplicating
      const idemKey = 'offline-sync-uuid-001';
      const appt1 = await fetch(
        `${fx.baseUrl}/api/v1/partners/prt-flags/appointments`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            'X-Idempotency-Key': idemKey,
          },
          body: JSON.stringify({
            itemId: 'svc-flag',
            clientName: 'Ana Sync',
            dateStr: '2026-12-22',
            timeSlot: '16:00',
          }),
        }
      );
      assert.equal(appt1.status, 201);
      const appt1Json = await appt1.json();

      const apptReplay = await fetch(
        `${fx.baseUrl}/api/v1/partners/prt-flags/appointments`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            'X-Idempotency-Key': idemKey,
          },
          body: JSON.stringify({
            itemId: 'svc-flag',
            clientName: 'Ana Sync',
            dateStr: '2026-12-22',
            timeSlot: '16:00',
          }),
        }
      );
      assert.equal(apptReplay.status, 200);
      const apptReplayJson = await apptReplay.json();
      assert.equal(apptReplayJson.data.idempotent, true);
      assert.equal(apptReplayJson.data.appointmentId, appt1Json.data.appointmentId);

      // 4c. Different idempotency key on same occupied slot -> 409 SLOT_TAKEN
      const apptConflict = await fetch(
        `${fx.baseUrl}/api/v1/partners/prt-flags/appointments`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            'X-Idempotency-Key': 'offline-sync-uuid-002',
          },
          body: JSON.stringify({
            itemId: 'svc-flag',
            clientName: 'Outro Cliente',
            dateStr: '2026-12-22',
            timeSlot: '16:00',
          }),
        }
      );
      assert.equal(apptConflict.status, 409);
      const conflictJson = await apptConflict.json();
      assert.equal(conflictJson.error.code, 'SLOT_TAKEN');

      // 4d. Signed HMAC-SHA256 webhook delivered once (not on replay)
      assert.equal(fx.webhookCalls.length, 1);
      const wh = fx.webhookCalls[0];
      assert.equal(wh.body.eventType, 'appointment.confirmed');
      const expectedSig =
        'sha256=' +
        crypto
          .createHmac('sha256', fx.webhookSecret)
          .update(wh.rawBody, 'utf8')
          .digest('hex');
      assert.equal(wh.init.headers['X-Autonmax-Signature'], expectedSig);
    } finally {
      await fx.cleanup();
    }
  });

  test('5. Boot oficial (vnext/bin/start.js) + Rotas de Conversa/Soft-Pause + Encerramento limpo via LifecycleManager', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autonmax-l5-boot-'));
    const dbPath = path.join(tmpDir, 'boot.db');
    const sessionsDir = path.join(tmpDir, 'sessions');

    const bootCtx = await bootstrap({
      dbPath,
      sessionsDir,
      port: 0,
      host: '127.0.0.1',
      startWorker: false,
      installSignals: false,
      channelAdapter: {
        async connect() {},
        async disconnect() {},
        async getStatus() { return 'CONNECTED'; },
        async getQr() { return null; },
        async sendMessage() { return { messageId: 'm1', timestamp: new Date().toISOString() }; },
        async sendPresence() {},
        onMessage() { return () => {}; },
        async close() {},
      },
    });

    try {
      const hRes = await fetch(`${bootCtx.listenInfo.baseUrl}/health`);
      assert.equal(hRes.status, 200);

      // Register partner, create customer + conversation, test soft-pause & operator-message
      const regRes = await fetch(`${bootCtx.listenInfo.baseUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prt-boot',
          email: 'boot@autonmax.dev',
          password: 'Password@123',
          displayName: 'Boot Lab',
        }),
      });
      const { token } = (await regRes.json()).data;

      const custRepo = new CustomerRepository(bootCtx.dbManager);
      const convRepo = new ConversationRepository(bootCtx.dbManager);
      const cust = custRepo.upsert({
        partnerId: 'prt-boot',
        channel: 'whatsapp',
        externalId: '5511999990000@s.whatsapp.net',
        name: 'Helena',
      });
      const conv = convRepo.upsertConversation({
        partnerId: 'prt-boot',
        customerId: cust.id,
        channel: 'whatsapp',
        externalChatId: '5511999990000@s.whatsapp.net',
      });

      const pauseRes = await fetch(
        `${bootCtx.listenInfo.baseUrl}/api/v1/partners/prt-boot/conversations/${conv.id}/pause`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ paused: true }),
        }
      );
      assert.equal(pauseRes.status, 200);
      assert.equal((await pauseRes.json()).data.is_paused, 1);

      const opRes = await fetch(
        `${bootCtx.listenInfo.baseUrl}/api/v1/partners/prt-boot/conversations/${conv.id}/operator-message`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ text: 'Olá Helena, aqui é o gerente!' }),
        }
      );
      assert.equal(opRes.status, 201);

      const msgsRes = await fetch(
        `${bootCtx.listenInfo.baseUrl}/api/v1/partners/prt-boot/conversations/${conv.id}/messages`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      const msgsJson = await msgsRes.json();
      assert.equal(msgsJson.data.length, 1);
      assert.equal(msgsJson.data[0].role, 'operator');

      const shutdownResult = await bootCtx.lifecycle.shutdown('test-boot-done');
      assert.equal(shutdownResult.ok, true);
      assert.equal(bootCtx.dbManager.isOpen(), false);
    } finally {
      await bootCtx.lifecycle.shutdown('finally');
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('6. SERVE_STATIC_UI=true serve app-web/dist com fallback SPA e proteção contra path traversal', async () => {
    const tmpDist = fs.mkdtempSync(path.join(os.tmpdir(), 'autonmax-l5-static-'));
    fs.writeFileSync(path.join(tmpDist, 'index.html'), '<html><body>AUTONMAX SPA</body></html>');
    fs.mkdirSync(path.join(tmpDist, 'src', 'theme'), { recursive: true });
    fs.writeFileSync(path.join(tmpDist, 'src', 'theme', 'tokens.css'), ':root { --x: 1; }');

    const fx = await createE2EFixture();
    // Enable static UI serving on a dedicated server instance or directly on fx via clean toggle
    const staticServer = new GatewayServer({
      ...fx.lifecycle,
      dbManager: fx.dbManager,
      partnerRepository: fx.partnerRepository,
      authRepository: new AuthRepository(fx.dbManager),
      conversationRepository: new ConversationRepository(fx.dbManager),
      appointmentRepository: new AppointmentRepository(fx.dbManager),
      queueRepository: new QueueRepository(fx.dbManager),
      catalogService: new CatalogService({ dbManager: fx.dbManager }),
      bookingService: new BookingService({ dbManager: fx.dbManager }),
      orderService: new OrderService({ dbManager: fx.dbManager }),
      pdfService: new PdfService(),
      llmRouter: new LlmRouter({
        groqApiKey: 'test-groq-key',
        logger: { info() {}, warn() {}, error() {} },
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({
              choices: [{ message: { content: 'Online via mock Groq!' } }],
            });
          },
        }),
      }),
      agentEngine: fx.agentEngine,
      sessionManager: fx.sessionManager,
      pauseController: new PauseController({
        conversationRepository: new ConversationRepository(fx.dbManager),
      }),
      serveStaticUi: true,
      staticDistDir: tmpDist,
    });
    const info = await staticServer.listen({ port: 0, host: '127.0.0.1' });

    try {
      const rootRes = await fetch(`${info.baseUrl}/`);
      assert.equal(rootRes.status, 200);
      assert.match(rootRes.headers.get('cache-control') || '', /no-store/);
      assert.match(await rootRes.text(), /AUTONMAX SPA/);

      const cssRes = await fetch(`${info.baseUrl}/src/theme/tokens.css`);
      assert.equal(cssRes.status, 200);
      assert.match(cssRes.headers.get('content-type'), /text\/css/);
      assert.match(cssRes.headers.get('cache-control') || '', /no-store/);

      // SPA route fallback
      const spaRes = await fetch(`${info.baseUrl}/agenda/hoje`);
      assert.equal(spaRes.status, 200);
      assert.match(await spaRes.text(), /AUTONMAX SPA/);

      // API unknown route still returns JSON 404, not index.html
      const apiRes = await fetch(`${info.baseUrl}/api/v1/unknown`);
      assert.equal(apiRes.status, 404);
      assert.match(apiRes.headers.get('content-type'), /application\/json/);

      // Path traversal blocked
      const travRes = await fetch(`${info.baseUrl}/..%2Fpackage.json`);
      assert.equal(travRes.status, 403);

      // Partner config PUT/GET with logoDataUrl + readiness checks.llm + POST /api/v1/ai/test
      const regRes = await fetch(`${info.baseUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prt-onda1',
          email: 'onda1@autonmax.dev',
          password: 'Password@123',
          displayName: 'Onda 1 Studio',
        }),
      });
      assert.equal(regRes.status, 201);
      const token = (await regRes.json()).data.token;

      const putCfg = await fetch(`${info.baseUrl}/api/v1/partners/prt-onda1/config`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          logoDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
          personalityPrompt: 'Seja cordial.',
        }),
      });
      assert.equal(putCfg.status, 200);
      assert.equal((await putCfg.json()).data.logoDataUrl, 'data:image/png;base64,iVBORw0KGgo=');

      const readRes = await fetch(`${info.baseUrl}/api/v1/readiness`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(readRes.status, 200);
      const readJson = await readRes.json();
      assert.ok(readJson.data.checks.llm);
      assert.ok(readJson.data.checks.llm.models);

      const aiTestRes = await fetch(`${info.baseUrl}/api/v1/ai/test`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ message: 'Oi' }),
      });
      assert.equal(aiTestRes.status, 200);
      const aiTestJson = await aiTestRes.json();
      assert.equal(aiTestJson.ok, true);
      assert.equal(typeof aiTestJson.data.status, 'string');
    } finally {
      await staticServer.close();
      await fx.cleanup();
      fs.rmSync(tmpDist, { recursive: true, force: true });
    }
  });

  test('7. E2E Salvar Alterações do Max: persiste TODOS os campos PME, textos puros, logo, PDFs e imagens no SQLite', async () => {
    const fx = await createE2EFixture();
    const { mountAutonmaxUI } = require('../app-web/src/config/FrontendInitConfig');

    try {
      const regRes = await fetch(`${fx.baseUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prt-full-pme',
          email: 'fullpme@autonmax.dev',
          password: 'Password@123',
          displayName: 'Empresa Inicial',
        }),
      });
      assert.equal(regRes.status, 201);
      const { token } = (await regRes.json()).data;

      const fullPayload = {
        displayName: 'SoftHouse AUTONMAX',
        storeSegment: 'Software & Automação',
        ownerJid: '5511999887766',
        welcomeMessage: 'Olá! Seja bem-vindo à SoftHouse AUTONMAX.',
        logoDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
        personalityPrompt: 'Atenda de forma técnica, objetiva e cordial.',
        businessRules: 'Suporte 24/7; garantia de 30 dias em licenças.',
        workingHours: 'Segunda a Sexta das 08:00 às 19:00',
        policies: 'Reembolso integral em até 7 dias corridos via Pix.',
        pdfFiles: [
          { name: 'tabela_planos.pdf', dataUrl: 'data:application/pdf;base64,JVBERi0xLjQ=' },
          { name: 'manual_implantacao.pdf', dataUrl: 'data:application/pdf;base64,JVBERi0xLjU=' },
        ],
        imageFiles: [
          { name: 'tela_dashboard.png', dataUrl: 'data:image/png;base64,AAAA' },
          { name: 'fluxo_whatsapp.jpg', dataUrl: 'data:image/jpeg;base64,BBBB' },
          { name: 'arquitetura.png', dataUrl: 'data:image/png;base64,CCCC' },
        ],
        activeStatus: 'ACTIVE',
      };

      const putRes = await fetch(`${fx.baseUrl}/api/v1/partners/prt-full-pme/config`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(fullPayload),
      });
      assert.equal(putRes.status, 200);
      const putJson = await putRes.json();
      assert.equal(putJson.ok, true);

      // Re-fetch via GET (simulando F5 / recarga da página)
      const getRes = await fetch(`${fx.baseUrl}/api/v1/partners/prt-full-pme/config`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(getRes.status, 200);
      const saved = (await getRes.json()).data;

      assert.equal(saved.displayName, fullPayload.displayName);
      assert.equal(saved.storeSegment, fullPayload.storeSegment);
      assert.equal(saved.ownerJid, fullPayload.ownerJid);
      assert.equal(saved.welcomeMessage, fullPayload.welcomeMessage);
      assert.equal(saved.logoDataUrl, fullPayload.logoDataUrl);
      assert.equal(saved.personalityPrompt, fullPayload.personalityPrompt);
      assert.equal(saved.businessRules, fullPayload.businessRules);
      assert.equal(saved.workingHours, fullPayload.workingHours);
      assert.equal(saved.policies, fullPayload.policies);
      assert.equal(saved.activeStatus, 'ACTIVE');
      assert.equal(saved.pdfFiles.length, 2);
      assert.equal(saved.pdfFiles[0].name, 'tabela_planos.pdf');
      assert.equal(saved.pdfFiles[1].name, 'manual_implantacao.pdf');
      assert.equal(saved.imageFiles.length, 3);
      assert.equal(saved.imageFiles[0].name, 'tela_dashboard.png');
      assert.equal(saved.imageFiles[2].name, 'arquitetura.png');

      // Confirma persistência direta no SQLite
      const dbRow = fx.partnerRepository.findById('prt-full-pme');
      assert.equal(dbRow.display_name, fullPayload.displayName);
      assert.equal(dbRow.store_segment, fullPayload.storeSegment);
      assert.equal(dbRow.owner_jid, fullPayload.ownerJid);
      assert.equal(dbRow.welcome_message, fullPayload.welcomeMessage);
      assert.equal(dbRow.logo_data_url, fullPayload.logoDataUrl);
      assert.equal(dbRow.personality_prompt, fullPayload.personalityPrompt);
      assert.equal(dbRow.business_rules, fullPayload.businessRules);
      assert.equal(dbRow.working_hours, fullPayload.workingHours);
      assert.equal(dbRow.policies, fullPayload.policies);
      assert.equal(dbRow.pdf_files.length, 2);
      assert.equal(dbRow.image_files.length, 3);
      assert.equal(dbRow.is_active, 1);

      // Valida renderização completa no DashboardView após reload
      const ui = mountAutonmaxUI(
        { innerHTML: '', style: { setProperty() {} } },
        { shell_enabled: false, ui_mode: 'guided' }
      );
      try {
        const dashHtml = ui.render({
          dashboard: {
            partner: saved,
            pmeSaveFeedback: {
              ok: true,
              message: 'Alterações do Max salvas no banco com sucesso!',
            },
          },
        });
        assert.match(dashHtml, /SoftHouse AUTONMAX/);
        assert.match(dashHtml, /Software &amp; Automação/);
        assert.match(dashHtml, /5511999887766/);
        assert.match(dashHtml, /Seja bem-vindo à SoftHouse AUTONMAX/);
        assert.match(dashHtml, /Atenda de forma técnica/);
        assert.match(dashHtml, /Suporte 24\/7/);
        assert.match(dashHtml, /Segunda a Sexta das 08:00 às 19:00/);
        assert.match(dashHtml, /Reembolso integral em até 7 dias/);
        assert.match(dashHtml, /tabela_planos\.pdf/);
        assert.match(dashHtml, /manual_implantacao\.pdf/);
        assert.match(dashHtml, /tela_dashboard\.png/);
        assert.match(dashHtml, /arquitetura\.png/);
        assert.match(dashHtml, /PDFs 2\/5 & Imagens 3\/10/);
        assert.match(dashHtml, /data-pme-save-feedback="true"/);
      } finally {
        ui.unmount();
      }

      // Valida limite >5 PDFs retorna 400
      const overPdfRes = await fetch(`${fx.baseUrl}/api/v1/partners/prt-full-pme/config`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          pdfFiles: Array.from({ length: 6 }, (_, i) => ({ name: `p${i}.pdf`, dataUrl: 'x' })),
        }),
      });
      assert.equal(overPdfRes.status, 400);
    } finally {
      await fx.cleanup();
    }
  });

  test('8. KeepAliveService respeita RENDER_EXTERNAL_URL, não roda sem URL ou em NODE_ENV=test e encerra limpo via LifecycleManager', async () => {
    assert.equal(KeepAliveService.DEFAULT_KEEP_ALIVE_INTERVAL_MS, 420_000);

    // 1. Sem URL configurada -> não inicia
    const noUrlKa = new KeepAliveService({
      targetUrl: '',
      nodeEnv: 'production',
      fetchImpl: async () => ({ ok: true, status: 200 }),
    });
    assert.equal(noUrlKa.intervalMs, 420_000);
    const noUrlStart = noUrlKa.start();
    assert.equal(noUrlStart.started, false);
    assert.equal(noUrlStart.reason, 'NO_TARGET_URL');

    // 2. Em NODE_ENV=test (sem enabled=true) -> não inicia mesmo com URL
    const testEnvKa = new KeepAliveService({
      targetUrl: 'https://autonmax-vnext-free.onrender.com',
      nodeEnv: 'test',
      fetchImpl: async () => ({ ok: true, status: 200 }),
    });
    const testStart = testEnvKa.start();
    assert.equal(testStart.started, false);
    assert.equal(testStart.reason, 'TEST_ENVIRONMENT');

    // 3. Com RENDER_EXTERNAL_URL em produção -> normaliza /health, pinga e para limpo via LifecycleManager
    const pingedUrls = [];
    const ka = new KeepAliveService({
      targetUrl: 'https://autonmax-vnext-free.onrender.com/',
      intervalMs: 30,
      timeoutMs: 1000,
      nodeEnv: 'production',
      fetchImpl: async (url, init) => {
        pingedUrls.push({ url, hasSignal: Boolean(init?.signal) });
        return { ok: true, status: 200 };
      },
    });
    const lifecycle = new LifecycleManager({ drainTimeoutMs: 1000 });
    lifecycle.register('keep-alive', () => ka.stop());

    try {
      const started = ka.start();
      assert.equal(started.started, true);
      assert.equal(started.targetUrl, 'https://autonmax-vnext-free.onrender.com/health');

      await new Promise((r) => setTimeout(r, 80));
      assert.ok(pingedUrls.length >= 1, 'Expected at least 1 keep-alive ping');
      assert.equal(pingedUrls[0].url, 'https://autonmax-vnext-free.onrender.com/health');
      assert.equal(pingedUrls[0].hasSignal, true);

      const shutdownRes = await lifecycle.shutdown('test-keepalive-stop');
      assert.equal(shutdownRes.ok, true);
      assert.equal(ka.getStatus().running, false);

      const countAfterStop = pingedUrls.length;
      await new Promise((r) => setTimeout(r, 70));
      assert.equal(pingedUrls.length, countAfterStop, 'Timer must stop after LifecycleManager shutdown');
    } finally {
      await lifecycle.shutdown('finally');
    }
  });

  test('9. Persistência de Conta & SQLite: seed idempotente (ADMIN_EMAIL/ADMIN_PASSWORD), JWT 30 dias e recuperação via SqliteResilienceService shadow backup', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autonmax-l5-persist-'));
    const dbPath = path.join(tmpDir, 'persist.db');
    const sessionsDir = path.join(tmpDir, 'sessions');

    const mockAdapter = {
      async connect() {},
      async disconnect() {},
      async getStatus() { return 'DISCONNECTED'; },
      async getQr() { return null; },
      async sendMessage() { return { messageId: 'm1', timestamp: new Date().toISOString() }; },
      async sendPresence() {},
      onMessage() { return () => {}; },
      async close() {},
    };

    const boot1 = await bootstrap({
      dbPath,
      sessionsDir,
      port: 0,
      host: '127.0.0.1',
      startWorker: false,
      startWatchdog: false,
      startKeepAlive: false,
      enableSqliteBackup: true,
      dbBackupIntervalMs: 60_000,
      installSignals: false,
      adminEmail: 'owner@autonmax.dev',
      adminPassword: 'StrongPassword@2026',
      adminDisplayName: 'Barbearia Soberana',
      adminStoreSegment: 'Beleza',
      adminPartnerId: 'prt-admin-seed',
      channelAdapter: mockAdapter,
    });

    try {
      assert.equal(boot1.seededPartner.seeded, true);
      assert.equal(boot1.seededPartner.partner.id, 'prt-admin-seed');

      // Login imediato com a conta semeada + verificação de JWT 30 dias
      const loginRes = await fetch(`${boot1.listenInfo.baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'owner@autonmax.dev',
          password: 'StrongPassword@2026',
        }),
      });
      assert.equal(loginRes.status, 200);
      const loginJson = await loginRes.json();
      assert.equal(loginJson.data.partner.id, 'prt-admin-seed');
      const ttlMs = loginJson.data.expiresAt - Date.now();
      assert.ok(ttlMs > 29 * 24 * 60 * 60 * 1000, `Expected ~30-day JWT TTL, got ${ttlMs}ms`);

      // Personaliza perfil PME para confirmar que re-boot idempotente não sobrescreve dados
      const updateRes = await fetch(
        `${boot1.listenInfo.baseUrl}/api/v1/partners/prt-admin-seed/config`,
        {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${loginJson.data.token}`,
          },
          body: JSON.stringify({ displayName: 'Barbearia Customizada' }),
        }
      );
      assert.equal(updateRes.status, 200);

      // Shutdown grava shadow backup e fecha SQLite com WAL checkpoint
      await boot1.lifecycle.shutdown('persist-restart');
      const shadowPath = SqliteResilienceService.resolveShadowPath(dbPath);
      assert.equal(fs.existsSync(shadowPath), true);

      // Simula corrupção/perda do arquivo principal e confirma restauração automática via shadow backup no boot 2
      fs.rmSync(dbPath, { force: true });
      assert.equal(fs.existsSync(dbPath), false);

      const boot2 = await bootstrap({
        dbPath,
        sessionsDir,
        port: 0,
        host: '127.0.0.1',
        startWorker: false,
        startWatchdog: false,
        startKeepAlive: false,
        enableSqliteBackup: false,
        installSignals: false,
        adminEmail: 'owner@autonmax.dev',
        adminPassword: 'StrongPassword@2026',
        adminDisplayName: 'Barbearia Soberana',
        adminPartnerId: 'prt-admin-seed',
        channelAdapter: mockAdapter,
      });

      try {
        assert.equal(boot2.seededPartner.seeded, false);
        assert.equal(boot2.seededPartner.reason, 'ALREADY_EXISTS');
        assert.equal(boot2.seededPartner.partner.display_name, 'Barbearia Customizada');
      } finally {
        await boot2.lifecycle.shutdown('boot2-cleanup');
      }
    } finally {
      await boot1.lifecycle.shutdown('boot1-finally');
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('10. Novo parceiro nasce com DEFAULT_AGNOSTIC_SALES_PROMPT & POST /specialize-prompt respeita auth, isolamento, validação e não salva antes do PUT', async () => {
    const routerCalls = [];
    const fx = await createE2EFixture({
      nowFn: () => new Date('2026-12-03T14:00:00-03:00'),
      llmRouter: {
        circuitBreaker: {},
        async generate(params) {
          routerCalls.push(params);
          return {
            ok: true,
            status: 'SUCCESS',
            providerUsed: 'gemini',
            model: 'gemini-3-flash-preview',
            text: JSON.stringify({
              postura_especialista: 'Especialista acolhedor em estética automotiva com linguagem acessível.',
              dominio_tecnico_pratico: 'Domina proteção de pintura, higienização interna e avaliação de estado do verniz.',
              duvidas_e_dores_comuns: 'Dúvidas sobre tempo de serviço, durabilidade da vitrificação e cuidados pós-lavagem.',
              limites_eticos_do_segmento: 'Nunca promete remoção total de riscos profundos sem inspeção presencial da lataria.',
            }),
            toolCalls: [],
          };
        },
      },
    });

    try {
      // 1. Registrar novo parceiro sem personalityPrompt -> nasce com DEFAULT_AGNOSTIC_SALES_PROMPT
      const regRes = await fetch(`${fx.baseUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prt-spec-1',
          email: 'spec@autonmax.dev',
          password: 'Password@123',
          displayName: 'Studio Auto Brilho',
          storeSegment: 'Estética Automotiva',
        }),
      });
      assert.equal(regRes.status, 201);
      const regJson = await regRes.json();
      const token = regJson.data.token;
      assert.equal(regJson.data.partner.personality_prompt, DEFAULT_AGNOSTIC_SALES_PROMPT);

      // Cadastra item no catálogo com preço para validar que o preço NÃO vaza na chamada do compilador
      const catRes = await fetch(`${fx.baseUrl}/api/v1/partners/prt-spec-1/catalog`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          id: 'svc-vitrif',
          name: 'Vitrificação Cerâmica',
          type: 'SERVICE',
          priceCents: 129900,
          durationMinutes: 180,
        }),
      });
      assert.equal(catRes.status, 201);

      // 2. 401 sem token
      const unauthRes = await fetch(`${fx.baseUrl}/api/v1/partners/prt-spec-1/specialize-prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ businessName: 'Studio Auto Brilho', segment: 'Estética Automotiva' }),
      });
      assert.equal(unauthRes.status, 401);

      // 3. 403 para outro partnerId
      const crossRes = await fetch(`${fx.baseUrl}/api/v1/partners/other-partner/specialize-prompt`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ businessName: 'Studio Auto Brilho', segment: 'Estética Automotiva' }),
      });
      assert.equal(crossRes.status, 403);

      // 4. 400 sem businessName ou segment
      const badRes = await fetch(`${fx.baseUrl}/api/v1/partners/prt-spec-1/specialize-prompt`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ businessName: 'Studio Auto Brilho', segment: '' }),
      });
      assert.equal(badRes.status, 400);
      const badJson = await badRes.json();
      assert.equal(badJson.error.code, 'VALIDATION_ERROR');

      // 5. 200 retorna compiledPrompt + layers + providerUsed + charCount sem salvar no SQLite
      const okRes = await fetch(`${fx.baseUrl}/api/v1/partners/prt-spec-1/specialize-prompt`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          businessName: 'Studio Auto Brilho',
          segment: 'Estética Automotiva',
          differentiators: 'Garantia de 2 anos e leva-e-traz gratuito.',
        }),
      });
      assert.equal(okRes.status, 200);
      const okJson = await okRes.json();
      assert.equal(okJson.ok, true);
      assert.equal(okJson.data.providerUsed, 'gemini');
      assert.equal(okJson.data.charCount, okJson.data.compiledPrompt.length);
      assert.match(okJson.data.compiledPrompt, /Studio Auto Brilho/);
      assert.match(okJson.data.compiledPrompt, /Estética Automotiva/);
      assert.match(okJson.data.compiledPrompt, /Garantia de 2 anos/);
      assert.equal(okJson.data.compiledPrompt.includes(DEFAULT_AGNOSTIC_SALES_PROMPT), true);

      // Confirma que o catálogo foi enviado apenas com nome/tipo (sem preço 129900)
      assert.equal(routerCalls.length, 1);
      assert.match(routerCalls[0].userMessage, /Vitrificação Cerâmica \(SERVICE\)/);
      assert.equal(routerCalls[0].userMessage.includes('129900'), false);

      // Confirma que o SQLite NÃO foi alterado antes do PUT /config
      const dbBeforePut = fx.partnerRepository.findById('prt-spec-1');
      assert.equal(dbBeforePut.personality_prompt, DEFAULT_AGNOSTIC_SALES_PROMPT);
    } finally {
      await fx.cleanup();
    }
  });

  test('8. Handoff Humano + Auto-Pause Pós-Venda E2E: DELIVERY, PICKUP, fora do horário, softPause=false, falhas e book_service', async () => {
    async function setupPartnerAndProduct(fx, { id, email, displayName, softPause = true, afterHours = false }) {
      const regRes = await fetch(`${fx.baseUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id,
          email,
          password: 'Password@123',
          displayName,
        }),
      });
      assert.equal(regRes.status, 201);
      const { token } = (await regRes.json()).data;

      if (!softPause) {
        await fetch(`${fx.baseUrl}/api/v1/partners/${id}/features`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ softPause: false }),
        });
      }

      if (afterHours) {
        await fetch(`${fx.baseUrl}/api/v1/partners/${id}/storefront/config`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ manualClosedOverride: true, slug: `${id}-loja` }),
        });
      }

      await fetch(`${fx.baseUrl}/api/v1/partners/${id}/catalog`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          id: `prd-${id}`,
          name: 'Kit Artesanal',
          type: 'PRODUCT',
          priceCents: 5000,
        }),
      });
      await fetch(`${fx.baseUrl}/api/v1/partners/${id}/catalog`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          id: `svc-${id}`,
          name: 'Consultoria Rápida',
          type: 'SERVICE',
          priceCents: 8000,
          durationMinutes: 30,
        }),
      });

      await fetch(`${fx.baseUrl}/api/v1/channels/sessions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ partnerId: id, lineId: 'default' }),
      });

      return { token };
    }

    const emitInbound = async (fx, { msgId, jid, pushName, text }) => {
      fx.mockSock.ev.emit('messages.upsert', {
        type: 'notify',
        messages: [
          {
            key: { id: msgId, fromMe: false, remoteJid: jid },
            pushName,
            message: { conversation: text },
          },
        ],
      });
      await new Promise((r) => setTimeout(r, 90));
      return fx.outboxWorker.processOnce();
    };

    // Cenário 1: DELIVERY em horário comercial -> comprovante + handoff + auto-pause + silêncio na 2ª msg + retomada
    let llmCalls1 = 0;
    let step1 = 0;
    const fx1 = await createE2EFixture({
      nowFn: () => new Date('2026-12-03T14:00:00-03:00'),
      llmRouter: {
        circuitBreaker: {},
        async generate() {
          llmCalls1 += 1;
          step1 += 1;
          if (step1 === 1) {
            return {
              ok: true,
              status: 'SUCCESS',
              providerUsed: 'mock',
              model: 'm1',
              text: '',
              toolCalls: [
                {
                  id: 'tc_del_1',
                  name: 'create_order',
                  arguments: {
                    items: [{ item_id: 'prd-prt-del', qty: 1 }],
                    client_name: 'Ana Delivery',
                    delivery_type: 'DELIVERY',
                    address: 'Rua das Palmeiras, 200 - Centro',
                    payment_method: 'PIX',
                    confirmed: true,
                  },
                },
              ],
            };
          }
          if (step1 === 2) {
            return {
              ok: true,
              status: 'SUCCESS',
              providerUsed: 'mock',
              model: 'm1',
              text: 'Pedido confirmado!',
              toolCalls: [],
            };
          }
          return {
            ok: true,
            status: 'SUCCESS',
            providerUsed: 'mock',
            model: 'm1',
            text: 'Olá novamente! IA retomada.',
            toolCalls: [],
          };
        },
      },
    });
    try {
      const { token } = await setupPartnerAndProduct(fx1, {
        id: 'prt-del',
        email: 'del@autonmax.dev',
        displayName: 'Loja Delivery',
      });
      fx1.baileysAdapter.partnerIdResolver = () => 'prt-del';

      const jid = '5511911110001@s.whatsapp.net';
      const deliv1 = await emitInbound(fx1, {
        msgId: 'wa-del-1',
        jid,
        pushName: 'Ana Delivery',
        text: 'Pode fechar entrega na Rua das Palmeiras, 200 no Pix!',
      });
      assert.equal(deliv1.sent, 1);
      assert.equal(fx1.sentSockets.length, 1);
      const sentText1 = fx1.sentSockets[0].content.text;
      assert.match(sentText1, /\[COMPROVANTE OFICIAL DE PEDIDO\]/);
      assert.match(sentText1, /Atendimento encaminhado para nossa equipe humana/);
      assert.match(sentText1, /combinar a entrega/);
      assert.match(sentText1, /assistente autom[aá]tico ficar[aá] pausado/);

      const convAfterOrder = fx1.conversationRepository.findByExternalChat(
        'prt-del',
        'whatsapp',
        jid
      );
      assert.equal(convAfterOrder.is_paused, 1);
      assert.equal(convAfterOrder.human_requested, 1);

      const callsBeforeSecondMsg = llmCalls1;
      const deliv2 = await emitInbound(fx1, {
        msgId: 'wa-del-2',
        jid,
        pushName: 'Ana Delivery',
        text: 'Pode entregar depois das 15h por favor',
      });
      assert.equal(deliv2.sent, 0);
      assert.equal(llmCalls1, callsBeforeSecondMsg, 'AgentEngine não pode ser acionado durante Soft-Pause pós-venda');

      const convDuringPause = fx1.conversationRepository.findById(convAfterOrder.id, {
        partnerId: 'prt-del',
      });
      assert.equal(convDuringPause.paused_context.length, 1);
      assert.equal(convDuringPause.paused_context[0].text, 'Pode entregar depois das 15h por favor');

      // Operador retoma a IA via REST -> 3ª mensagem volta a acionar o AgentEngine
      const resumeRes = await fetch(
        `${fx1.baseUrl}/api/v1/partners/prt-del/conversations/${convAfterOrder.id}/pause`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ paused: false }),
        }
      );
      assert.equal(resumeRes.status, 200);
      assert.equal((await resumeRes.json()).data.is_paused, 0);

      const deliv3 = await emitInbound(fx1, {
        msgId: 'wa-del-3',
        jid,
        pushName: 'Ana Delivery',
        text: 'Tudo certo por aí?',
      });
      assert.equal(deliv3.sent, 1);
      assert.ok(llmCalls1 > callsBeforeSecondMsg);
    } finally {
      await fx1.cleanup();
    }

    // Cenário 2: PICKUP em horário comercial -> "combinar a retirada" + auto-pause
    let step2 = 0;
    const fx2 = await createE2EFixture({
      nowFn: () => new Date('2026-12-03T14:00:00-03:00'),
      llmRouter: {
        circuitBreaker: {},
        async generate() {
          step2 += 1;
          if (step2 === 1) {
            return {
              ok: true,
              status: 'SUCCESS',
              providerUsed: 'mock',
              model: 'm1',
              text: '',
              toolCalls: [
                {
                  id: 'tc_pick_1',
                  name: 'create_order',
                  arguments: {
                    items: [{ item_id: 'prd-prt-pick', qty: 1 }],
                    client_name: 'Bruno Retirada',
                    delivery_type: 'PICKUP',
                    payment_method: 'PIX',
                    confirmed: true,
                  },
                },
              ],
            };
          }
          return {
            ok: true,
            status: 'SUCCESS',
            providerUsed: 'mock',
            model: 'm1',
            text: 'Pedido para retirada confirmado!',
            toolCalls: [],
          };
        },
      },
    });
    try {
      await setupPartnerAndProduct(fx2, {
        id: 'prt-pick',
        email: 'pick@autonmax.dev',
        displayName: 'Loja Retirada',
      });
      fx2.baileysAdapter.partnerIdResolver = () => 'prt-pick';

      const jid = '5511911110002@s.whatsapp.net';
      const deliv = await emitInbound(fx2, {
        msgId: 'wa-pick-1',
        jid,
        pushName: 'Bruno Retirada',
        text: 'Vou retirar na loja e pagar no Pix, confirmado!',
      });
      assert.equal(deliv.sent, 1);
      assert.match(fx2.sentSockets[0].content.text, /\[COMPROVANTE OFICIAL DE PEDIDO\]/);
      assert.match(fx2.sentSockets[0].content.text, /combinar a retirada/);
      const conv = fx2.conversationRepository.findByExternalChat('prt-pick', 'whatsapp', jid);
      assert.equal(conv.is_paused, 1);
      assert.equal(conv.human_requested, 1);
    } finally {
      await fx2.cleanup();
    }

    // Cenário 3: Fora do horário (after_hours_flag = true) -> menciona next_open_label + pausa normalmente
    let step3 = 0;
    const fx3 = await createE2EFixture({
      nowFn: () => new Date('2026-12-03T14:00:00-03:00'),
      llmRouter: {
        circuitBreaker: {},
        async generate() {
          step3 += 1;
          if (step3 === 1) {
            return {
              ok: true,
              status: 'SUCCESS',
              providerUsed: 'mock',
              model: 'm1',
              text: '',
              toolCalls: [
                {
                  id: 'tc_ah_1',
                  name: 'create_order',
                  arguments: {
                    items: [{ item_id: 'prd-prt-ah', qty: 1 }],
                    client_name: 'Carla Noturna',
                    delivery_type: 'DELIVERY',
                    address: 'Av Brasil, 900 - Centro',
                    payment_method: 'PIX',
                    confirmed: true,
                  },
                },
              ],
            };
          }
          return {
            ok: true,
            status: 'SUCCESS',
            providerUsed: 'mock',
            model: 'm1',
            text: 'Pedido registrado!',
            toolCalls: [],
          };
        },
      },
    });
    try {
      await setupPartnerAndProduct(fx3, {
        id: 'prt-ah',
        email: 'ah@autonmax.dev',
        displayName: 'Loja Feriado',
        afterHours: true,
      });
      fx3.baileysAdapter.partnerIdResolver = () => 'prt-ah';

      const jid = '5511911110003@s.whatsapp.net';
      const deliv = await emitInbound(fx3, {
        msgId: 'wa-ah-1',
        jid,
        pushName: 'Carla Noturna',
        text: 'Quero entrega na Av Brasil, 900 no Pix, confirmado!',
      });
      assert.equal(deliv.sent, 1);
      const txt = fx3.sentSockets[0].content.text;
      assert.match(txt, /Aviso de Horário:/);
      assert.match(txt, /assim que iniciarmos o expediente \(amanhã \(sexta-feira\) a partir das 08:00\)/);
      assert.match(txt, /combinar a entrega/);
      assert.match(txt, /Enquanto isso, o assistente autom[aá]tico ficar[aá] pausado/);

      const conv = fx3.conversationRepository.findByExternalChat('prt-ah', 'whatsapp', jid);
      assert.equal(conv.is_paused, 1);
      assert.equal(conv.human_requested, 1);
    } finally {
      await fx3.cleanup();
    }

    // Cenário 4: softPause = false -> sem aviso de handoff, sem auto-pause, 2º turno continua ativo
    let step4 = 0;
    const fx4 = await createE2EFixture({
      nowFn: () => new Date('2026-12-03T14:00:00-03:00'),
      llmRouter: {
        circuitBreaker: {},
        async generate() {
          step4 += 1;
          if (step4 === 1) {
            return {
              ok: true,
              status: 'SUCCESS',
              providerUsed: 'mock',
              model: 'm1',
              text: '',
              toolCalls: [
                {
                  id: 'tc_sp_off',
                  name: 'create_order',
                  arguments: {
                    items: [{ item_id: 'prd-prt-spoff', qty: 1 }],
                    client_name: 'Diego Flag',
                    delivery_type: 'PICKUP',
                    payment_method: 'PIX',
                    confirmed: true,
                  },
                },
              ],
            };
          }
          if (step4 === 2) {
            return {
              ok: true,
              status: 'SUCCESS',
              providerUsed: 'mock',
              model: 'm1',
              text: 'Pedido fechado!',
              toolCalls: [],
            };
          }
          return {
            ok: true,
            status: 'SUCCESS',
            providerUsed: 'mock',
            model: 'm1',
            text: 'Posso ajudar com mais alguma coisa!',
            toolCalls: [],
          };
        },
      },
    });
    try {
      await setupPartnerAndProduct(fx4, {
        id: 'prt-spoff',
        email: 'spoff@autonmax.dev',
        displayName: 'Loja Sem SoftPause',
        softPause: false,
      });
      fx4.baileysAdapter.partnerIdResolver = () => 'prt-spoff';

      const jid = '5511911110004@s.whatsapp.net';
      const deliv1 = await emitInbound(fx4, {
        msgId: 'wa-spoff-1',
        jid,
        pushName: 'Diego Flag',
        text: 'Fechar 1 kit retirada no Pix',
      });
      assert.equal(deliv1.sent, 1);
      assert.match(fx4.sentSockets[0].content.text, /\[COMPROVANTE OFICIAL DE PEDIDO\]/);
      assert.equal(
        fx4.sentSockets[0].content.text.includes('Atendimento encaminhado para nossa equipe humana'),
        false
      );
      const conv = fx4.conversationRepository.findByExternalChat('prt-spoff', 'whatsapp', jid);
      assert.equal(conv.is_paused, 0);
      assert.equal(conv.human_requested, 0);

      const deliv2 = await emitInbound(fx4, {
        msgId: 'wa-spoff-2',
        jid,
        pushName: 'Diego Flag',
        text: 'Quero tirar uma dúvida',
      });
      assert.equal(deliv2.sent, 1);
      assert.match(fx4.sentSockets[1].content.text, /Posso ajudar com mais alguma coisa/);
    } finally {
      await fx4.cleanup();
    }

    // Cenário 5 & 6: MISSING_CHECKOUT_FIELDS, PRICE_HALLUCINATION e book_service não pausam a conversa
    let mode5 = 'missing';
    let step5 = 0;
    const fx5 = await createE2EFixture({
      nowFn: () => new Date('2026-12-03T14:00:00-03:00'),
      llmRouter: {
        circuitBreaker: {},
        async generate() {
          step5 += 1;
          if (mode5 === 'missing') {
            if (step5 === 1) {
              return {
                ok: true,
                status: 'SUCCESS',
                providerUsed: 'mock',
                model: 'm1',
                text: '',
                toolCalls: [
                  {
                    id: 'tc_miss_e2e',
                    name: 'create_order',
                    arguments: {
                      items: [{ item_id: 'prd-prt-nopause', qty: 1 }],
                      client_name: 'Eva',
                      confirmed: true,
                    },
                  },
                ],
              };
            }
            return {
              ok: true,
              status: 'SUCCESS',
              providerUsed: 'mock',
              model: 'm1',
              text: 'Prefere entrega ou retirada e qual forma de pagamento?',
              toolCalls: [],
            };
          }
          if (mode5 === 'hallucination') {
            if (step5 === 1) {
              return {
                ok: true,
                status: 'SUCCESS',
                providerUsed: 'mock',
                model: 'm1',
                text: '',
                toolCalls: [
                  {
                    id: 'tc_hall_e2e',
                    name: 'create_order',
                    arguments: {
                      items: [{ item_id: 'prd-prt-nopause', qty: 1 }],
                      client_name: 'Eva',
                      delivery_type: 'PICKUP',
                      payment_method: 'PIX',
                      confirmed: true,
                    },
                  },
                ],
              };
            }
            return {
              ok: true,
              status: 'SUCCESS',
              providerUsed: 'mock',
              model: 'm1',
              text: 'Pedido fechado por R$ 1,00!',
              toolCalls: [],
            };
          }
          // mode5 === 'booking'
          if (step5 === 1) {
            return {
              ok: true,
              status: 'SUCCESS',
              providerUsed: 'mock',
              model: 'm1',
              text: '',
              toolCalls: [
                {
                  id: 'tc_book_e2e',
                  name: 'book_service',
                  arguments: {
                    item_id: 'svc-prt-nopause',
                    date_str: '2026-12-18',
                    time_slot: '10:00',
                    client_name: 'Eva',
                    confirmed: true,
                  },
                },
              ],
            };
          }
          return {
            ok: true,
            status: 'SUCCESS',
            providerUsed: 'mock',
            model: 'm1',
            text: 'Consultoria agendada!',
            toolCalls: [],
          };
        },
      },
    });
    try {
      await setupPartnerAndProduct(fx5, {
        id: 'prt-nopause',
        email: 'nopause@autonmax.dev',
        displayName: 'Loja Sem Pausa Indevida',
      });
      fx5.baileysAdapter.partnerIdResolver = () => 'prt-nopause';

      const jid = '5511911110005@s.whatsapp.net';

      // 5a. MISSING_CHECKOUT_FIELDS
      const dMiss = await emitInbound(fx5, {
        msgId: 'wa-np-1',
        jid,
        pushName: 'Eva',
        text: 'Quero 1 kit',
      });
      assert.equal(dMiss.sent, 1);
      assert.equal(
        fx5.conversationRepository.findByExternalChat('prt-nopause', 'whatsapp', jid).is_paused,
        0
      );

      // 5b. AtomicOutputGuard block (PRICE_HALLUCINATION)
      mode5 = 'hallucination';
      step5 = 0;
      const dHall = await emitInbound(fx5, {
        msgId: 'wa-np-2',
        jid,
        pushName: 'Eva',
        text: 'Retirada no pix',
      });
      assert.equal(dHall.sent, 1);
      const convAfterHall = fx5.conversationRepository.findByExternalChat('prt-nopause', 'whatsapp', jid);
      assert.equal(convAfterHall.is_paused, 0);
      assert.equal(convAfterHall.human_requested, 0);

      // 6. book_service
      mode5 = 'booking';
      step5 = 0;
      const dBook = await emitInbound(fx5, {
        msgId: 'wa-np-3',
        jid,
        pushName: 'Eva',
        text: 'Quero agendar consultoria dia 18/12/2026 às 10:00',
      });
      assert.equal(dBook.sent, 1);
      const bookMsg = fx5.sentSockets[fx5.sentSockets.length - 1].content.text;
      assert.match(bookMsg, /\[COMPROVANTE OFICIAL DE AGENDAMENTO\]/);
      assert.equal(bookMsg.includes('Atendimento encaminhado para nossa equipe humana'), false);
      const convAfterBook = fx5.conversationRepository.findByExternalChat('prt-nopause', 'whatsapp', jid);
      assert.equal(convAfterBook.is_paused, 0);
      assert.equal(convAfterBook.human_requested, 0);
    } finally {
      await fx5.cleanup();
    }
  });

  test('15. E2E Soft-Pause por solicitação do cliente ("atendimento humano"): atalho zero-LLM, fora do expediente, retomada sem falso positivo e softPause=false', async () => {
    async function setupHumanPartner(fx, { id, email, displayName, afterHours = false, softPause = true }) {
      const regRes = await fetch(`${fx.baseUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id,
          email,
          password: 'Password@123',
          displayName,
        }),
      });
      assert.equal(regRes.status, 201);
      const token = (await regRes.json()).data.token;

      const cfgRes = await fetch(`${fx.baseUrl}/api/v1/partners/${id}/config`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          workingHours: {
            days: [1, 2, 3, 4, 5],
            startTime: '08:00',
            endTime: '18:00',
          },
        }),
      });
      assert.equal(cfgRes.status, 200);

      if (softPause === false) {
        const featRes = await fetch(`${fx.baseUrl}/api/v1/partners/${id}/features`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ softPause: false }),
        });
        assert.equal(featRes.status, 200);
      }

      if (afterHours) {
        const sfRes = await fetch(`${fx.baseUrl}/api/v1/partners/${id}/storefront/config`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ manualClosedOverride: true, slug: `${id}-loja` }),
        });
        assert.equal(sfRes.status, 200);
      }

      const sessRes = await fetch(`${fx.baseUrl}/api/v1/channels/sessions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ partnerId: id, lineId: 'default' }),
      });
      assert.equal(sessRes.status, 201);

      return { token };
    }

    const emitInbound = async (fx, { msgId, jid, pushName, text }) => {
      fx.mockSock.ev.emit('messages.upsert', {
        type: 'notify',
        messages: [
          {
            key: { id: msgId, fromMe: false, remoteJid: jid },
            pushName,
            message: { conversation: text },
          },
        ],
      });
      await new Promise((r) => setTimeout(r, 90));
      return fx.outboxWorker.processOnce();
    };

    // 1. Horário comercial: atalho determinístico zero-LLM + auto-pause + silêncio na 2ª msg + retomada sem falso positivo
    let llmCalls1 = 0;
    const fx1 = await createE2EFixture({
      nowFn: () => new Date('2026-12-03T14:00:00-03:00'),
      llmRouter: {
        circuitBreaker: {},
        async generate() {
          llmCalls1 += 1;
          return {
            ok: true,
            status: 'SUCCESS',
            providerUsed: 'mock',
            model: 'm1',
            text: 'Aqui está nosso cardápio atualizado!',
            toolCalls: [],
          };
        },
      },
    });
    try {
      const { token } = await setupHumanPartner(fx1, {
        id: 'prt-hum1',
        email: 'hum1@autonmax.dev',
        displayName: 'Loja Atendimento Humano',
      });
      fx1.baileysAdapter.partnerIdResolver = () => 'prt-hum1';

      const jid = '5511922220001@s.whatsapp.net';
      const deliv1 = await emitInbound(fx1, {
        msgId: 'wa-hum-1',
        jid,
        pushName: 'Lucas Humano',
        text: 'quero atendimento humano, quanto custa o item?',
      });
      assert.equal(llmCalls1, 0);
      assert.equal(deliv1.sent, 1);
      assert.match(fx1.sentSockets[0].content.text, /Encaminhei seu atendimento para nossa equipe humana/);
      assert.match(fx1.sentSockets[0].content.text, /assistente autom[aá]tico ficar[aá] pausado/i);

      const conv1 = fx1.conversationRepository.findByExternalChat('prt-hum1', 'whatsapp', jid);
      assert.equal(conv1.is_paused, 1);
      assert.equal(conv1.human_requested, 1);

      // 2ª msg durante pausa (contendo "atendimento humano") é silenciada e salva em paused_context_json
      const deliv2 = await emitInbound(fx1, {
        msgId: 'wa-hum-2',
        jid,
        pushName: 'Lucas Humano',
        text: 'ainda aguardando atendimento humano aqui',
      });
      assert.equal(deliv2.sent, 0);
      assert.equal(llmCalls1, 0);

      const convPaused = fx1.conversationRepository.findById(conv1.id, { partnerId: 'prt-hum1' });
      assert.equal(convPaused.paused_context.length, 1);
      assert.equal(convPaused.paused_context[0].text, 'ainda aguardando atendimento humano aqui');

      // Operador retoma a IA via REST -> paused_context_json tem "atendimento humano", mas msg atual não tem
      const resumeRes = await fetch(
        `${fx1.baseUrl}/api/v1/partners/prt-hum1/conversations/${conv1.id}/pause`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ paused: false }),
        }
      );
      assert.equal(resumeRes.status, 200);
      assert.equal((await resumeRes.json()).data.is_paused, 0);

      const deliv3 = await emitInbound(fx1, {
        msgId: 'wa-hum-3',
        jid,
        pushName: 'Lucas Humano',
        text: 'voltei, quero ver o cardápio',
      });
      assert.equal(deliv3.sent, 1);
      assert.equal(llmCalls1, 1);
      assert.match(fx1.sentSockets[1].content.text, /Aqui está nosso cardápio atualizado!/);
      const convAfterResume = fx1.conversationRepository.findByExternalChat('prt-hum1', 'whatsapp', jid);
      assert.equal(convAfterResume.is_paused, 0);
    } finally {
      await fx1.cleanup();
    }

    // 2. Fora do expediente: resposta menciona nextOpenLabel e pausa normalmente
    let llmCalls2 = 0;
    const fx2 = await createE2EFixture({
      nowFn: () => new Date('2026-12-03T14:00:00-03:00'),
      llmRouter: {
        circuitBreaker: {},
        async generate() {
          llmCalls2 += 1;
          return {
            ok: true,
            status: 'SUCCESS',
            providerUsed: 'mock',
            model: 'm1',
            text: 'Não deveria ser chamado',
            toolCalls: [],
          };
        },
      },
    });
    try {
      await setupHumanPartner(fx2, {
        id: 'prt-hum-ah',
        email: 'humah@autonmax.dev',
        displayName: 'Loja Fechada Humano',
        afterHours: true,
      });
      fx2.baileysAdapter.partnerIdResolver = () => 'prt-hum-ah';

      const jid = '5511922220002@s.whatsapp.net';
      const delivAh = await emitInbound(fx2, {
        msgId: 'wa-hum-ah-1',
        jid,
        pushName: 'Mariana Noturna',
        text: 'atendimento humano',
      });
      assert.equal(llmCalls2, 0);
      assert.equal(delivAh.sent, 1);
      const replyAh = fx2.sentSockets[0].content.text;
      assert.match(replyAh, /Nossa loja física está fechada no momento/);
      assert.match(replyAh, /amanhã \(sexta-feira\) a partir das 08:00/);
      const convAh = fx2.conversationRepository.findByExternalChat('prt-hum-ah', 'whatsapp', jid);
      assert.equal(convAh.is_paused, 1);
      assert.equal(convAh.human_requested, 1);
    } finally {
      await fx2.cleanup();
    }

    // 3. Com softPause: false -> não intercepta, chama LLM normalmente e mantém is_paused === 0
    let llmCalls3 = 0;
    const fx3 = await createE2EFixture({
      nowFn: () => new Date('2026-12-03T14:00:00-03:00'),
      llmRouter: {
        circuitBreaker: {},
        async generate() {
          llmCalls3 += 1;
          return {
            ok: true,
            status: 'SUCCESS',
            providerUsed: 'mock',
            model: 'm1',
            text: 'Como posso ajudar você hoje?',
            toolCalls: [],
          };
        },
      },
    });
    try {
      await setupHumanPartner(fx3, {
        id: 'prt-hum-off',
        email: 'humoff@autonmax.dev',
        displayName: 'Loja SoftPause Off',
        softPause: false,
      });
      fx3.baileysAdapter.partnerIdResolver = () => 'prt-hum-off';

      const jid = '5511922220003@s.whatsapp.net';
      const delivOff = await emitInbound(fx3, {
        msgId: 'wa-hum-off-1',
        jid,
        pushName: 'Pedro Off',
        text: 'atendimento humano',
      });
      assert.equal(llmCalls3, 1);
      assert.equal(delivOff.sent, 1);
      assert.match(fx3.sentSockets[0].content.text, /Como posso ajudar você hoje\?/);
      const convOff = fx3.conversationRepository.findByExternalChat('prt-hum-off', 'whatsapp', jid);
      assert.equal(convOff.is_paused, 0);
      assert.equal(convOff.human_requested, 0);
    } finally {
      await fx3.cleanup();
    }
  });

  test('13. Realtime SSE (/api/v1/events/stream): autenticação Bearer, isolamento multi-tenant estrito, emissão REST + IA + Auto-Pause e shutdown limpo', async () => {
    function openSseClient(url, headers = {}) {
      const controller = new AbortController();
      const events = [];
      let buffer = '';
      let streamEnded = false;
      const waiters = [];

      const notify = () => {
        for (let i = waiters.length - 1; i >= 0; i -= 1) {
          waiters[i]();
        }
      };

      const readyPromise = fetch(url, { headers, signal: controller.signal }).then((res) => {
        if (!res.ok || !res.body) {
          return { status: res.status, headers: res.headers };
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        (async () => {
          try {
            while (true) {
              const { value, done } = await reader.read();
              if (done) {
                streamEnded = true;
                notify();
                break;
              }
              buffer += decoder.decode(value, { stream: true });
              const chunks = buffer.split('\n\n');
              buffer = chunks.pop() || '';
              for (const rawBlock of chunks) {
                const lines = rawBlock.split(/\r?\n/);
                let eventName = 'message';
                const dataLines = [];
                for (const line of lines) {
                  if (line.startsWith(':')) continue;
                  if (line.startsWith('event:')) {
                    eventName = line.slice(6).trim();
                  } else if (line.startsWith('data:')) {
                    dataLines.push(line.slice(5).trim());
                  }
                }
                if (dataLines.length > 0) {
                  const rawData = dataLines.join('\n');
                  let parsedData = rawData;
                  try {
                    parsedData = JSON.parse(rawData);
                  } catch {
                    // keep string
                  }
                  events.push({ eventName, data: parsedData });
                  notify();
                }
              }
            }
          } catch {
            streamEnded = true;
            notify();
          }
        })();
        return { status: res.status, headers: res.headers };
      });

      function waitForEvent(predicate, timeoutMs = 2000) {
        const existing = events.find(predicate);
        if (existing) return Promise.resolve(existing);
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            const idx = waiters.indexOf(check);
            if (idx !== -1) waiters.splice(idx, 1);
            reject(
              new Error(
                `Timed out waiting for SSE event. Received: ${events.map((e) => e.eventName).join(', ')}`
              )
            );
          }, timeoutMs);
          if (typeof timer.unref === 'function') timer.unref();

          function check() {
            const match = events.find(predicate);
            if (match) {
              clearTimeout(timer);
              const idx = waiters.indexOf(check);
              if (idx !== -1) waiters.splice(idx, 1);
              resolve(match);
            }
          }
          waiters.push(check);
        });
      }

      function waitForEnd(timeoutMs = 2000) {
        if (streamEnded) return Promise.resolve(true);
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            const idx = waiters.indexOf(check);
            if (idx !== -1) waiters.splice(idx, 1);
            reject(new Error('Timed out waiting for SSE stream end'));
          }, timeoutMs);
          if (typeof timer.unref === 'function') timer.unref();

          function check() {
            if (streamEnded) {
              clearTimeout(timer);
              const idx = waiters.indexOf(check);
              if (idx !== -1) waiters.splice(idx, 1);
              resolve(true);
            }
          }
          waiters.push(check);
        });
      }

      return {
        readyPromise,
        events,
        waitForEvent,
        waitForEnd,
        close() {
          controller.abort();
        },
      };
    }

    let llmStep = 0;
    const fx = await createE2EFixture({
      nowFn: () => new Date('2026-12-03T14:00:00-03:00'),
      llmRouter: {
        circuitBreaker: {},
        async generate() {
          llmStep += 1;
          if (llmStep === 1) {
            return {
              ok: true,
              status: 'SUCCESS',
              providerUsed: 'mock',
              model: 'm1',
              text: '',
              toolCalls: [
                {
                  id: 'call_sse_order',
                  name: 'create_order',
                  arguments: {
                    items: [{ item_id: 'prd-sse-1', qty: 1 }],
                    client_name: 'Lucas SSE',
                    delivery_type: 'PICKUP',
                    payment_method: 'PIX',
                    confirmed: true,
                  },
                },
              ],
            };
          }
          return {
            ok: true,
            status: 'SUCCESS',
            providerUsed: 'mock',
            model: 'm1',
            text: 'Pedido confirmado com sucesso!',
            toolCalls: [],
          };
        },
      },
    });

    let clientA = null;
    let clientB = null;
    try {
      // 1. Auth enforcement: no token or query-string ?token= -> 401
      const noAuthRes = await fetch(`${fx.baseUrl}/api/v1/events/stream`);
      assert.equal(noAuthRes.status, 401);

      const regA = await fetch(`${fx.baseUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prt-sse-a',
          email: 'ssea@autonmax.dev',
          password: 'Password@123',
          displayName: 'Loja SSE A',
        }),
      });
      const tokenA = (await regA.json()).data.token;

      const regB = await fetch(`${fx.baseUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prt-sse-b',
          email: 'sseb@autonmax.dev',
          password: 'Password@123',
          displayName: 'Loja SSE B',
        }),
      });
      const tokenB = (await regB.json()).data.token;

      // Query-string token must NOT authenticate SSE (AuthMiddleware remains strict)
      const queryTokenRes = await fetch(
        `${fx.baseUrl}/api/v1/events/stream?token=${encodeURIComponent(tokenA)}`
      );
      assert.equal(queryTokenRes.status, 401);

      // Enable webhook on Partner A to prove UI-only SSE events do NOT fire outbound HTTP webhooks
      fx.partnerRepository.update('prt-sse-a', {
        featureFlags: { webhooks: true, orders: true, bookings: true, softPause: true },
      });
      fx.partnerRepository.upsertIntegration({
        partnerId: 'prt-sse-a',
        provider: 'webhook',
        credentials: { targetUrl: 'https://hooks.autonmax.test/events', events: ['*'] },
      });

      // Connect Partner A and Partner B simultaneously with Authorization: Bearer
      clientA = openSseClient(`${fx.baseUrl}/api/v1/events/stream`, {
        Authorization: `Bearer ${tokenA}`,
      });
      clientB = openSseClient(`${fx.baseUrl}/api/v1/events/stream`, {
        Authorization: `Bearer ${tokenB}`,
      });

      const [resA, resB] = await Promise.all([clientA.readyPromise, clientB.readyPromise]);
      assert.equal(resA.status, 200);
      assert.match(resA.headers.get('content-type') || '', /text\/event-stream/i);
      assert.equal(resB.status, 200);

      const connA = await clientA.waitForEvent((e) => e.eventName === 'connected');
      const connB = await clientB.waitForEvent((e) => e.eventName === 'connected');
      assert.equal(connA.data.partnerId, 'prt-sse-a');
      assert.equal(connB.data.partnerId, 'prt-sse-b');

      // 2. Strict multi-tenant isolation: null partnerId never leaks to tenant streams
      fx.sseManager.broadcast({
        eventType: 'system.global_ping',
        partnerId: null,
        payload: { secret: 'must-not-leak' },
      });

      // 3. REST UI-only mutations emit SSE without firing outbound HTTP webhooks
      const catRes = await fetch(`${fx.baseUrl}/api/v1/partners/prt-sse-a/catalog`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenA}`,
        },
        body: JSON.stringify({
          id: 'prd-sse-1',
          type: 'PRODUCT',
          name: 'Produto SSE',
          priceCents: 4500,
          trackStock: true,
          stockQuantity: 10,
        }),
      });
      assert.equal(catRes.status, 201);
      const evtCat = await clientA.waitForEvent(
        (e) => e.eventName === 'catalog.updated' && e.data?.payload?.action === 'created'
      );
      assert.equal(evtCat.data.partnerId, 'prt-sse-a');
      assert.equal(evtCat.data.payload.itemId, 'prd-sse-1');

      const cfgRes = await fetch(`${fx.baseUrl}/api/v1/partners/prt-sse-a/config`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenA}`,
        },
        body: JSON.stringify({ displayName: 'Loja SSE A Atualizada' }),
      });
      assert.equal(cfgRes.status, 200);
      const evtPartner = await clientA.waitForEvent(
        (e) => e.eventName === 'partner.updated' && e.data?.payload?.action === 'config_updated'
      );
      assert.equal(evtPartner.data.partnerId, 'prt-sse-a');

      const sfRes = await fetch(`${fx.baseUrl}/api/v1/partners/prt-sse-a/storefront/config`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenA}`,
        },
        body: JSON.stringify({ slug: 'loja-sse-a', published: true, title: 'Vitrine SSE A' }),
      });
      assert.equal(sfRes.status, 200);
      const evtSf = await clientA.waitForEvent(
        (e) => e.eventName === 'storefront.updated' && e.data?.payload?.action === 'config_updated'
      );
      assert.equal(evtSf.data.partnerId, 'prt-sse-a');

      const sessRes = await fetch(`${fx.baseUrl}/api/v1/channels/sessions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenA}`,
        },
        body: JSON.stringify({ partnerId: 'prt-sse-a', lineId: 'default' }),
      });
      assert.equal(sessRes.status, 201);
      const evtCh = await clientA.waitForEvent(
        (e) => e.eventName === 'channel.status_changed' && e.data?.payload?.action === 'connect'
      );
      assert.equal(evtCh.data.partnerId, 'prt-sse-a');

      const cust = fx.customerRepository.upsert({
        partnerId: 'prt-sse-a',
        channel: 'whatsapp',
        externalId: '5511933330001@s.whatsapp.net',
        name: 'Lucas SSE',
      });
      const conv = fx.conversationRepository.upsertConversation({
        partnerId: 'prt-sse-a',
        customerId: cust.id,
        channel: 'whatsapp',
        externalChatId: '5511933330001@s.whatsapp.net',
      });
      const opRes = await fetch(
        `${fx.baseUrl}/api/v1/partners/prt-sse-a/conversations/${conv.id}/operator-message`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${tokenA}`,
          },
          body: JSON.stringify({ text: 'Oi Lucas, já estamos separando!' }),
        }
      );
      assert.equal(opRes.status, 201);
      const evtOpMsg = await clientA.waitForEvent(
        (e) =>
          e.eventName === 'conversation.message_created' &&
          e.data?.payload?.role === 'operator'
      );
      assert.equal(evtOpMsg.data.payload.conversationId, conv.id);

      // Confirm UI-only events never fired outbound HTTP webhooks
      assert.equal(fx.webhookCalls.length, 0);

      // 4. E2E WhatsApp -> SessionManager + AgentEngine -> AI create_order + Auto-Pause
      fx.baileysAdapter.partnerIdResolver = () => 'prt-sse-a';
      await fx.baileysAdapter._emitMessage({
        eventKey: 'pme:prt-sse-a:wa_sse_1',
        msgId: 'wa_sse_1',
        sessionKey: 'pme:prt-sse-a',
        partnerId: 'prt-sse-a',
        channel: 'whatsapp',
        chatId: '5511933330001@s.whatsapp.net',
        senderId: '5511933330001@s.whatsapp.net',
        pushName: 'Lucas SSE',
        text: 'Quero 1 Produto SSE para retirada no Pix',
      });

      const evtIn = await clientA.waitForEvent(
        (e) =>
          e.eventName === 'conversation.message_created' &&
          e.data?.payload?.direction === 'INBOUND'
      );
      assert.equal(evtIn.data.partnerId, 'prt-sse-a');

      const evtOrder = await clientA.waitForEvent(
        (e) => e.eventName === 'order.confirmed' && e.data?.payload?.source === 'agent'
      );
      assert.equal(evtOrder.data.partnerId, 'prt-sse-a');

      const evtStock = await clientA.waitForEvent(
        (e) =>
          e.eventName === 'catalog.updated' &&
          e.data?.payload?.action === 'stock_decremented'
      );
      assert.equal(evtStock.data.partnerId, 'prt-sse-a');

      const evtOut = await clientA.waitForEvent(
        (e) =>
          e.eventName === 'conversation.message_created' &&
          e.data?.payload?.direction === 'OUTBOUND' &&
          e.data?.payload?.role === 'assistant'
      );
      assert.equal(evtOut.data.partnerId, 'prt-sse-a');

      const evtPause = await clientA.waitForEvent(
        (e) =>
          e.eventName === 'conversation.pause_changed' &&
          e.data?.payload?.paused === true &&
          e.data?.payload?.reason === 'ORDER_CONFIRMED'
      );
      assert.equal(evtPause.data.partnerId, 'prt-sse-a');

      // Ensure Partner B NEVER received any of Partner A's events or null-partnerId broadcasts
      await new Promise((r) => setTimeout(r, 40));
      assert.deepEqual(
        clientB.events.map((e) => e.eventName),
        ['connected'],
        `Partner B must only receive its own connected event, got: ${JSON.stringify(clientB.events)}`
      );

      // 5. Clean shutdown with active SSE clients closes streams immediately
      const shutdownRes = await fx.lifecycle.shutdown('sse-shutdown-test');
      assert.equal(shutdownRes.ok, true);
      assert.equal(fx.sseManager.clientCount(), 0);
      await clientA.waitForEnd();
      await clientB.waitForEnd();
    } finally {
      clientA?.close();
      clientB?.close();
      await fx.cleanup();
    }
  });

  test('Modo SAC (Onda 1/2): PUT /config faz merge seguro de sacMode/sacFaqText (trim + 3000 chars) sem sobrescrever flags existentes', async () => {
    const fx = await createE2EFixture();
    try {
      const regRes = await fetch(`${fx.baseUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prt-sac-cfg',
          email: 'sac@autonmax.local',
          password: 'Password@123',
          displayName: 'Loja SAC',
        }),
      });
      assert.equal(regRes.status, 201);
      const token = (await regRes.json()).data.token;
      const partnerId = 'prt-sac-cfg';

      fx.partnerRepository.update(partnerId, {
        featureFlags: {
          bookings: false,
          orders: true,
          voiceStt: false,
          softPause: true,
        },
      });
      const longFaq = `   ${'A'.repeat(3205)}   `;

      // 1. PUT /config atualiza sacMode + sacFaqText preservando demais flags
      const putCfg = await fetch(`${fx.baseUrl}/api/v1/partners/${partnerId}/config`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          sacMode: true,
          sacFaqText: longFaq,
        }),
      });
      assert.equal(putCfg.status, 200);
      const cfgData = (await putCfg.json()).data;
      assert.equal(cfgData.featureFlags.sacMode, true);
      assert.equal(cfgData.featureFlags.sacFaqText.length, 3000);
      assert.equal(cfgData.featureFlags.bookings, false);
      assert.equal(cfgData.featureFlags.orders, true);
      assert.equal(cfgData.featureFlags.voiceStt, false);
      assert.equal(cfgData.featureFlags.softPause, true);

      // 2. PUT /features alterna sacMode sem perder sacFaqText
      const putFeat = await fetch(`${fx.baseUrl}/api/v1/partners/${partnerId}/features`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ sacMode: false }),
      });
      assert.equal(putFeat.status, 200);
      const featData = (await putFeat.json()).data;
      assert.equal(featData.sacMode, false);
      assert.equal(featData.sacFaqText.length, 3000);
      assert.equal(featData.bookings, false);
    } finally {
      await fx.cleanup();
    }
  });

  test('Modo SAC (Onda 2/2 E2E): SessionManager enfileira outbox antes de pausar em SAC_UNRESOLVED_ESCALATION e emite SSE', async () => {
    const fx = await createE2EFixture({
      llmRouter: {
        circuitBreaker: {},
        async generate() {
          return {
            ok: true,
            status: 'SUCCESS',
            providerUsed: 'mock',
            model: 'm1',
            text: 'Vou confirmar com nossa equipe especializada.',
            toolCalls: [],
          };
        },
      },
    });
    let sseClient = null;
    try {
      const regRes = await fetch(`${fx.baseUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prt-sac-e2e',
          email: 'sac-e2e@autonmax.local',
          password: 'Password@123',
          displayName: 'Loja SAC E2E',
        }),
      });
      assert.equal(regRes.status, 201);
      const token = (await regRes.json()).data.token;
      const partnerId = 'prt-sac-e2e';

      const putCfg = await fetch(`${fx.baseUrl}/api/v1/partners/${partnerId}/config`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          sacMode: true,
          sacFaqText: 'Temos opções sem lactose sob consulta.',
        }),
      });
      assert.equal(putCfg.status, 200);

      const sessRes = await fetch(`${fx.baseUrl}/api/v1/channels/sessions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ partnerId, lineId: 'default' }),
      });
      assert.equal(sessRes.status, 201);
      fx.baileysAdapter.partnerIdResolver = () => partnerId;

      const sseEvents = [];
      const origBroadcast = fx.sseManager.broadcast.bind(fx.sseManager);
      fx.sseManager.broadcast = (evt) => {
        sseEvents.push(evt);
        return origBroadcast(evt);
      };

      const jid = '5511977770001@s.whatsapp.net';

      // Instrument ordering to guarantee pause() happens strictly after enqueueOutbox()
      const callOrder = [];
      const origEnqueue = fx.sessionManager.queueRepository.enqueueOutbox.bind(
        fx.sessionManager.queueRepository
      );
      const origPause = fx.sessionManager.pauseController.pause.bind(
        fx.sessionManager.pauseController
      );
      fx.sessionManager.queueRepository.enqueueOutbox = (...args) => {
        callOrder.push('enqueueOutbox');
        return origEnqueue(...args);
      };
      fx.sessionManager.pauseController.pause = (...args) => {
        callOrder.push('pause');
        return origPause(...args);
      };

      const logLines = [];
      const origInfo = fx.sessionManager.logger?.info;
      const origLog = console.log;
      console.log = (...args) => {
        logLines.push(args.join(' '));
        return origLog.apply(console, args);
      };
      if (fx.sessionManager.logger && typeof origInfo === 'function') {
        fx.sessionManager.logger.info = (...args) => {
          logLines.push(args.join(' '));
          return origInfo.apply(fx.sessionManager.logger, args);
        };
      }

      try {
        fx.mockSock.ev.emit('messages.upsert', {
          type: 'notify',
          messages: [
            {
              key: { id: 'wa-sac-esc-1', fromMe: false, remoteJid: jid },
              pushName: 'Ana',
              message: { conversation: 'Vocês emitem nota fiscal para evento corporativo?' },
            },
          ],
        });
        await new Promise((r) => setTimeout(r, 90));
      } finally {
        console.log = origLog;
        if (fx.sessionManager.logger && typeof origInfo === 'function') {
          fx.sessionManager.logger.info = origInfo;
        }
        fx.sessionManager.queueRepository.enqueueOutbox = origEnqueue;
        fx.sessionManager.pauseController.pause = origPause;
        fx.sseManager.broadcast = origBroadcast;
      }

      assert.deepEqual(callOrder, ['enqueueOutbox', 'pause']);
      assert.ok(
        logLines.some((l) => l.includes('[AUTO_PAUSE_HUMAN_HANDOFF]') && l.includes('SAC_UNRESOLVED_ESCALATION')),
        `Expected [AUTO_PAUSE_HUMAN_HANDOFF] SAC_UNRESOLVED_ESCALATION log, got: ${JSON.stringify(logLines)}`
      );

      const delivered = await fx.outboxWorker.processOnce();
      assert.equal(delivered.sent, 1);
      assert.match(
        fx.sentSockets[fx.sentSockets.length - 1].content.text,
        /Não encontrei essa informação com segurança nas orientações atuais/
      );

      const pauseEvt = sseEvents.find(
        (e) =>
          e?.eventType === 'conversation.pause_changed' &&
          e?.payload?.paused === true &&
          e?.payload?.reason === 'SAC_UNRESOLVED_ESCALATION'
      );
      assert.ok(pauseEvt, `Expected conversation.pause_changed SSE event, got: ${JSON.stringify(sseEvents)}`);
      assert.equal(pauseEvt.partnerId, partnerId);

      const conv = fx.conversationRepository.findByExternalChat(partnerId, 'whatsapp', jid);
      assert.equal(conv.is_paused, 1);
      assert.equal(conv.human_requested, 1);

      // Follow-up message stays suppressed by Soft-Pause
      const sentBefore = fx.sentSockets.length;
      fx.mockSock.ev.emit('messages.upsert', {
        type: 'notify',
        messages: [
          {
            key: { id: 'wa-sac-esc-2', fromMe: false, remoteJid: jid },
            pushName: 'Ana',
            message: { conversation: 'Tem alguém aí?' },
          },
        ],
      });
      await new Promise((r) => setTimeout(r, 90));
      const d2 = await fx.outboxWorker.processOnce();
      assert.equal(d2.sent, 0);
      assert.equal(fx.sentSockets.length, sentBefore);
    } finally {
      sseClient?.close();
      await fx.cleanup();
    }
  });

  test('Onda 1 E2E: LLM alega handoff sem SAC_UNRESOLVED_ESCALATION -> SessionManager pausa (LLM_CLAIMED_HANDOFF) e silencia próxima msg', async () => {
    const fx = await createE2EFixture({
      nowFn: () => new Date('2026-12-03T14:00:00-03:00'),
      llmRouter: {
        circuitBreaker: {},
        async generate() {
          return {
            ok: true,
            status: 'SUCCESS',
            providerUsed: 'mock',
            model: 'm1',
            text: 'Encaminhei seu atendimento para nossa equipe humana.',
            toolCalls: [],
          };
        },
      },
    });
    try {
      const regRes = await fetch(`${fx.baseUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prt-claim-e2e',
          email: 'claim-e2e@autonmax.local',
          password: 'Password@123',
          displayName: 'Loja Claim E2E',
        }),
      });
      assert.equal(regRes.status, 201);
      const token = (await regRes.json()).data.token;
      const partnerId = 'prt-claim-e2e';

      const sessRes = await fetch(`${fx.baseUrl}/api/v1/channels/sessions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ partnerId, lineId: 'default' }),
      });
      assert.equal(sessRes.status, 201);
      fx.baileysAdapter.partnerIdResolver = () => partnerId;

      const jid = '5511966660002@s.whatsapp.net';
      const callOrder = [];
      const origEnqueue = fx.sessionManager.queueRepository.enqueueOutbox.bind(
        fx.sessionManager.queueRepository
      );
      const origPause = fx.sessionManager.pauseController.pause.bind(
        fx.sessionManager.pauseController
      );
      fx.sessionManager.queueRepository.enqueueOutbox = (...args) => {
        callOrder.push('enqueueOutbox');
        return origEnqueue(...args);
      };
      fx.sessionManager.pauseController.pause = (...args) => {
        callOrder.push('pause');
        return origPause(...args);
      };

      const logLines = [];
      const origLog = console.log;
      console.log = (...args) => {
        logLines.push(args.join(' '));
        return origLog.apply(console, args);
      };

      try {
        fx.mockSock.ev.emit('messages.upsert', {
          type: 'notify',
          messages: [
            {
              key: { id: 'wa-claim-1', fromMe: false, remoteJid: jid },
              pushName: 'Bia',
              message: { conversation: 'Pode verificar isso pra mim?' },
            },
          ],
        });
        await new Promise((r) => setTimeout(r, 90));
      } finally {
        console.log = origLog;
        fx.sessionManager.queueRepository.enqueueOutbox = origEnqueue;
        fx.sessionManager.pauseController.pause = origPause;
      }

      assert.deepEqual(callOrder, ['enqueueOutbox', 'pause']);
      assert.ok(
        logLines.some((l) => l.includes('[AUTO_PAUSE_HUMAN_HANDOFF]') && l.includes('LLM_CLAIMED_HANDOFF')),
        `Expected LLM_CLAIMED_HANDOFF log, got: ${JSON.stringify(logLines)}`
      );

      const d1 = await fx.outboxWorker.processOnce();
      assert.equal(d1.sent, 1);

      const conv1 = fx.conversationRepository.findByExternalChat(partnerId, 'whatsapp', jid);
      assert.equal(conv1.is_paused, 1);
      assert.equal(conv1.human_requested, 1);

      // Next message from client must be silenced and recorded in paused_context_json
      const sentBefore = fx.sentSockets.length;
      fx.mockSock.ev.emit('messages.upsert', {
        type: 'notify',
        messages: [
          {
            key: { id: 'wa-claim-2', fromMe: false, remoteJid: jid },
            pushName: 'Bia',
            message: { conversation: 'Oi, alguem pode responder?' },
          },
        ],
      });
      await new Promise((r) => setTimeout(r, 90));
      const d2 = await fx.outboxWorker.processOnce();
      assert.equal(d2.sent, 0);
      assert.equal(fx.sentSockets.length, sentBefore);

      const conv2 = fx.conversationRepository.findByExternalChat(partnerId, 'whatsapp', jid);
      assert.ok(Array.isArray(conv2.paused_context));
      assert.equal(conv2.paused_context.length, 1);
      assert.equal(conv2.paused_context[0].role, 'customer');
      assert.equal(conv2.paused_context[0].text, 'Oi, alguem pode responder?');
    } finally {
      await fx.cleanup();
    }
  });

  test('Onda 2: GET /conversations retorna last_customer_message (INBOUND vs paused_context vs null) e POST .../pause emite SSE', async () => {
    const fx = await createE2EFixture();
    try {
      const regRes = await fetch(`${fx.baseUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prt-conv-o2',
          email: 'conv-o2@autonmax.local',
          password: 'Password@123',
          displayName: 'Loja Conv O2',
        }),
      });
      assert.equal(regRes.status, 201);
      const token = (await regRes.json()).data.token;
      const partnerId = 'prt-conv-o2';

      const cust = fx.customerRepository.upsert({
        id: 'cust-o2-a',
        partnerId,
        channel: 'whatsapp',
        externalId: '5511999900001@s.whatsapp.net',
        name: 'Cliente A',
      });
      const custB = fx.customerRepository.upsert({
        id: 'cust-o2-b',
        partnerId,
        channel: 'whatsapp',
        externalId: '5511999900002@s.whatsapp.net',
        name: 'Cliente B',
      });
      const custC = fx.customerRepository.upsert({
        id: 'cust-o2-c',
        partnerId,
        channel: 'whatsapp',
        externalId: '5511999900003@s.whatsapp.net',
        name: 'Cliente C',
      });

      // Conv A: INBOUND followed by newer OUTBOUND (bot reply must be ignored)
      const convA = fx.conversationRepository.upsertConversation({
        id: 'conv-o2-a',
        partnerId,
        customerId: cust.id,
        channel: 'whatsapp',
        externalChatId: '5511999900001@s.whatsapp.net',
      });
      fx.conversationRepository.addMessage({
        conversationId: convA.id,
        partnerId,
        direction: 'INBOUND',
        role: 'user',
        content: 'Quero saber   sobre\na caixa presente',
      });
      fx.conversationRepository.addMessage({
        conversationId: convA.id,
        partnerId,
        direction: 'OUTBOUND',
        role: 'assistant',
        content: 'Resposta mais nova do bot que não deve aparecer',
      });

      // Conv B: paused conversation where customer wrote in paused_context newer than messages,
      // and operator wrote an even newer entry in paused_context (operator must be ignored)
      const convB = fx.conversationRepository.upsertConversation({
        id: 'conv-o2-b',
        partnerId,
        customerId: custB.id,
        channel: 'whatsapp',
        externalChatId: '5511999900002@s.whatsapp.net',
      });
      fx.conversationRepository.addMessage({
        conversationId: convB.id,
        partnerId,
        direction: 'INBOUND',
        role: 'user',
        content: 'Mensagem antiga antes da pausa',
      });
      const futureTs = Date.now() + 60_000;
      fx.conversationRepository.setPaused(convB.id, true, {
        partnerId,
        humanRequested: true,
        pausedContext: [
          { ts: futureTs, role: 'customer', text: 'Estou esperando retorno humano' },
          { ts: futureTs + 5_000, role: 'operator', text: 'Resposta do operador mais nova' },
        ],
      });

      // Conv C: no customer message at all (only operator outbound)
      const convC = fx.conversationRepository.upsertConversation({
        id: 'conv-o2-c',
        partnerId,
        customerId: custC.id,
        channel: 'whatsapp',
        externalChatId: '5511999900003@s.whatsapp.net',
      });
      fx.conversationRepository.addMessage({
        conversationId: convC.id,
        partnerId,
        direction: 'OUTBOUND',
        role: 'operator',
        content: 'Olá! Podemos ajudar?',
      });

      const listRes = await fetch(`${fx.baseUrl}/api/v1/partners/${partnerId}/conversations`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(listRes.status, 200);
      const list = (await listRes.json()).data;
      const byId = new Map(list.map((c) => [c.id, c]));

      assert.equal(byId.get(convA.id).last_customer_message, 'Quero saber sobre a caixa presente');
      assert.equal(typeof byId.get(convA.id).last_customer_message_at, 'number');
      assert.equal(byId.get(convB.id).last_customer_message, 'Estou esperando retorno humano');
      assert.equal(byId.get(convB.id).last_customer_message_at, futureTs);
      assert.equal(byId.get(convC.id).last_customer_message, null);
      assert.equal(byId.get(convC.id).last_customer_message_at, null);

      // Verify POST .../pause emits SSE conversation.pause_changed for both true and false
      const sseEvents = [];
      const origBroadcast = fx.sseManager.broadcast.bind(fx.sseManager);
      fx.sseManager.broadcast = (evt) => {
        sseEvents.push(evt);
        return origBroadcast(evt);
      };
      try {
        const pOn = await fetch(
          `${fx.baseUrl}/api/v1/partners/${partnerId}/conversations/${convA.id}/pause`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ paused: true }),
          }
        );
        assert.equal(pOn.status, 200);

        const pOff = await fetch(
          `${fx.baseUrl}/api/v1/partners/${partnerId}/conversations/${convA.id}/pause`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ paused: false }),
          }
        );
        assert.equal(pOff.status, 200);
      } finally {
        fx.sseManager.broadcast = origBroadcast;
      }

      const pauseEvts = sseEvents.filter(
        (e) =>
          e?.eventType === 'conversation.pause_changed' &&
          e?.partnerId === partnerId &&
          e?.payload?.conversationId === convA.id
      );
      assert.equal(pauseEvts.length, 2);
      assert.equal(pauseEvts[0].payload.paused, true);
      assert.equal(pauseEvts[0].payload.humanRequested, true);
      assert.equal(pauseEvts[1].payload.paused, false);
      assert.equal(pauseEvts[1].payload.humanRequested, false);
    } finally {
      await fx.cleanup();
    }
  });

  test('Onda 3: UTC em toEpochMs, paused_context fora de ordem, isolamento SSE do /pause, legacy @lid e handleOperatorPhoneReply', async () => {
    const fx = await createE2EFixture({
      nowFn: () => new Date('2026-12-03T14:00:00-03:00'),
      llmRouter: {
        circuitBreaker: {},
        async generate() {
          return {
            ok: true,
            status: 'SUCCESS',
            providerUsed: 'mock',
            model: 'm1',
            text: 'Olá, como posso ajudar?',
            toolCalls: [],
          };
        },
      },
    });
    try {
      const regA = await fetch(`${fx.baseUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prt-o3-a',
          email: 'o3a@autonmax.local',
          password: 'Password@123',
          displayName: 'Loja O3 A',
        }),
      });
      assert.equal(regA.status, 201);
      const tokenA = (await regA.json()).data.token;

      const regB = await fetch(`${fx.baseUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prt-o3-b',
          email: 'o3b@autonmax.local',
          password: 'Password@123',
          displayName: 'Loja O3 B',
        }),
      });
      assert.equal(regB.status, 201);

      const cust1 = fx.customerRepository.upsert({
        id: 'cust-o3-utc',
        partnerId: 'prt-o3-a',
        channel: 'whatsapp',
        externalId: '5511970000001@s.whatsapp.net',
      });
      const convUtc = fx.conversationRepository.upsertConversation({
        id: 'conv-o3-utc',
        partnerId: 'prt-o3-a',
        customerId: cust1.id,
        channel: 'whatsapp',
        externalChatId: '5511970000001@s.whatsapp.net',
      });

      // 1. UTC vs epoch ms dentro da janela de 3h (-03:00):
      // messages.created_at = 2026-12-25 18:00:00 UTC (1766685600000)
      // paused_context.ts = 2026-12-25T17:30:00Z (1766683800000) -> 30 min ANTES em UTC
      // Se toEpochMs interpretasse created_at em local (-03:00), acharia que 18:00 local = 21:00 UTC (errado se invertido).
      // Testando o caso crítico inverso: paused_context = 18:30 UTC (30 min DEPOIS) vs created_at = 18:00 UTC.
      fx.dbManager
        .getDb()
        .prepare(
          `INSERT INTO messages (id, conversation_id, partner_id, direction, role, content_type, content, metadata_json, created_at)
           VALUES (?, ?, ?, 'INBOUND', 'user', 'text', ?, '{}', ?)`
        )
        .run('msg-o3-utc', convUtc.id, 'prt-o3-a', 'Mensagem 18h UTC', '2026-12-25 18:00:00');
      const ts1830Utc = Date.parse('2026-12-25T18:30:00Z');
      const ts1730Utc = Date.parse('2026-12-25T17:30:00Z');
      // Out-of-order paused_context + whitespace-only entry with higher ts (must be ignored)
      fx.conversationRepository.setPaused(convUtc.id, true, {
        partnerId: 'prt-o3-a',
        humanRequested: true,
        pausedContext: [
          { ts: ts1830Utc, role: 'customer', text: 'Mais recente 18h30 UTC' },
          { ts: ts1730Utc, role: 'customer', text: 'Mais antiga 17h30 UTC' },
          { ts: ts1830Utc + 60_000, role: 'customer', text: '   \n\t  ' },
        ],
      });

      // Whitespace-only conversation returns null
      const custWs = fx.customerRepository.upsert({
        id: 'cust-o3-ws',
        partnerId: 'prt-o3-a',
        channel: 'whatsapp',
        externalId: '5511970000002@s.whatsapp.net',
      });
      const convWs = fx.conversationRepository.upsertConversation({
        id: 'conv-o3-ws',
        partnerId: 'prt-o3-a',
        customerId: custWs.id,
        channel: 'whatsapp',
        externalChatId: '5511970000002@s.whatsapp.net',
      });
      fx.conversationRepository.setPaused(convWs.id, true, {
        partnerId: 'prt-o3-a',
        humanRequested: true,
        pausedContext: [{ ts: ts1830Utc, role: 'customer', text: '   ' }],
      });

      const listRes = await fetch(`${fx.baseUrl}/api/v1/partners/prt-o3-a/conversations`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(listRes.status, 200);
      const byId = new Map((await listRes.json()).data.map((c) => [c.id, c]));
      assert.equal(byId.get(convUtc.id).last_customer_message, 'Mais recente 18h30 UTC');
      assert.equal(byId.get(convUtc.id).last_customer_message_at, ts1830Utc);
      assert.equal(byId.get(convWs.id).last_customer_message, null);

      // 2. Isolamento multi-tenant SSE em POST .../pause (Partner A recebe 1 evento, Partner B recebe 0)
      const receivedA = [];
      const receivedB = [];
      const reqA = new EventEmitter();
      const reqB = new EventEmitter();
      const fakeResA = Object.assign(new EventEmitter(), {
        writeHead() {},
        write(chunk) { receivedA.push(String(chunk)); },
        end() {},
      });
      const fakeResB = Object.assign(new EventEmitter(), {
        writeHead() {},
        write(chunk) { receivedB.push(String(chunk)); },
        end() {},
      });
      fx.sseManager.subscribe(reqA, fakeResA, { partnerId: 'prt-o3-a' });
      fx.sseManager.subscribe(reqB, fakeResB, { partnerId: 'prt-o3-b' });
      try {
        const pRes = await fetch(
          `${fx.baseUrl}/api/v1/partners/prt-o3-a/conversations/${convUtc.id}/pause`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
            body: JSON.stringify({ paused: false }),
          }
        );
        assert.equal(pRes.status, 200);
        const aPauseFrames = receivedA.filter((c) => c.includes('event: conversation.pause_changed'));
        const bPauseFrames = receivedB.filter((c) => c.includes('event: conversation.pause_changed'));
        assert.equal(aPauseFrames.length, 1);
        assert.equal(bPauseFrames.length, 0);
      } finally {
        reqA.emit('close');
        reqB.emit('close');
      }

      // 3. SessionManager respeita legacyConv (@lid) pausada quando mensagem chega com chatId canônico + rawChatId
      const lidJid = '55555555555555@lid';
      const pnJid = '5511970009999@s.whatsapp.net';
      const legacyCust = fx.customerRepository.upsert({
        partnerId: 'prt-o3-a',
        channel: 'whatsapp',
        externalId: lidJid,
        name: 'Legado LID',
      });
      const legacyConv = fx.conversationRepository.upsertConversation({
        partnerId: 'prt-o3-a',
        customerId: legacyCust.id,
        channel: 'whatsapp',
        externalChatId: lidJid,
      });
      fx.conversationRepository.setPaused(legacyConv.id, true, {
        partnerId: 'prt-o3-a',
        humanRequested: true,
      });
      // Também existe uma canonicalConv despausada (split pré-existente)
      const pnCust = fx.customerRepository.upsert({
        partnerId: 'prt-o3-a',
        channel: 'whatsapp',
        externalId: pnJid,
      });
      fx.conversationRepository.upsertConversation({
        partnerId: 'prt-o3-a',
        customerId: pnCust.id,
        channel: 'whatsapp',
        externalChatId: pnJid,
      });

      const legacyRes = await fx.sessionManager.handleIncomingEvent({
        eventKey: 'pme:prt-o3-a:legacy-1',
        msgId: 'legacy-1',
        sessionKey: 'pme:prt-o3-a',
        partnerId: 'prt-o3-a',
        channel: 'whatsapp',
        chatId: pnJid,
        rawChatId: lidJid,
        text: 'Oi, ainda estou falando com o humano',
      });
      assert.equal(legacyRes.paused, true);
      assert.equal(legacyRes.legacyLidPaused, true);
      assert.equal(legacyRes.conversationId, legacyConv.id);

      // 4. handleOperatorPhoneReply (texto + foto sem legenda) pausa conversa ativa e silencia próxima msg da cliente
      const phoneJid = '5511970008888@s.whatsapp.net';
      const activeCust = fx.customerRepository.upsert({
        partnerId: 'prt-o3-a',
        channel: 'whatsapp',
        externalId: phoneJid,
        name: 'Carla',
      });
      const activeConv = fx.conversationRepository.upsertConversation({
        partnerId: 'prt-o3-a',
        customerId: activeCust.id,
        channel: 'whatsapp',
        externalChatId: phoneJid,
      });
      assert.equal(activeConv.is_paused, 0);

      const r1 = await fx.sessionManager.handleOperatorPhoneReply({
        sessionKey: 'pme:prt-o3-a',
        chatId: phoneJid,
        text: 'Oi Carla, vou te mandar a foto agora!',
        hasMedia: false,
        mediaType: 'text',
      });
      assert.equal(r1.paused, true);
      assert.equal(r1.newlyPaused, true);

      const r2 = await fx.sessionManager.handleOperatorPhoneReply({
        sessionKey: 'pme:prt-o3-a',
        chatId: phoneJid,
        text: '',
        hasMedia: true,
        mediaType: 'image',
      });
      assert.equal(r2.paused, true);
      assert.equal(r2.newlyPaused, false);

      const pausedConv = fx.conversationRepository.findById(activeConv.id, { partnerId: 'prt-o3-a' });
      assert.equal(pausedConv.is_paused, 1);
      assert.equal(pausedConv.human_requested, 1);
      assert.equal(pausedConv.paused_context.length, 2);
      assert.equal(pausedConv.paused_context[0].role, 'operator');
      assert.equal(pausedConv.paused_context[1].text, '[Mídia enviada pela equipe: imagem]');

      const suppressed = await fx.sessionManager.handleIncomingEvent({
        eventKey: 'pme:prt-o3-a:after-phone-1',
        msgId: 'after-phone-1',
        sessionKey: 'pme:prt-o3-a',
        partnerId: 'prt-o3-a',
        channel: 'whatsapp',
        chatId: phoneJid,
        text: 'Adorei a foto!',
      });
      assert.equal(suppressed.paused, true);
      const afterClient = fx.conversationRepository.findById(activeConv.id, { partnerId: 'prt-o3-a' });
      assert.equal(afterClient.paused_context.at(-1).role, 'customer');
      assert.equal(afterClient.paused_context.at(-1).text, 'Adorei a foto!');
    } finally {
      await fx.cleanup();
    }
  });
});
