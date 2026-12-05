'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { DatabaseManager } = require('../core/storage/DatabaseManager');
const { PartnerRepository } = require('../core/storage/repositories/PartnerRepository');
const { AuthRepository } = require('../core/storage/repositories/AuthRepository');
const { CatalogRepository } = require('../core/storage/repositories/CatalogRepository');
const { CustomerRepository } = require('../core/storage/repositories/CustomerRepository');
const { ConversationRepository } = require('../core/storage/repositories/ConversationRepository');
const { AppointmentRepository } = require('../core/storage/repositories/AppointmentRepository');
const { OrderRepository } = require('../core/storage/repositories/OrderRepository');
const { QueueRepository } = require('../core/storage/repositories/QueueRepository');
const { StorefrontRepository } = require('../core/storage/repositories/StorefrontRepository');
const { LifecycleManager } = require('../core/lifecycle/LifecycleManager');

const EXPECTED_TABLES = [
  'schema_migrations',
  'partners',
  'user_sessions',
  'catalog_items',
  'customers',
  'conversations',
  'messages',
  'appointments',
  'orders',
  'processed_events',
  'outbox_queue',
  'reminders',
  'audit_logs',
  'partner_integrations',
  'storefront_configs',
  'storefront_categories',
];

function createInMemorySetup() {
  const dbManager = new DatabaseManager({ dbPath: ':memory:' });
  dbManager.init();
  return {
    dbManager,
    partners: new PartnerRepository(dbManager),
    auth: new AuthRepository(dbManager),
    catalog: new CatalogRepository(dbManager),
    customers: new CustomerRepository(dbManager),
    conversations: new ConversationRepository(dbManager),
    appointments: new AppointmentRepository(dbManager),
    orders: new OrderRepository(dbManager),
    queue: new QueueRepository(dbManager),
    storefront: new StorefrontRepository(dbManager),
  };
}

describe('Layer 1 — Foundation, SQLite Storage & LifecycleManager', () => {
  test('1. Migrations limpas em :memory: e em arquivo temporário com PRAGMAs obrigatórios', () => {
    // 1a. :memory:
    const memDb = new DatabaseManager({ dbPath: ':memory:' });
    const firstMem = memDb.init();
    assert.deepEqual(firstMem.applied, [1, 2, 3, 4, 5, 6, 7]);
    assert.equal(firstMem.currentVersion, 7);

    const secondMem = memDb.migrate();
    assert.deepEqual(secondMem.applied, []);
    assert.deepEqual(secondMem.skipped, [1, 2, 3, 4, 5, 6, 7]);
    assert.equal(secondMem.currentVersion, 7);

    const partnerCols = memDb
      .getDb()
      .prepare('PRAGMA table_info(partners)')
      .all()
      .map((c) => c.name);
    assert.ok(partnerCols.includes('logo_data_url'), 'Migration 002 must add logo_data_url');

    const catalogCols = memDb
      .getDb()
      .prepare('PRAGMA table_info(catalog_items)')
      .all()
      .map((c) => c.name);
    for (const col of [
      'short_code',
      'sku',
      'brand',
      'category_id',
      'photo_url',
      'promo_price_cents',
      'manual_sold_out',
    ]) {
      assert.ok(catalogCols.includes(col), `Migration 005 must add catalog_items.${col}`);
    }

    const orderCols = memDb
      .getDb()
      .prepare('PRAGMA table_info(orders)')
      .all()
      .map((c) => c.name);
    for (const col of [
      'origin',
      'subtotal_cents',
      'delivery_fee_cents',
      'payment_splits_json',
      'cash_tendered_cents',
      'change_due_cents',
      'after_hours_flag',
      'next_open_label',
      'checkout_metadata_json',
    ]) {
      assert.ok(orderCols.includes(col), `Migration 005 must add orders.${col}`);
    }

    const sfConfigCols = memDb
      .getDb()
      .prepare('PRAGMA table_info(storefront_configs)')
      .all()
      .map((c) => c.name);
    for (const col of ['notice_enabled', 'notice_title', 'notice_message', 'notice_style']) {
      assert.ok(sfConfigCols.includes(col), `Migration 007 must add storefront_configs.${col}`);
    }

    const memTables = memDb
      .getDb()
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((r) => r.name);
    for (const table of EXPECTED_TABLES) {
      assert.ok(memTables.includes(table), `Missing table in :memory: DB: ${table}`);
    }
    memDb.close();
    assert.equal(memDb.isOpen(), false);

    // 1a-bis. Migration 005 backfill verification on pre-005 data
    const { DatabaseSync } = require('node:sqlite');
    const backfillDb = new DatabaseSync(':memory:');
    try {
      require('../core/storage/migrations/001_initial_schema').up(backfillDb);
      require('../core/storage/migrations/002_partner_profile_extensions').up(backfillDb);
      require('../core/storage/migrations/003_catalog_stock_control').up(backfillDb);
      require('../core/storage/migrations/004_multitenant_perf_indexes').up(backfillDb);
      backfillDb
        .prepare("INSERT INTO partners (id, email, display_name) VALUES (?, ?, ?)")
        .run('p-bf-1', 'bf1@autonmax.dev', 'Confeitaria Sabor & Arte');
      backfillDb
        .prepare(
          "INSERT INTO catalog_items (id, partner_id, item_type, name, price_cents, version_hash) VALUES (?, ?, 'PRODUCT', 'Bolo', 4500, 'h1')"
        )
        .run('itm-p1', 'p-bf-1');
      backfillDb
        .prepare(
          "INSERT INTO catalog_items (id, partner_id, item_type, name, price_cents, version_hash) VALUES (?, ?, 'SERVICE', 'Consultoria', 9000, 'h2')"
        )
        .run('itm-s1', 'p-bf-1');
      backfillDb
        .prepare(
          "INSERT INTO orders (id, partner_id, client_name, items_json, total_cents) VALUES (?, ?, 'Ana', '[]', 4500)"
        )
        .run('ord-bf-1', 'p-bf-1');

      const mig5 = require('../core/storage/migrations/005_storefront_and_checkout');
      mig5.up(backfillDb);
      // Idempotent second execution of up()
      mig5.up(backfillDb);

      const bfConfig = backfillDb
        .prepare('SELECT * FROM storefront_configs WHERE partner_id = ?')
        .get('p-bf-1');
      assert.ok(bfConfig);
      assert.equal(bfConfig.published, 0);
      assert.equal(bfConfig.slug, 'confeitaria-sabor-arte');

      const bfP = backfillDb
        .prepare('SELECT short_code FROM catalog_items WHERE id = ?')
        .get('itm-p1');
      const bfS = backfillDb
        .prepare('SELECT short_code FROM catalog_items WHERE id = ?')
        .get('itm-s1');
      assert.equal(bfP.short_code, 'P01');
      assert.equal(bfS.short_code, 'S01');

      const bfOrder = backfillDb
        .prepare('SELECT subtotal_cents, total_cents, origin FROM orders WHERE id = ?')
        .get('ord-bf-1');
      assert.equal(bfOrder.subtotal_cents, 4500);
      assert.equal(bfOrder.origin, 'WHATSAPP_DIRECT');
    } finally {
      backfillDb.close();
    }

    // 1b. Temporary file on disk (verifies WAL + PRAGMAs + persistence)
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autonmax-vnext-l1-'));
    const dbPath = path.join(tmpDir, 'nested', 'autonmax.db');
    const fileDb = new DatabaseManager({ dbPath });

    try {
      const migrationRes = fileDb.init();
      assert.deepEqual(migrationRes.applied, [1, 2, 3, 4, 5, 6, 7]);
      assert.ok(fs.existsSync(dbPath), 'SQLite database file should be created');

      const pragmas = fileDb.getPragmas();
      assert.equal(pragmas.journal_mode.toLowerCase(), 'wal');
      assert.equal(pragmas.synchronous, 1); // NORMAL = 1
      assert.equal(pragmas.foreign_keys, 1);
      assert.equal(pragmas.busy_timeout, 5000);

      const applied = fileDb.getAppliedMigrations();
      assert.equal(applied.length, 7);
      assert.equal(applied[0].version, 1);
      assert.equal(applied[1].version, 2);
      assert.equal(applied[2].version, 3);
      assert.equal(applied[3].version, 4);
      assert.equal(applied[4].version, 5);
      assert.equal(applied[5].version, 6);
      assert.equal(applied[6].version, 7);

      const idxRow = fileDb
        .getDb()
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_appointments_unique_slot'"
        )
        .get();
      assert.ok(idxRow, 'idx_appointments_unique_slot index must exist');

      const perfIdxRow = fileDb
        .getDb()
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_catalog_partner_active_type'"
        )
        .get();
      assert.ok(perfIdxRow, 'Migration 004 composite index idx_catalog_partner_active_type must exist');

      for (const idxName of [
        'idx_storefront_configs_slug',
        'idx_sf_categories_partner_order',
        'idx_catalog_partner_short_code',
        'idx_catalog_partner_category',
        'idx_orders_partner_origin_created',
      ]) {
        const sfIdx = fileDb
          .getDb()
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
          .get(idxName);
        assert.ok(sfIdx, `Migration 005 index ${idxName} must exist`);
      }

      fileDb.close();
      assert.equal(fileDb.isOpen(), false);

      // Reopen to verify idempotency across restarts
      const reopened = new DatabaseManager({ dbPath });
      try {
        const rerun = reopened.init();
        assert.deepEqual(rerun.applied, []);
        assert.deepEqual(rerun.skipped, [1, 2, 3, 4, 5, 6, 7]);
      } finally {
        reopened.close();
      }
    } finally {
      fileDb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('2. Constraint de concorrência (double-booking): falha atômica em idx_appointments_unique_slot', () => {
    const { dbManager, partners, catalog, customers, appointments } = createInMemorySetup();

    try {
      const partner = partners.create({
        id: 'partner-1',
        email: 'clinic@autonmax.dev',
        displayName: 'Clínica Modelo',
      });
      const service = catalog.create({
        id: 'svc-corte',
        partnerId: partner.id,
        itemType: 'SERVICE',
        name: 'Consulta Padrão',
        priceCents: 15000,
        durationMinutes: 30,
      });
      const customerA = customers.upsert({
        id: 'cust-a',
        partnerId: partner.id,
        channel: 'whatsapp',
        externalId: '5511999990001@s.whatsapp.net',
        name: 'Alice',
      });
      const customerB = customers.upsert({
        id: 'cust-b',
        partnerId: partner.id,
        channel: 'whatsapp',
        externalId: '5511999990002@s.whatsapp.net',
        name: 'Bruno',
      });

      const first = appointments.create({
        id: 'appt-1',
        partnerId: partner.id,
        customerId: customerA.id,
        catalogItemId: service.id,
        clientName: 'Alice',
        dateStr: '2026-12-01',
        timeSlot: '10:00',
        idempotencyKey: 'idem-appt-1',
      });
      assert.equal(first.status, 'CONFIRMED');

      // Duplicate CONFIRMED booking on exact same (partner_id, date_str, time_slot)
      assert.throws(
        () => {
          appointments.create({
            id: 'appt-2',
            partnerId: partner.id,
            customerId: customerB.id,
            catalogItemId: service.id,
            clientName: 'Bruno',
            dateStr: '2026-12-01',
            timeSlot: '10:00',
            idempotencyKey: 'idem-appt-2',
          });
        },
        (err) => {
          assert.equal(err.code, 'ERR_SQLITE_ERROR');
          assert.match(err.message, /UNIQUE constraint failed/i);
          return true;
        }
      );

      const dayAppointments = appointments.listByPartnerAndDate(
        partner.id,
        '2026-12-01'
      );
      assert.equal(dayAppointments.length, 1);
      assert.equal(dayAppointments[0].id, 'appt-1');

      // Partial index releases slot once first booking is CANCELLED
      appointments.cancel('appt-1');
      const rebooked = appointments.create({
        id: 'appt-3',
        partnerId: partner.id,
        customerId: customerB.id,
        catalogItemId: service.id,
        clientName: 'Bruno',
        dateStr: '2026-12-01',
        timeSlot: '10:00',
      });
      assert.equal(rebooked.status, 'CONFIRMED');
      assert.equal(rebooked.client_name, 'Bruno');
    } finally {
      dbManager.close();
    }
  });

  test('3. Preservação por Soft-delete: alteração e desativação de catálogo preservam histórico', () => {
    const { dbManager, partners, catalog, customers, appointments, orders } =
      createInMemorySetup();

    try {
      const partner = partners.create({
        id: 'partner-soft',
        email: 'shop@autonmax.dev',
        displayName: 'Loja & Studio',
      });
      const customer = customers.upsert({
        id: 'cust-soft',
        partnerId: partner.id,
        channel: 'whatsapp',
        externalId: '5511888887777@s.whatsapp.net',
        name: 'Carla',
      });

      const service = catalog.create({
        id: 'svc-massage',
        partnerId: partner.id,
        itemType: 'SERVICE',
        name: 'Massagem Relaxante',
        description: 'Sessão de 60 minutos',
        priceCents: 18000,
        durationMinutes: 60,
      });
      const product = catalog.create({
        id: 'prd-oil',
        partnerId: partner.id,
        itemType: 'PRODUCT',
        name: 'Óleo Essencial',
        description: 'Frasco 50ml',
        priceCents: 6500,
      });

      const oldServiceHash = service.version_hash;
      const appt = appointments.create({
        id: 'appt-hist-1',
        partnerId: partner.id,
        customerId: customer.id,
        catalogItemId: service.id,
        clientName: 'Carla',
        dateStr: '2026-12-05',
        timeSlot: '14:00',
      });
      const order = orders.create({
        id: 'ord-hist-1',
        partnerId: partner.id,
        customerId: customer.id,
        clientName: 'Carla',
        items: [{ catalogItemId: product.id, qty: 2 }],
        paymentMethod: 'PIX',
        deliveryType: 'PICKUP',
      });

      assert.equal(appt.item_name_snapshot, 'Massagem Relaxante');
      assert.equal(appt.price_cents_snapshot, 18000);
      assert.equal(appt.duration_minutes_snapshot, 60);
      assert.equal(order.total_cents, 13000);

      // Update price/name and then soft-delete both catalog items
      const updatedService = catalog.update(service.id, {
        name: 'Massagem Premium Plus',
        priceCents: 25000,
        durationMinutes: 90,
      });
      assert.notEqual(updatedService.version_hash, oldServiceHash);

      const deactivatedService = catalog.softDelete(service.id);
      const deactivatedProduct = catalog.softDelete(product.id);
      assert.equal(deactivatedService.active, 0);
      assert.equal(deactivatedProduct.active, 0);

      // Active listings hide soft-deleted items
      assert.equal(catalog.listByPartner(partner.id).length, 0);
      assert.equal(catalog.listByPartner(partner.id, { includeInactive: true }).length, 2);

      // Cannot book or order deactivated items
      assert.throws(() => {
        appointments.create({
          partnerId: partner.id,
          catalogItemId: service.id,
          clientName: 'Novo Cliente',
          dateStr: '2026-12-06',
          timeSlot: '09:00',
        });
      }, /inactive/i);
      assert.throws(() => {
        orders.create({
          partnerId: partner.id,
          clientName: 'Novo Cliente',
          items: [{ catalogItemId: product.id, qty: 1 }],
        });
      }, /inactive/i);

      // Historical records remain intact with original snapshots
      const persistedAppt = appointments.findById('appt-hist-1');
      assert.equal(persistedAppt.item_name_snapshot, 'Massagem Relaxante');
      assert.equal(persistedAppt.price_cents_snapshot, 18000);
      assert.equal(persistedAppt.duration_minutes_snapshot, 60);

      const persistedOrder = orders.findById('ord-hist-1');
      assert.equal(persistedOrder.total_cents, 13000);
      assert.equal(persistedOrder.items[0].name, 'Óleo Essencial');
      assert.equal(persistedOrder.items[0].price_cents, 6500);
      assert.equal(persistedOrder.items[0].qty, 2);
    } finally {
      dbManager.close();
    }
  });

  test('4. Encerramento limpo: LifecycleManager fecha recursos em ordem inversa sem travar', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autonmax-vnext-lc-'));
    const dbPath = path.join(tmpDir, 'lifecycle.db');
    const dbManager = new DatabaseManager({ dbPath });
    dbManager.init();

    const closedOrder = [];
    const fakeProcess = new EventEmitter();
    const lifecycle = new LifecycleManager({
      drainTimeoutMs: 500,
      processRef: fakeProcess,
      logger: { error() { } },
    });

    try {
      lifecycle.installSignals();
      assert.equal(fakeProcess.listenerCount('SIGINT'), 1);
      assert.equal(fakeProcess.listenerCount('SIGTERM'), 1);

      lifecycle.register('sqlite', () => {
        dbManager.close();
        closedOrder.push('sqlite');
      });
      lifecycle.register('sockets', async () => {
        await Promise.resolve();
        closedOrder.push('sockets');
      });
      lifecycle.register('outbox-worker', () => {
        closedOrder.push('outbox-worker');
      });
      lifecycle.register('http-gateway', async () => {
        await Promise.resolve();
        closedOrder.push('http-gateway');
      });

      // Trigger via SIGTERM on isolated emitter (must not call process.exit)
      fakeProcess.emit('SIGTERM');
      const result = await lifecycle.shutdown('SIGTERM');

      assert.equal(result.ok, true);
      assert.deepEqual(closedOrder, [
        'http-gateway',
        'outbox-worker',
        'sockets',
        'sqlite',
      ]);
      assert.equal(dbManager.isOpen(), false);
      assert.equal(lifecycle.isClosed(), true);
      assert.equal(fakeProcess.listenerCount('SIGINT'), 0);
      assert.equal(fakeProcess.listenerCount('SIGTERM'), 0);

      // Idempotent second shutdown returns same result
      const second = await lifecycle.shutdown('SIGINT');
      assert.deepEqual(second, result);

      // Verify error isolation: an error in one resource does not block closing earlier ones
      const isolatedOrder = [];
      const lifecycleWithError = new LifecycleManager({
        drainTimeoutMs: 200,
        processRef: new EventEmitter(),
        logger: { error() { } },
      });
      lifecycleWithError.register('db-last', () => isolatedOrder.push('db-last'));
      lifecycleWithError.register('broken-step', () => {
        throw new Error('simulated close error');
      });
      lifecycleWithError.register('http-first', () => isolatedOrder.push('http-first'));

      const errResult = await lifecycleWithError.shutdown('test-error');
      assert.equal(errResult.ok, false);
      assert.equal(errResult.errors.length, 1);
      assert.equal(errResult.errors[0].name, 'broken-step');
      assert.deepEqual(isolatedOrder, ['http-first', 'db-last']);
    } finally {
      lifecycle.uninstallSignals();
      dbManager.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('5. Contrato completo dos Repositórios: Auth, Customers, Conversations, Queue, Storefront e Audit/Integrations', () => {
    const { dbManager, partners, auth, catalog, customers, conversations, orders, queue, storefront } =
      createInMemorySetup();

    try {
      const partner = partners.create({
        id: 'p-full',
        email: 'Full@Example.COM',
        displayName: 'Full Partner',
        workingHours: { mon: '09:00-18:00' },
      });
      assert.equal(partner.email, 'full@example.com');
      assert.deepEqual(partner.working_hours, { mon: '09:00-18:00' });

      // Partner integrations & audit logs
      const integration = partners.upsertIntegration({
        partnerId: partner.id,
        provider: 'google_calendar',
        credentials: { access_token: 'tok-123' },
        expiresAt: 1999999999000,
      });
      assert.equal(integration.credentials.access_token, 'tok-123');

      const audit = partners.recordAudit({
        partnerId: partner.id,
        eventType: 'BOOT_CHECK',
        severity: 'INFO',
        message: 'Storage initialized',
        metadata: { layer: 1 },
      });
      assert.equal(audit.metadata.layer, 1);
      assert.equal(partners.listAuditLogs(partner.id).length, 1);

      // Auth sessions
      const rawToken = 'secret-session-token';
      const now = 1_700_000_000_000;
      auth.createSession({
        token: rawToken,
        partnerId: partner.id,
        expiresAt: now + 60_000,
      });
      const tokenHash = AuthRepository.hashToken(rawToken);
      assert.ok(auth.findValidSession(tokenHash, now + 1000));
      assert.equal(auth.findValidSession(tokenHash, now + 120_000), null);
      assert.equal(auth.purgeExpiredSessions(now + 120_000), 1);

      // Customers & facts merge
      const customer = customers.upsert({
        id: 'cust-1',
        partnerId: partner.id,
        channel: 'whatsapp',
        externalId: '5511999999999@s.whatsapp.net',
        name: 'Diego',
        phone: '5511999999999',
        facts: { preferred_day: 'Friday' },
      });
      const merged = customers.updateFacts(customer.id, { allergy: 'none' });
      assert.deepEqual(merged.facts, { preferred_day: 'Friday', allergy: 'none' });
      assert.equal(customers.incrementVisits(customer.id).visits_count, 1);

      // Conversations, soft-pause, messages
      const conv = conversations.upsertConversation({
        id: 'conv-1',
        partnerId: partner.id,
        customerId: customer.id,
        channel: 'whatsapp',
        externalChatId: '5511999999999@s.whatsapp.net',
      });
      conversations.setPaused(conv.id, true, { humanRequested: true });
      const pausedConv = conversations.appendPausedContext(conv.id, {
        role: 'operator',
        text: 'Assumi o atendimento',
      });
      assert.equal(pausedConv.is_paused, 1);
      assert.equal(pausedConv.human_requested, 1);
      assert.equal(pausedConv.paused_context.length, 1);

      conversations.addMessage({
        id: 'msg-1',
        conversationId: conv.id,
        partnerId: partner.id,
        direction: 'INBOUND',
        role: 'user',
        content: 'Olá, quero agendar',
      });
      conversations.addMessage({
        id: 'msg-2',
        conversationId: conv.id,
        partnerId: partner.id,
        direction: 'OUTBOUND',
        role: 'assistant',
        content: 'Claro! Qual horário prefere?',
      });
      const recent = conversations.getRecentMessages(conv.id, 10);
      assert.equal(recent.length, 2);
      assert.equal(recent[0].id, 'msg-1');
      assert.equal(recent[1].id, 'msg-2');

      // Queue atomic idempotency + outbox lifecycle
      const firstEnqueue = queue.enqueueWithIdempotency({
        eventKey: 'wa:msg-100',
        sessionKey: DatabaseManager.sanitizeKey('pme:partner-1'),
        outboxId: 'out-1',
        channel: 'whatsapp',
        recipientId: '5511999999999@s.whatsapp.net',
        payload: { text: 'Confirmado!' },
        nextAttemptAt: now,
      });
      assert.equal(firstEnqueue.duplicate, false);
      assert.equal(firstEnqueue.enqueued, true);
      assert.equal(firstEnqueue.outbox.id, 'out-1');

      const dupEnqueue = queue.enqueueWithIdempotency({
        eventKey: 'wa:msg-100',
        sessionKey: DatabaseManager.sanitizeKey('pme:partner-1'),
        outboxId: 'out-2',
        channel: 'whatsapp',
        recipientId: '5511999999999@s.whatsapp.net',
        payload: { text: 'Duplicado!' },
        nextAttemptAt: now,
      });
      assert.equal(dupEnqueue.duplicate, true);
      assert.equal(dupEnqueue.enqueued, false);

      const due = queue.fetchDueOutbox({ nowMs: now + 100 });
      assert.equal(due.length, 1);
      assert.equal(due[0].payload.text, 'Confirmado!');

      const retried = queue.markOutboxRetry('out-1', { nextAttemptAt: now + 5000 });
      assert.equal(retried.attempts, 1);
      assert.equal(queue.fetchDueOutbox({ nowMs: now + 100 }).length, 0);

      const sent = queue.markOutboxSent('out-1');
      assert.equal(sent.status, 'SENT');

      // StorefrontRepository, CatalogRepository (Wave 1), OrderRepository (Wave 1) & AccountSeeder
      const { seedDefaultPartner } = require('../core/lifecycle/AccountSeeder');
      const seeded = seedDefaultPartner({
        partnerRepository: partners,
        storefrontRepository: storefront,
        email: 'seeder-sf@autonmax.dev',
        password: 'secret-password',
        displayName: 'Casa do Chocolate',
      });
      assert.equal(seeded.seeded, true);
      const seededCfg = storefront.findConfigByPartnerId(seeded.partner.id);
      assert.ok(seededCfg);
      assert.equal(seededCfg.slug, 'casa-do-chocolate');
      assert.equal(seededCfg.published, 0);

      // Categories CRUD + atomic nullification on delete
      const cat1 = storefront.createCategory(partner.id, { name: 'Trufas Artesanais', sortOrder: 1 });
      const cat2 = storefront.createCategory(partner.id, { name: 'Trufas Artesanais', sortOrder: 2 });
      assert.equal(cat1.slug, 'trufas-artesanais');
      assert.notEqual(cat2.slug, cat1.slug);
      assert.equal(storefront.listCategories(partner.id).length, 2);

      // CatalogRepository short_code, promo hash, effective_price_cents, manual_sold_out
      const legacyHash = CatalogRepository.computeVersionHash({
        id: 'cmp-1',
        itemType: 'PRODUCT',
        name: 'Trufa',
        description: '',
        priceCents: 650,
        durationMinutes: 30,
      });
      const promoHash = CatalogRepository.computeVersionHash({
        id: 'cmp-1',
        itemType: 'PRODUCT',
        name: 'Trufa',
        description: '',
        priceCents: 650,
        durationMinutes: 30,
        promoPriceCents: 550,
      });
      assert.notEqual(legacyHash, promoHash);

      const prdSf = catalog.create({
        partnerId: partner.id,
        itemType: 'PRODUCT',
        name: 'Trufa Avelã',
        priceCents: 650,
        promoPriceCents: 550,
        categoryId: cat1.id,
        trackStock: true,
        stockQuantity: 5,
      });
      assert.equal(prdSf.short_code, 'P01');
      assert.equal(prdSf.effective_price_cents, 550);
      assert.equal(prdSf.category_name, 'Trufas Artesanais');
      assert.equal(prdSf.is_sold_out, false);
      assert.equal(catalog.findByShortCode(partner.id, 'p01').id, prdSf.id);

      // manual_sold_out blocks decrementStockAtomic
      const pausedItem = catalog.setManualSoldOut(prdSf.id, partner.id, true);
      assert.equal(pausedItem.is_sold_out, true);
      assert.equal(catalog.decrementStockAtomic(prdSf.id, partner.id, 1).ok, false);
      catalog.setManualSoldOut(prdSf.id, partner.id, false);
      assert.equal(catalog.decrementStockAtomic(prdSf.id, partner.id, 2).remaining, 3);

      // Delete category nullifies catalog_items.category_id atomically
      assert.equal(storefront.deleteCategory(cat1.id, partner.id), true);
      assert.equal(catalog.findById(prdSf.id, { partnerId: partner.id }).category_id, null);

      // OrderRepository preserves version_hash/short_code/base_price_cents/promo_price_cents + checkout fields
      const sfOrder = orders.create({
        partnerId: partner.id,
        customerId: customer.id,
        clientName: 'Diego',
        origin: 'STOREFRONT_DIRECT',
        items: [{ catalogItemId: prdSf.id, qty: 2 }],
        deliveryType: 'DELIVERY',
        address: 'Rua Cacau, 123',
        paymentSplits: [{ method: 'CASH', amount_cents: 1100, cash_tendered_cents: 2000 }],
        cashTenderedCents: 2000,
        changeDueCents: 900,
        afterHoursFlag: true,
        nextOpenLabel: 'amanhã às 09:00',
        checkoutMetadata: { source: 'test' },
      });
      assert.equal(sfOrder.origin, 'STOREFRONT_DIRECT');
      assert.equal(sfOrder.subtotal_cents, 1100);
      assert.equal(sfOrder.delivery_fee_cents, 0);
      assert.equal(sfOrder.total_cents, 1100);
      assert.equal(sfOrder.cash_tendered_cents, 2000);
      assert.equal(sfOrder.change_due_cents, 900);
      assert.equal(sfOrder.after_hours_flag, true);
      assert.equal(sfOrder.items[0].short_code, 'P01');
      assert.equal(sfOrder.items[0].base_price_cents, 650);
      assert.equal(sfOrder.items[0].promo_price_cents, 550);
      assert.equal(sfOrder.items[0].version_hash, prdSf.version_hash);

      const metrics = storefront.getStorefrontMetrics(partner.id);
      assert.equal(metrics.totalOrders, 1);
      assert.equal(metrics.byOrigin.STOREFRONT_DIRECT.count, 1);
      assert.equal(metrics.afterHoursCount, 1);
    } finally {
      dbManager.close();
    }
  });

  test('6. Isolamento multi-tenant por partner_id e parametrização de DB_PATH', () => {
    const {
      dbManager,
      partners,
      catalog,
      customers,
      conversations,
      appointments,
      orders,
      storefront,
    } = createInMemorySetup();

    try {
      const pA = partners.create({
        id: 'partner-a',
        email: 'a@autonmax.dev',
        displayName: 'Parceiro A',
      });
      const pB = partners.create({
        id: 'partner-b',
        email: 'b@autonmax.dev',
        displayName: 'Parceiro B',
      });

      const svcA = catalog.create({
        id: 'svc-a',
        partnerId: pA.id,
        itemType: 'SERVICE',
        name: 'Serviço A',
        priceCents: 5000,
      });
      const prodA = catalog.create({
        id: 'prd-a',
        partnerId: pA.id,
        itemType: 'PRODUCT',
        name: 'Produto A',
        priceCents: 3000,
      });
      const custA = customers.upsert({
        id: 'cust-a-iso',
        partnerId: pA.id,
        channel: 'whatsapp',
        externalId: '551100000001@s.whatsapp.net',
        name: 'Cliente A',
      });
      const convA = conversations.upsertConversation({
        id: 'conv-a-iso',
        partnerId: pA.id,
        customerId: custA.id,
        channel: 'whatsapp',
        externalChatId: '551100000001@s.whatsapp.net',
      });
      conversations.addMessage({
        id: 'msg-a-iso',
        conversationId: convA.id,
        partnerId: pA.id,
        direction: 'INBOUND',
        role: 'user',
        content: 'Oi',
      });
      const apptA = appointments.create({
        id: 'appt-a-iso',
        partnerId: pA.id,
        customerId: custA.id,
        catalogItemId: svcA.id,
        clientName: 'Cliente A',
        dateStr: '2026-12-10',
        timeSlot: '11:00',
      });
      const orderA = orders.create({
        id: 'ord-a-iso',
        partnerId: pA.id,
        customerId: custA.id,
        clientName: 'Cliente A',
        items: [{ catalogItemId: prodA.id, qty: 1 }],
      });

      // Partner B cannot read or mutate Partner A records when partnerId is scoped
      assert.equal(catalog.findById(svcA.id, { partnerId: pB.id }), null);
      assert.equal(catalog.update(svcA.id, { name: 'Hack' }, { partnerId: pB.id }), null);
      assert.equal(customers.findById(custA.id, { partnerId: pB.id }), null);
      assert.equal(customers.updateFacts(custA.id, { hack: true }, { partnerId: pB.id }), null);
      assert.equal(conversations.findById(convA.id, { partnerId: pB.id }), null);
      assert.equal(conversations.listMessages(convA.id, { partnerId: pB.id }).length, 0);
      assert.equal(appointments.findById(apptA.id, { partnerId: pB.id }), null);
      assert.equal(appointments.cancel(apptA.id, { partnerId: pB.id }), null);
      assert.equal(orders.findById(orderA.id, { partnerId: pB.id }), null);
      assert.equal(orders.cancel(orderA.id, { partnerId: pB.id }), null);

      // Partner A's records remain intact
      assert.equal(catalog.findById(svcA.id, { partnerId: pA.id }).name, 'Serviço A');
      assert.equal(appointments.findById(apptA.id, { partnerId: pA.id }).status, 'CONFIRMED');
      assert.equal(orders.findById(orderA.id, { partnerId: pA.id }).status, 'CONFIRMED');

      // Storefront cross-tenant slug collision & category isolation
      storefront.ensureConfig(pA.id, { slug: 'loja-a', title: 'Loja A' });
      storefront.ensureConfig(pB.id, { slug: 'loja-b', title: 'Loja B' });
      assert.equal(storefront.isSlugAvailable('loja-a', pA.id), true);
      assert.equal(storefront.isSlugAvailable('loja-a', pB.id), false);
      assert.throws(
        () => storefront.upsertConfig(pB.id, { slug: 'loja-a' }),
        (err) => err.code === 'SLUG_ALREADY_TAKEN' && err.statusCode === 409
      );
      const catA = storefront.createCategory(pA.id, { name: 'Categoria A' });
      assert.equal(storefront.findCategoryById(catA.id, { partnerId: pB.id }), null);
      assert.equal(storefront.deleteCategory(catA.id, pB.id), false);

      // Parameterized DB_PATH resolution
      const prevDbPath = process.env.DB_PATH;
      try {
        process.env.DB_PATH = '/var/data/autonmax.db';
        const prodMgr = new DatabaseManager();
        assert.equal(prodMgr.dbPath, '/var/data/autonmax.db');
        delete process.env.DB_PATH;
        const localMgr = new DatabaseManager();
        assert.equal(
          localMgr.dbPath,
          path.resolve(process.cwd(), 'workspace', 'autonmax.db')
        );
      } finally {
        if (prevDbPath === undefined) {
          delete process.env.DB_PATH;
        } else {
          process.env.DB_PATH = prevDbPath;
        }
      }
    } finally {
      dbManager.close();
    }
  });
});
