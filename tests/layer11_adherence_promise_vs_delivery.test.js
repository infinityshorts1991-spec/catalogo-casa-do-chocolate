'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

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

const { CatalogService } = require('../core/domain/CatalogService');
const { BookingService } = require('../core/domain/BookingService');
const { OrderService } = require('../core/domain/OrderService');
const { CustomerService } = require('../core/domain/CustomerService');
const { PdfService } = require('../core/domain/PdfService');
const { PaymentCalculator } = require('../core/domain/PaymentCalculator');
const { StoreHoursService } = require('../core/domain/StoreHoursService');
const { StorefrontService } = require('../core/domain/StorefrontService');

const { PromptPin, FORBIDDEN_PATTERNS } = require('../core/ai/PromptPin');
const EXPECTED_PROMPT_SHA256 =
  'f63c0d56c7f136c0d2f311383d12d67fdfb5f8cb86e3e3287e9b5f85df2ed00a';
const { AtomicOutputGuard } = require('../core/ai/AtomicOutputGuard');
const { AgentEngine } = require('../core/ai/AgentEngine');

const { GatewayServer } = require('../core/gateway/Server');
const { MediaStorageService } = require('../core/gateway/MediaStorageService');
const { PublicRateLimiter } = require('../core/gateway/middlewares/PublicRateLimiter');

const { createEnvironmentPorts, generateQrSvgDataUrl } = require('../app-web/src/ports/EnvironmentPorts');
const { StorefrontView } = require('../app-web/src/views/StorefrontView');
const { CatalogView } = require('../app-web/src/views/CatalogView');
const { OrdersView } = require('../app-web/src/views/OrdersView');
const { DashboardView, parseWorkingHoursState } = require('../app-web/src/views/DashboardView');

const ROOT_DIR = path.resolve(__dirname, '..');

// Minimal valid 1x1 lossless WebP (RIFF....WEBPVP8L...)
const SAMPLE_WEBP_DATA_URL =
  'data:image/webp;base64,' +
  Buffer.from([
    0x52, 0x49, 0x46, 0x46, // RIFF
    0x1a, 0x00, 0x00, 0x00, // size
    0x57, 0x45, 0x42, 0x50, // WEBP
    0x56, 0x50, 0x38, 0x4c, // VP8L
    0x0d, 0x00, 0x00, 0x00, // chunk size
    0x2f, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  ]).toString('base64');

function createTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function httpRequest(baseUrl, reqPath, options = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(reqPath, baseUrl);
    const bodyStr =
      options.body !== undefined
        ? typeof options.body === 'string'
          ? options.body
          : JSON.stringify(options.body)
        : null;

    const headers = { ...(options.headers || {}) };
    if (bodyStr !== null && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    if (bodyStr !== null) {
      headers['Content-Length'] = Buffer.byteLength(bodyStr, 'utf8');
    }

    const req = http.request(
      url,
      {
        method: options.method || 'GET',
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          const text = buffer.toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text,
            buffer,
            json,
          });
        });
      }
    );
    req.on('error', reject);
    if (bodyStr !== null) req.write(bodyStr);
    req.end();
  });
}

function createScriptedLlm(responses = []) {
  const queue = [...responses];
  return {
    models: { groq: 'scripted-test' },
    async generate() {
      const next = queue.shift();
      if (!next) {
        return {
          ok: true,
          text: 'Como posso ajudar?',
          toolCalls: [],
          providerUsed: 'scripted',
          model: 'scripted-test',
        };
      }
      return {
        ok: true,
        providerUsed: 'scripted',
        model: 'scripted-test',
        ...next,
      };
    },
  };
}

function createViewCtx(uiMode = 'advanced') {
  return {
    uiMode,
    featureFlags: { bookings: true, orders: true, softPause: true },
    ports: createEnvironmentPorts({ isNativePlatform: false }),
    syncQueue: { async enqueue() { return { ok: true }; } },
    outputActions: {},
  };
}

// ============================================================================
// DIMENSÃO A — BLUEPRINTS (DOCS 01, 02) × SCHEMA SQLITE, DOMÍNIO & PROMPTPIN
// ============================================================================
test('Layer 11 (Dim A): Migration 005 schema, indexes, constraints, backfills & PromptPin integrity', async () => {
  const tmpDir = createTmpDir('autonmax-l11-dimA-');
  const dbManager = new DatabaseManager({ dbPath: path.join(tmpDir, 'test.db') });
  dbManager.init();
  const db = dbManager.getDb();

  try {
    // 1. PromptPin immutability
    const promptPin = new PromptPin();
    const pinRes = promptPin.verifyAtBoot({ strict: true });
    assert.equal(pinRes.sha256, EXPECTED_PROMPT_SHA256);

    // 2. Verify tables and columns promised in Doc 01 Section 5
    const sfConfigCols = new Set(
      db.prepare('PRAGMA table_info(storefront_configs)').all().map((c) => c.name)
    );
    for (const col of [
      'partner_id', 'slug', 'published', 'title', 'subtitle', 'hero_text',
      'footer_text', 'store_emoji', 'whatsapp_override', 'phone', 'contact_info',
      'cover_url', 'logo_url', 'color_primary', 'color_accent', 'pix_key',
      'pix_key_type', 'pix_holder_name', 'max_credit_installments', 'manual_closed_override',
      'manual_closed_reason', 'created_at', 'updated_at',
    ]) {
      assert.ok(sfConfigCols.has(col), `Missing storefront_configs.${col}`);
    }

    const sfCatCols = new Set(
      db.prepare('PRAGMA table_info(storefront_categories)').all().map((c) => c.name)
    );
    for (const col of [
      'id', 'partner_id', 'name', 'slug', 'description', 'sort_order', 'active',
      'created_at', 'updated_at',
    ]) {
      assert.ok(sfCatCols.has(col), `Missing storefront_categories.${col}`);
    }

    const catalogCols = new Set(
      db.prepare('PRAGMA table_info(catalog_items)').all().map((c) => c.name)
    );
    for (const col of [
      'short_code', 'sku', 'brand', 'category_id', 'photo_url',
      'promo_price_cents', 'manual_sold_out',
    ]) {
      assert.ok(catalogCols.has(col), `Missing catalog_items.${col}`);
    }

    const orderCols = new Set(
      db.prepare('PRAGMA table_info(orders)').all().map((c) => c.name)
    );
    for (const col of [
      'origin', 'subtotal_cents', 'delivery_fee_cents', 'payment_splits_json',
      'cash_tendered_cents', 'change_due_cents', 'after_hours_flag',
      'next_open_label', 'checkout_metadata_json',
    ]) {
      assert.ok(orderCols.has(col), `Missing orders.${col}`);
    }

    // 3. Verify promised indexes
    const indexNames = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => r.name)
    );
    for (const idx of [
      'idx_storefront_configs_slug',
      'idx_sf_categories_partner_order',
      'idx_catalog_partner_short_code',
      'idx_catalog_partner_category',
      'idx_orders_partner_origin_created',
    ]) {
      assert.ok(indexNames.has(idx), `Missing index ${idx}`);
    }

    // 4. Verify all PaymentCalculator modes & Doc 02 error codes
    const calc = new PaymentCalculator();

    // CASH without change
    const cashExact = calc.compute(4500, [{ method: 'CASH', amount_cents: 4500, needs_change: false }]);
    assert.equal(cashExact.paymentMethodCode, 'CASH');
    assert.equal(cashExact.cashTenderedCents, 4500);
    assert.equal(cashExact.changeDueCents, 0);

    // CASH with change
    const cashChange = calc.compute(4500, [
      { method: 'CASH', amount_cents: 4500, needs_change: true, cash_tendered_cents: 10000 },
    ]);
    assert.equal(cashChange.changeDueCents, 5500);

    // PIX
    const pix = calc.compute(3000, [{ method: 'PIX', amount_cents: 3000 }]);
    assert.equal(pix.hasPix, true);
    assert.equal(pix.paymentMethodCode, 'PIX');

    // DEBIT_CARD
    const debit = calc.compute(3000, [{ method: 'DEBIT_CARD', amount_cents: 3000 }]);
    assert.equal(debit.splits[0].installments, 1);

    // CREDIT_CARD with exact cent remainder on first installment (R$ 100,00 / 3)
    const credit = calc.compute(
      10000,
      [{ method: 'CREDIT_CARD', amount_cents: 10000, installments: 3 }],
      { max_credit_installments: 6 }
    );
    assert.equal(credit.splits[0].first_installment_cents, 3334);
    assert.equal(credit.splits[0].installment_value_cents, 3333);
    assert.equal(
      credit.splits[0].first_installment_cents + credit.splits[0].installment_value_cents * 2,
      10000
    );

    // HYBRID with REMAINDER shortcut
    const hybrid = calc.compute(
      10000,
      [
        { method: 'CREDIT_CARD', amount_cents: 4000, installments: 2 },
        { method: 'CASH', amount_cents: 'REMAINDER', needs_change: true, cash_tendered_cents: 10000 },
      ],
      { max_credit_installments: 3 }
    );
    assert.equal(hybrid.paymentMethodCode, 'HYBRID');
    assert.equal(hybrid.splits[1].amount_cents, 6000);
    assert.equal(hybrid.changeDueCents, 4000);

    // Error codes promised in Doc 02
    assert.throws(
      () =>
        calc.compute(5000, [
          { method: 'CASH', amount_cents: 5000, needs_change: true, cash_tendered_cents: 3000 },
        ]),
      (err) => err.code === 'INSUFFICIENT_CASH_FOR_TOTAL'
    );
    assert.throws(
      () =>
        calc.compute(
          10000,
          [{ method: 'CREDIT_CARD', amount_cents: 10000, installments: 6 }],
          { max_credit_installments: 3 }
        ),
      (err) => err.code === 'INSTALLMENTS_EXCEED_LIMIT'
    );
    assert.throws(
      () =>
        calc.compute(10000, [
          { method: 'PIX', amount_cents: 4000 },
          { method: 'DEBIT_CARD', amount_cents: 5000 },
        ]),
      (err) => err.code === 'PAYMENT_SUM_MISMATCH'
    );

    // Domain errors: INVALID_SLUG, SLUG_ALREADY_TAKEN, ITEM_SOLD_OUT, INVALID_ITEM_TYPE, MISSING_CHECKOUT_FIELDS
    const partnerRepo = new PartnerRepository(dbManager);
    const sfRepo = new StorefrontRepository(dbManager);
    const catRepo = new CatalogRepository(dbManager);
    const sfService = new StorefrontService({
      dbManager,
      storefrontRepository: sfRepo,
      catalogRepository: catRepo,
      partnerRepository: partnerRepo,
    });
    const orderService = new OrderService({
      dbManager,
      catalogRepository: catRepo,
      partnerRepository: partnerRepo,
      storefrontRepository: sfRepo,
    });

    const p1 = partnerRepo.create({ email: 'p1@a.com', displayName: 'Loja Um' });
    const p2 = partnerRepo.create({ email: 'p2@a.com', displayName: 'Loja Dois' });
    sfRepo.ensureConfig(p1.id, { slug: 'loja-um' });
    sfRepo.ensureConfig(p2.id, { slug: 'loja-dois' });

    assert.throws(() => sfService.validateSlug('admin'), (err) => err.code === 'INVALID_SLUG');
    await assert.rejects(
      () => sfService.updateConfig(p2.id, { slug: 'loja-um' }),
      (err) => err.code === 'SLUG_ALREADY_TAKEN'
    );

    const soldOutProd = catRepo.create({
      partnerId: p1.id,
      itemType: 'PRODUCT',
      name: 'Bolo Esgotado',
      priceCents: 3000,
      manualSoldOut: true,
    });
    const svcItem = catRepo.create({
      partnerId: p1.id,
      itemType: 'SERVICE',
      name: 'Consultoria',
      priceCents: 8000,
      durationMinutes: 45,
    });
    const activeProd = catRepo.create({
      partnerId: p1.id,
      itemType: 'PRODUCT',
      name: 'Bolo Disponivel',
      priceCents: 3500,
    });

    assert.throws(
      () =>
        orderService.createOrder({
          partnerId: p1.id,
          items: [{ itemId: soldOutProd.id, qty: 1 }],
          clientName: 'Ana',
          confirmed: true,
        }),
      (err) => err.code === 'ITEM_SOLD_OUT'
    );
    assert.throws(
      () =>
        orderService.createOrder({
          partnerId: p1.id,
          items: [{ itemId: svcItem.id, qty: 1 }],
          clientName: 'Ana',
          confirmed: true,
        }),
      (err) => err.code === 'INVALID_ITEM_TYPE'
    );
    assert.throws(
      () =>
        orderService.createOrder({
          partnerId: p1.id,
          items: [{ itemId: activeProd.id, qty: 1 }],
          clientName: 'Ana',
          confirmed: true,
          strictCheckout: true,
        }),
      (err) =>
        err.code === 'MISSING_CHECKOUT_FIELDS' &&
        err.details.missing.includes('delivery_type') &&
        err.details.missing.includes('payment_method')
    );

    // 5. Verify deterministic receipt fields (Doc 02 Section 4.4)
    const receipt = AtomicOutputGuard.formatDeterministicReceipt({
      type: 'order',
      storefrontConfig: { pix_key: 'pix@loja.com', pix_key_type: 'EMAIL' },
      record: {
        id: 'ord_12345678',
        client_name: 'Maria',
        origin: 'STOREFRONT_DIRECT',
        items: [{ qty: 2, name: 'Trufa', price_cents: 500, subtotal_cents: 1000 }],
        subtotal_cents: 1000,
        total_cents: 1000,
        delivery_type: 'DELIVERY',
        address: 'Rua das Flores, 100 - Centro',
        payment_splits: [
          { method: 'PIX', amount_cents: 500 },
          {
            method: 'CASH',
            amount_cents: 500,
            needs_change: true,
            cash_tendered_cents: 2000,
            change_due_cents: 1500,
          },
        ],
        cash_tendered_cents: 2000,
        change_due_cents: 1500,
        notes: 'Sem canela',
        status: 'CONFIRMED',
        after_hours_flag: true,
        next_open_label: 'amanhã (terça-feira) a partir das 09:00',
      },
    });
    for (const token of [
      '[COMPROVANTE OFICIAL DE PEDIDO]',
      'Código: ord_12345678',
      'Cliente: Maria',
      'Origem: Vitrine Online',
      'Subtotal dos Produtos: R$ 10,00',
      'Total: R$ 10,00',
      'Modalidade: Entrega',
      'Endereço: Rua das Flores, 100 - Centro',
      'Taxa de entrega: A combinar com a loja',
      'Troco: Para R$ 20,00 -> levar R$ 15,00',
      'Chave Pix da loja: pix@loja.com (EMAIL)',
      'Observações: Sem canela',
      'Status: CONFIRMED',
      'Aviso de Horário:',
    ]) {
      assert.ok(receipt.includes(token), `Deterministic receipt missing: ${token}`);
    }

    // 6. Verify AgentEngine dynamic context never injects any of the 9 FORBIDDEN_PATTERNS
    const convRepo = new ConversationRepository(dbManager);
    const custRepo = new CustomerRepository(dbManager);
    const customer = custRepo.upsert({
      partnerId: p1.id,
      channel: 'whatsapp',
      externalId: '5511999990001@s.whatsapp.net',
      name: 'Maria',
    });
    const conv = convRepo.upsertConversation({
      partnerId: p1.id,
      customerId: customer.id,
      channel: 'whatsapp',
      externalChatId: '5511999990001@s.whatsapp.net',
    });
    sfRepo.upsertConfig(p1.id, { published: 1, pixKey: 'pix@loja.com', pixKeyType: 'EMAIL', maxCreditInstallments: 3 });
    const engine = new AgentEngine({ dbManager, llmRouter: createScriptedLlm() });
    const ctx = engine.buildContext({
      partnerId: p1.id,
      customerId: customer.id,
      conversationId: conv.id,
      currentUserMessage: 'Quero ver os produtos',
    });
    for (const pattern of FORBIDDEN_PATTERNS) {
      assert.equal(pattern.test(ctx.systemPrompt), false, `Forbidden pattern found in dynamic context: ${pattern}`);
    }
  } finally {
    dbManager.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// DIMENSÃO B — VITRINE PÚBLICA (storefront-web/js/store.js) × PUBLIC API × AI PARSER
// ============================================================================
test('Layer 11 (Dim B): Public storefront DTO contract parity & WhatsApp message parser fidelity', async () => {
  const tmpDir = createTmpDir('autonmax-l11-dimB-');
  const dbManager = new DatabaseManager({ dbPath: path.join(tmpDir, 'test.db') });
  dbManager.init();

  const partnerRepo = new PartnerRepository(dbManager);
  const sfRepo = new StorefrontRepository(dbManager);
  const catRepo = new CatalogRepository(dbManager);
  const sfService = new StorefrontService({
    dbManager,
    storefrontRepository: sfRepo,
    catalogRepository: catRepo,
    partnerRepository: partnerRepo,
    publicBaseUrl: 'https://loja.autonmax.test',
  });

  try {
    const partner = partnerRepo.create({
      email: 'vitrine@test.com',
      displayName: 'Casa do Cacau',
      workingHours: {
        weekly: [
          { dayOfWeek: 1, open: '09:00', close: '18:00', closed: false },
          { dayOfWeek: 2, open: '09:00', close: '18:00', closed: false },
        ],
      },
    });
    const cat = sfRepo.createCategory(partner.id, { name: 'Trufas', description: 'Artesanais', sortOrder: 1 });
    const prod = catRepo.create({
      partnerId: partner.id,
      itemType: 'PRODUCT',
      name: 'Trufa Belga 70%',
      description: 'Recheio cremoso',
      sku: 'TRF-70',
      brand: 'Cacau Fino',
      categoryId: cat.id,
      priceCents: 1500,
      promoPriceCents: 1200,
      trackStock: true,
      stockQuantity: 10,
      photoUrl: `/media/${DatabaseManager.sanitizeKey(partner.id)}/products/demo.webp`,
    });
    const svc = catRepo.create({
      partnerId: partner.id,
      itemType: 'SERVICE',
      name: 'Degustação Guiada',
      description: 'Sessão para 2 pessoas',
      priceCents: 9000,
      durationMinutes: 60,
    });
    await sfService.updateConfig(partner.id, {
      slug: 'casa-do-cacau',
      published: true,
      title: 'Casa do Cacau',
      subtitle: 'Chocolates artesanais',
      heroText: 'Feito hoje',
      footerText: 'Obrigado pela preferência',
      storeEmoji: '🍫',
      whatsappOverride: '11988887777',
      phone: '(11) 3333-4444',
      contactInfo: 'Seg a Sáb 09h-18h',
      colorPrimary: '#4a2511',
      colorAccent: '#d97706',
      pixKey: 'segredo-pix@cacau.com',
      pixKeyType: 'EMAIL',
      maxCreditInstallments: 4,
    });

    const publicCfg = await sfService.getPublicConfigBySlug('casa-do-cacau');
    const publicCatSnap = sfService.getPublicCatalogBySlug('casa-do-cacau');
    const publicCat = publicCatSnap.payload;

    // Exact config contract keys & types
    assert.equal(typeof publicCfg.slug, 'string');
    assert.equal(typeof publicCfg.title, 'string');
    assert.equal(typeof publicCfg.subtitle, 'string');
    assert.equal(typeof publicCfg.heroText, 'string');
    assert.equal(typeof publicCfg.footerText, 'string');
    assert.equal(typeof publicCfg.storeEmoji, 'string');
    assert.equal(publicCfg.whatsapp, '5511988887777');
    assert.equal(typeof publicCfg.phone, 'string');
    assert.equal(typeof publicCfg.contactInfo, 'string');
    assert.ok('coverUrl' in publicCfg);
    assert.ok('logoUrl' in publicCfg);
    assert.equal(publicCfg.colorPrimary, '#4a2511');
    assert.equal(publicCfg.colorAccent, '#d97706');
    assert.equal(typeof publicCfg.paymentInfo, 'object');
    assert.equal(publicCfg.paymentInfo.hasPixConfigured, true);
    assert.equal(publicCfg.paymentInfo.maxCreditInstallments, 4);
    assert.equal(typeof publicCfg.storeHours, 'object');
    assert.equal(typeof publicCfg.storeHours.isOpen, 'boolean');

    // Never leak private fields
    assert.equal('pix_key' in publicCfg, false);
    assert.equal('pixKey' in publicCfg, false);
    assert.equal('owner_jid' in publicCfg, false);
    assert.equal('password_hash' in publicCfg, false);

    // Exact catalog contract keys & types
    assert.equal(publicCat.hasProducts, true);
    assert.equal(publicCat.hasServices, true);
    assert.equal(Array.isArray(publicCat.categories), true);
    assert.equal(publicCat.categories.length, 1);
    assert.equal(publicCat.items.length, 2);

    const pDto = publicCat.items.find((i) => i.id === prod.id);
    assert.ok(pDto);
    for (const key of [
      'id', 'shortCode', 'itemType', 'name', 'sku', 'brand', 'description',
      'photoUrl', 'categoryId', 'categoryName', 'priceCents', 'promoPriceCents',
      'effectivePriceCents', 'durationMinutes', 'isSoldOut',
    ]) {
      assert.ok(key in pDto, `Public catalog item missing key: ${key}`);
    }
    assert.equal(pDto.effectivePriceCents, 1200);
    assert.equal(pDto.categoryName, 'Trufas');
    assert.equal('stock_quantity' in pDto, false);
    assert.equal('stockQuantity' in pDto, false);

    // Verify storefront-web/js/store.js reads only keys present in publicCfg / publicCat
    const storeJs = fs.readFileSync(path.join(ROOT_DIR, 'storefront-web', 'js', 'store.js'), 'utf8');
    const cfgReads = [...storeJs.matchAll(/\bcfg\.([a-zA-Z0-9_]+)/g)].map((m) => m[1]);
    for (const prop of new Set(cfgReads)) {
      assert.ok(prop in publicCfg, `store.js reads cfg.${prop} which is missing from public config DTO`);
    }

    // Reconstruct exact buildWhatsAppMessage output (with NBSP from pt-BR currency format & tampered price!)
    const tamperedWaMessage = [
      `${publicCfg.storeEmoji} *Novo Pedido — ${publicCfg.title}*`,
      '',
      '👤 *Cliente:* Carlos Silva',
      '',
      '🛒 *Itens do Pedido:*',
      `• 2x ${pDto.name} [#${pDto.shortCode}] — R$\u00A01,00/un (Subtotal: R$\u00A02,00)`,
      '',
      '💰 *Total do Pedido: R$\u00A02,00*',
      '',
      '📝 *Observação:* Embalar para presente',
      '',
      'Olá! Gostaria de confirmar a disponibilidade e combinar o pagamento/entrega.',
    ].join('\n');

    const catalogItems = catRepo.listByPartner(partner.id);
    const parsed = AgentEngine.parseStorefrontMessage(tamperedWaMessage, catalogItems);
    assert.equal(parsed.isStorefrontPayload, true);
    assert.equal(parsed.clientName, 'Carlos Silva');
    assert.equal(parsed.notes, 'Embalar para presente');
    assert.equal(parsed.items.length, 1);
    assert.equal(parsed.items[0].qty, 2);
    assert.equal(parsed.items[0].matchedItemId, prod.id);
    assert.equal(parsed.items[0].matchedShortCode, pDto.shortCode);

    // Origin classification: zero history -> STOREFRONT_DIRECT; recent history -> WHATSAPP_ASSISTED_STOREFRONT
    assert.equal(AgentEngine.classifyConversationOrigin(parsed, []), 'STOREFRONT_DIRECT');
    assert.equal(
      AgentEngine.classifyConversationOrigin(parsed, [
        { role: 'user', content: 'Oi, tem catálogo?', created_at: new Date().toISOString() },
      ]),
      'WHATSAPP_ASSISTED_STOREFRONT'
    );

    // Service CTA message parsed accurately
    const sDto = publicCat.items.find((i) => i.id === svc.id);
    const svcWaMsg = `${publicCfg.storeEmoji} Olá! Vi o serviço *${sDto.name}* [#${sDto.shortCode}] (${sDto.durationMinutes} min) na vitrine da *${publicCfg.title}* e gostaria de verificar horários disponíveis para agendar.`;
    const parsedSvc = AgentEngine.parseStorefrontMessage(svcWaMsg, catalogItems);
    assert.equal(parsedSvc.isStorefrontPayload, true);
    assert.equal(parsedSvc.isServiceInquiry, true);
    assert.equal(parsedSvc.items[0].matchedItemId, svc.id);
    assert.equal(parsedSvc.items[0].matchedItemType, 'SERVICE');
  } finally {
    dbManager.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// DIMENSÃO C — PAINEL PME (VIEWS × bootstrap.js) & ZERO BOTÕES PLACEBO
// ============================================================================
test('Layer 11 (Dim C): PME Views DOM bindings vs bootstrap.js, QR Code base64 & Weekly Hours selector', () => {
  const bootSrc = fs.readFileSync(path.join(ROOT_DIR, 'app-web', 'src', 'bootstrap.js'), 'utf8');
  const ctx = createViewCtx('advanced');

  // 1. StorefrontView: all 4 sub-tabs render cleanly AND QR Code actually renders with base64 SVG
  const sfView = new StorefrontView(ctx);
  const publicUrl = 'https://loja.autonmax.test/loja/casa-do-cacau';
  const qrDataUrl = generateQrSvgDataUrl(publicUrl);
  assert.ok(qrDataUrl.startsWith('data:image/svg+xml;base64,'), 'QR generator must emit base64 SVG data URL');

  const sfBaseData = {
    config: {
      slug: 'casa-do-cacau',
      published: 1,
      title: 'Casa do Cacau',
      subtitle: 'Artesanal',
      hero_text: 'Bem-vindo',
      footer_text: 'Rodapé',
      store_emoji: '🍫',
      whatsapp_override: '5511988887777',
      phone: '1133334444',
      contact_info: 'Seg-Sáb',
      cover_url: '/media/p1/cover/current-1.webp',
      logo_url: '/media/p1/logo/brand-1.webp',
      color_primary: '#4a2511',
      color_accent: '#d97706',
      pix_key: 'pix@cacau.com',
      pix_key_type: 'EMAIL',
      max_credit_installments: 3,
      manual_closed_override: 0,
      manual_closed_reason: '',
      publicUrl,
      effectiveWhatsapp: '5511988887777',
      whatsappSource: 'override',
      connectedSessionPhone: '5511911112222',
    },
    dashboard: {
      published: true,
      publicUrl,
      storeHours: { isOpen: true, closesAt: '18:00' },
      catalogSummary: { totalItems: 2, productsCount: 1, servicesCount: 1, soldOutCount: 0 },
      metrics: {
        totalOrders: 3,
        averageTicketCents: 4000,
        totalRevenueCents: 12000,
        afterHoursCount: 1,
        afterHoursRevenueCents: 4000,
        byOrigin: { STOREFRONT_DIRECT: { count: 2, revenueCents: 8000 } },
        byPaymentMethod: { CREDIT_CARD: { count: 2, amountCents: 8000 }, CASH: { count: 1, amountCents: 4000 } },
        topProducts: [{ name: 'Trufa Belga', qty: 4, revenueCents: 4800 }],
      },
    },
    categories: [{ id: 'cat_1', name: 'Trufas', description: 'Finas', sort_order: 1, active: 1 }],
    catalog: {
      items: [
        {
          id: 'item_1',
          shortCode: 'P01',
          type: 'PRODUCT',
          name: 'Trufa Belga',
          priceCents: 1500,
          promoPriceCents: 1200,
          sku: 'TRF-1',
          brand: 'Cacau',
          categoryId: 'cat_1',
          categoryName: 'Trufas',
          trackStock: true,
          stockQuantity: 5,
          manualSoldOut: false,
          isSoldOut: false,
          photoUrl: '/media/p1/products/p1.webp',
        },
      ],
      formOpen: true,
      editingItem: {
        id: 'item_1',
        shortCode: 'P01',
        type: 'PRODUCT',
        name: 'Trufa Belga',
        priceCents: 1500,
        promoPriceCents: 1200,
        photoUrl: '/media/p1/products/p1.webp',
        trackStock: true,
        stockQuantity: 5,
      },
    },
    categoryFormOpen: true,
  };

  const overviewHtml = sfView.render({ ...sfBaseData, activeTab: 'overview' });
  const catalogTabHtml = sfView.render({ ...sfBaseData, activeTab: 'catalog' });
  const categoriesTabHtml = sfView.render({ ...sfBaseData, activeTab: 'categories' });
  const settingsTabHtml = sfView.render({ ...sfBaseData, activeTab: 'settings' });

  // Regression guard for QR code rendering bug (was silently stripped by safeMediaUrl before fix)
  assert.ok(overviewHtml.includes('data-sf-qr-box="true"'), 'StorefrontView overview must render QR code box');
  assert.ok(overviewHtml.includes('data:image/svg+xml;base64,'), 'QR img src must contain base64 SVG');
  assert.ok(!overviewHtml.includes('undefined'), 'StorefrontView overview must not render literal undefined');
  assert.ok(!catalogTabHtml.includes('undefined'), 'StorefrontView catalog tab must not render literal undefined');
  assert.ok(!categoriesTabHtml.includes('undefined'), 'StorefrontView categories tab must not render literal undefined');
  assert.ok(!settingsTabHtml.includes('undefined'), 'StorefrontView settings tab must not render literal undefined');

  // 2. DashboardView weekly hours + selector fix in bootstrap.js
  const dashView = new DashboardView(ctx);
  const dashHtml = dashView.render({
    partner: {
      id: 'p_1',
      displayName: 'Casa do Cacau',
      storeSegment: 'Chocolateria',
      workingHours: {
        weekly: [
          { dayOfWeek: 1, open: '09:00', close: '18:00', closed: false },
          { dayOfWeek: 0, open: '09:00', close: '13:00', closed: true },
        ],
        notes: 'Feriados sob aviso',
      },
    },
    storefrontSummary: { published: true, publicUrl },
    catalog: sfBaseData.catalog.items,
  });
  assert.ok(dashHtml.includes('data-wh-weekly-editor="true"'));
  assert.ok(dashHtml.includes('data-nav-view="storefront"'));
  assert.ok(
    bootSrc.includes('[data-wh-weekly-editor] .wh-day-row[data-wh-day]'),
    'bootstrap.js must select only .wh-day-row[data-wh-day] (7 rows, not 28 descendant inputs)'
  );
  const parsedWh = parseWorkingHoursState({
    weekly: [{ dayOfWeek: 1, open: '08:30', close: '17:30', closed: false }],
  });
  assert.equal(parsedWh.hasWeekly, true);
  assert.equal(parsedWh.rows.length, 7);
  assert.equal(parsedWh.rows.find((r) => r.dayOfWeek === 1).open, '08:30');

  // 3. OrdersView renders all checkout fields including exact unequal installments
  const ordersView = new OrdersView(ctx);
  const ordersHtml = ordersView.render([
    {
      id: 'ord_abcdef1234',
      client_name: 'Carlos Silva',
      customer_phone: '5511999990001',
      origin: 'STOREFRONT_DIRECT',
      delivery_type: 'DELIVERY',
      address: 'Av Paulista, 1000 - Bela Vista',
      notes: 'Tocar interfone 42',
      status: 'CONFIRMED',
      total_cents: 16000,
      payment_splits: [
        {
          method: 'CREDIT_CARD',
          amount_cents: 10000,
          installments: 3,
          first_installment_cents: 3334,
          installment_value_cents: 3333,
        },
        {
          method: 'CASH',
          amount_cents: 6000,
          needs_change: true,
          cash_tendered_cents: 10000,
          change_due_cents: 4000,
        },
      ],
      cash_tendered_cents: 10000,
      change_due_cents: 4000,
      after_hours_flag: true,
      next_open_label: 'amanhã (segunda-feira) a partir das 09:00',
      created_at: '2026-11-29 22:00:00',
      items: [{ qty: 2, name: 'Cesta Gourmet', short_code: 'P02', price_cents: 8000, subtotal_cents: 16000 }],
    },
  ]);
  for (const expectedText of [
    'Vitrine Direta',
    'Entrega',
    'Crédito R$ 100,00 (3x: 1x R$ 33,34 + 2x R$ 33,33)',
    'Dinheiro R$ 60,00',
    'Recebido: R$ 100,00 • Troco: R$ 40,00',
    'Fora do Expediente',
    '5511999990001',
    'Av Paulista, 1000 - Bela Vista',
    'Tocar interfone 42',
    'data-export-orders-date="2026-11-29"',
  ]) {
    assert.ok(ordersHtml.includes(expectedText), `OrdersView missing expected detail: ${expectedText}`);
  }
  assert.ok(!ordersHtml.includes('undefined'));

  // 4. Exhaustive static check: every interactive data-*-action & form input name in the 4 views is handled in bootstrap.js
  const allRenderedHtml = [
    overviewHtml,
    catalogTabHtml,
    categoriesTabHtml,
    settingsTabHtml,
    dashHtml,
    ordersHtml,
  ].join('\n');

  const actionMatches = [...allRenderedHtml.matchAll(/(data-(?:[a-z]+-)?action)="([a-z0-9-]+)"/gi)];
  assert.ok(actionMatches.length >= 15, 'Should inspect a comprehensive set of UI actions');
  for (const [, attr, val] of actionMatches) {
    assert.ok(
      bootSrc.includes(`'${val}'`) || bootSrc.includes(`"${val}"`),
      `Dead/placebo UI button detected: ${attr}="${val}" not handled in bootstrap.js`
    );
  }

  for (const selectorAttr of [
    'data-sf-tab',
    'data-sf-holiday-toggle',
    'data-sf-holiday-reason',
    'data-sf-date-from',
    'data-sf-date-to',
    'data-sf-category-form',
    'data-sf-cat-edit',
    'data-sf-cat-delete',
    'data-sf-settings-form',
    'data-sf-media-file',
    'data-sf-remove-media',
    'data-catalog-form',
    'data-catalog-stock-toggle',
    'data-catalog-photo-file',
    'data-catalog-remove-photo',
    'data-catalog-soldout',
    'data-catalog-edit',
    'data-catalog-delete',
    'data-catalog-search',
    'data-sf-catalog-filter',
    'data-wh-use-weekly',
    'data-wh-field',
    'data-export-orders-date',
    'data-cancel-order',
    'data-share-order',
  ]) {
    assert.ok(
      bootSrc.includes(selectorAttr),
      `UI selector ${selectorAttr} is missing handler in bootstrap.js`
    );
  }
});

// ============================================================================
// DIMENSÃO D — JORNADA E2E REAL (VITRINE -> WHATSAPP -> IA -> PEDIDO -> PDF -> DASHBOARD)
// ============================================================================
test('Layer 11 (Dim D): Full E2E flow Storefront -> WhatsApp -> Hybrid Checkout -> ETag Invalidation -> Dashboard -> ASCII PDF', async () => {
  const tmpDir = createTmpDir('autonmax-l11-dimD-');
  const dbManager = new DatabaseManager({ dbPath: path.join(tmpDir, 'e2e.db') });
  dbManager.init();

  const partnerRepository = new PartnerRepository(dbManager);
  const authRepository = new AuthRepository(dbManager);
  const catalogRepository = new CatalogRepository(dbManager);
  const customerRepository = new CustomerRepository(dbManager);
  const conversationRepository = new ConversationRepository(dbManager);
  const appointmentRepository = new AppointmentRepository(dbManager);
  const orderRepository = new OrderRepository(dbManager);
  const queueRepository = new QueueRepository(dbManager);
  const storefrontRepository = new StorefrontRepository(dbManager);

  // Fixed reference time: Sunday 23:30 SP -> outside working hours (Mon-Fri 09:00-18:00)
  const fixedSundayNight = () => new Date('2026-11-30T02:30:00.000Z'); // 2026-11-29 23:30 America/Sao_Paulo (domingo)
  const storeHoursService = new StoreHoursService({ nowFn: fixedSundayNight });
  const paymentCalculator = new PaymentCalculator();
  const mediaStorageService = new MediaStorageService({
    mediaDir: path.join(tmpDir, 'media'),
    storefrontRepository,
    partnerRepository,
  });
  const storefrontService = new StorefrontService({
    dbManager,
    storefrontRepository,
    catalogRepository,
    partnerRepository,
    storeHoursService,
    mediaStorageService,
    publicBaseUrl: 'https://e2e.autonmax.test',
  });
  const catalogService = new CatalogService({
    dbManager,
    catalogRepository,
    onCatalogMutated: (pid) => storefrontService.invalidatePartnerCache(pid),
  });
  const bookingService = new BookingService({
    dbManager,
    appointmentRepository,
    catalogRepository,
    partnerRepository,
    nowFn: fixedSundayNight,
  });
  const orderService = new OrderService({
    dbManager,
    orderRepository,
    catalogRepository,
    partnerRepository,
    storefrontRepository,
    paymentCalculator,
    storeHoursService,
    onStockMutated: (pid) => storefrontService.invalidatePartnerCache(pid),
  });
  const customerService = new CustomerService({ dbManager, customerRepository });
  const pdfService = new PdfService();
  const publicRateLimiter = new PublicRateLimiter({ startCleanupTimer: false });

  const server = new GatewayServer({
    dbManager,
    partnerRepository,
    authRepository,
    catalogRepository,
    conversationRepository,
    appointmentRepository,
    queueRepository,
    storefrontRepository,
    catalogService,
    bookingService,
    orderService,
    pdfService,
    storefrontService,
    mediaStorageService,
    publicRateLimiter,
    jwtSecret: 'l11-test-secret-key-32-chars-min!!',
  });

  try {
    const { port } = await server.listen({ port: 0, host: '127.0.0.1' });
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. Register PME partner via REST
    const reg = await httpRequest(baseUrl, '/api/v1/auth/register', {
      method: 'POST',
      body: {
        email: 'dono@chocolates.test',
        password: 'Password123!',
        displayName: 'Ateliê do Cacau',
      },
    });
    assert.equal(reg.status, 201);
    const token = reg.json.data.token;
    const partnerId = reg.json.data.partner.id;
    const authHeaders = { Authorization: `Bearer ${token}` };

    // 2. Configure weekly working hours (Mon-Fri 09:00-18:00, Sun closed)
    const cfgPartner = await httpRequest(baseUrl, `/api/v1/partners/${partnerId}/config`, {
      method: 'PUT',
      headers: authHeaders,
      body: {
        workingHours: {
          weekly: [
            { dayOfWeek: 1, open: '09:00', close: '18:00', closed: false },
            { dayOfWeek: 2, open: '09:00', close: '18:00', closed: false },
            { dayOfWeek: 3, open: '09:00', close: '18:00', closed: false },
            { dayOfWeek: 4, open: '09:00', close: '18:00', closed: false },
            { dayOfWeek: 5, open: '09:00', close: '18:00', closed: false },
            { dayOfWeek: 6, open: '09:00', close: '13:00', closed: true },
            { dayOfWeek: 0, open: '09:00', close: '13:00', closed: true },
          ],
        },
      },
    });
    assert.equal(cfgPartner.status, 200);

    // 3. Create Category + Upload Product Photo + Create Promo Product (stock=5) + Create Service
    const catRes = await httpRequest(baseUrl, `/api/v1/partners/${partnerId}/storefront/categories`, {
      method: 'POST',
      headers: authHeaders,
      body: { name: 'Presentes', description: 'Caixas especiais', sortOrder: 1 },
    });
    assert.equal(catRes.status, 201);
    const categoryId = catRes.json.data.id;

    const photoUp = await httpRequest(baseUrl, `/api/v1/partners/${partnerId}/storefront/media/upload`, {
      method: 'POST',
      headers: authHeaders,
      body: { type: 'products', dataUrl: SAMPLE_WEBP_DATA_URL },
    });
    assert.equal(photoUp.status, 201);
    const photoUrl = photoUp.json.data.url;

    const prodRes = await httpRequest(baseUrl, `/api/v1/partners/${partnerId}/catalog`, {
      method: 'POST',
      headers: authHeaders,
      body: {
        name: 'Caixa Degustação 12 Trufas',
        type: 'PRODUCT',
        priceCents: 9000,
        promoPriceCents: 7500,
        sku: 'CX-12',
        brand: 'Ateliê',
        categoryId,
        photoUrl,
        trackStock: true,
        stockQuantity: 5,
        description: 'Seleção de trufas belgas',
      },
    });
    assert.equal(prodRes.status, 201);
    const product = prodRes.json.data;
    assert.equal(product.effectivePriceCents, 7500);
    assert.ok(product.shortCode);

    const svcRes = await httpRequest(baseUrl, `/api/v1/partners/${partnerId}/catalog`, {
      method: 'POST',
      headers: authHeaders,
      body: {
        name: 'Workshop de Temperagem',
        type: 'SERVICE',
        priceCents: 12000,
        durationMinutes: 90,
      },
    });
    assert.equal(svcRes.status, 201);

    // 4. Publish Storefront with Pix & 3x Credit Card
    const pubRes = await httpRequest(baseUrl, `/api/v1/partners/${partnerId}/storefront/config`, {
      method: 'PUT',
      headers: authHeaders,
      body: {
        slug: 'atelie-do-cacau',
        published: true,
        title: 'Ateliê do Cacau',
        subtitle: 'Chocolates finos',
        storeEmoji: '🍫',
        whatsappOverride: '11977776666',
        pixKey: 'pix@ateliedocacau.test',
        pixKeyType: 'EMAIL',
        maxCreditInstallments: 3,
      },
    });
    assert.equal(pubRes.status, 200);

    // 5. Public Storefront consumption: HTML + config + catalog + ETag 304
    const htmlRes = await httpRequest(baseUrl, '/loja/atelie-do-cacau');
    assert.equal(htmlRes.status, 200);
    assert.ok(htmlRes.text.includes('window.__STOREFRONT_BOOT__'));
    assert.ok(htmlRes.text.includes('og:title'));

    const pubCfgRes = await httpRequest(baseUrl, '/api/v1/public/store/atelie-do-cacau/config');
    assert.equal(pubCfgRes.status, 200);
    assert.equal(pubCfgRes.json.data.paymentInfo.maxCreditInstallments, 3);
    assert.equal(pubCfgRes.json.data.storeHours.isOpen, false);

    const pubCatRes1 = await httpRequest(baseUrl, '/api/v1/public/store/atelie-do-cacau/catalog');
    assert.equal(pubCatRes1.status, 200);
    const initialEtag = pubCatRes1.headers.etag;
    assert.ok(initialEtag);
    assert.equal(pubCatRes1.json.data.hasProducts, true);
    assert.equal(pubCatRes1.json.data.hasServices, true);

    const pubCat304 = await httpRequest(baseUrl, '/api/v1/public/store/atelie-do-cacau/catalog', {
      headers: { 'If-None-Match': initialEtag },
    });
    assert.equal(pubCat304.status, 304);

    // 6. Simulate WhatsApp customer arriving from Storefront with TAMPERED price (R$ 1,00)
    // Turn 1: LLM attempts premature create_order without delivery/payment -> MISSING_CHECKOUT_FIELDS -> asks in same turn
    // Turn 2: Customer provides DELIVERY + address + HYBRID (CREDIT_CARD 3x R$ 100,00 + CASH REMAINDER R$ 50,00 with R$ 100,00 bill)
    const scriptedLlm = createScriptedLlm([
      // Turn 1, iter 1: LLM calls create_order without delivery/payment
      {
        text: '',
        toolCalls: [
          {
            id: 'tc_1',
            name: 'create_order',
            arguments: {
              items: [{ short_code: product.shortCode, qty: 2 }],
              client_name: 'Beatriz',
              confirmed: true,
            },
          },
        ],
      },
      // Turn 1, iter 2: LLM returns empty text -> deterministic fallback asks for missing fields in same turn
      { text: '', toolCalls: [] },
      // Turn 2, iter 1: LLM calls create_order with full HYBRID checkout
      {
        text: '',
        toolCalls: [
          {
            id: 'tc_2',
            name: 'create_order',
            arguments: {
              items: [{ short_code: product.shortCode, qty: 2 }],
              client_name: 'Beatriz',
              delivery_type: 'DELIVERY',
              address: 'Rua Augusta, 500 - Consolação',
              payment_splits: [
                { method: 'CREDIT_CARD', amount_cents: 10000, installments: 3 },
                {
                  method: 'CASH',
                  amount_cents: 'REMAINDER',
                  needs_change: true,
                  cash_tendered_cents: 10000,
                },
              ],
              notes: 'Presente de aniversário',
              confirmed: true,
            },
          },
        ],
      },
      // Turn 2, iter 2: LLM confirms cleanly
      {
        text: 'Perfeito, Beatriz! Seu pedido de R$ 150,00 foi confirmado (R$ 100,00 no crédito em 3x e R$ 50,00 em dinheiro com troco de R$ 50,00 para R$ 100,00).',
        toolCalls: [],
      },
    ]);

    const agent = new AgentEngine({
      dbManager,
      llmRouter: scriptedLlm,
      catalogService,
      bookingService,
      orderService,
      customerService,
      storefrontService,
      storeHoursService,
      paymentCalculator,
      partnerRepository,
      conversationRepository,
      appointmentRepository,
      orderRepository,
      storefrontRepository,
      nowFn: fixedSundayNight,
    });

    const cust = customerRepository.upsert({
      partnerId,
      channel: 'whatsapp',
      externalId: '5511966665555@s.whatsapp.net',
      name: 'Beatriz',
      phone: '5511966665555',
    });
    const conv = conversationRepository.upsertConversation({
      partnerId,
      customerId: cust.id,
      channel: 'whatsapp',
      externalChatId: '5511966665555@s.whatsapp.net',
    });

    const storefrontWaPayload = [
      '🍫 *Novo Pedido — Ateliê do Cacau*',
      '',
      '👤 *Cliente:* Beatriz',
      '',
      '🛒 *Itens do Pedido:*',
      `• 2x ${product.name} [#${product.shortCode}] — R$\u00A01,00/un (Subtotal: R$\u00A02,00)`,
      '',
      '💰 *Total do Pedido: R$\u00A02,00*',
      '',
      '📝 *Observação:* Presente de aniversário',
      '',
      'Olá! Gostaria de confirmar a disponibilidade e combinar o pagamento/entrega.',
    ].join('\n');

    // Turn 1: Rejected by MISSING_CHECKOUT_FIELDS, asks in same turn with authoritative total R$ 150,00
    const turn1 = await agent.processTurn({
      partnerId,
      conversationId: conv.id,
      customerId: cust.id,
      customerPhone: '5511966665555',
      clientName: 'Beatriz',
      message: storefrontWaPayload,
    });
    assert.equal(turn1.ok, true);
    assert.equal(turn1.committedTransactions.length, 0);
    assert.equal(turn1.toolResults[0].result.code, 'MISSING_CHECKOUT_FIELDS');
    assert.ok(turn1.text.includes('R$ 150,00'), 'Turn 1 must report authoritative R$ 150,00 (ignoring tampered R$ 2,00)');
    assert.ok(/Entrega/i.test(turn1.text) && /pagamento/i.test(turn1.text));

    // Turn 2: Committed with hybrid payment + atomic stock decrement + receipt + ETag invalidation
    const turn2 = await agent.processTurn({
      partnerId,
      conversationId: conv.id,
      customerId: cust.id,
      customerPhone: '5511966665555',
      clientName: 'Beatriz',
      message: 'Entrega na Rua Augusta, 500 - Consolação. Quero 100 no crédito em 3x e o resto em dinheiro com nota de 100.',
    });
    assert.equal(turn2.ok, true);
    assert.equal(turn2.committedTransactions.length, 1);

    const committedOrder = turn2.committedTransactions[0].record;
    assert.equal(committedOrder.origin, 'STOREFRONT_DIRECT');
    assert.equal(committedOrder.total_cents, 15000); // 2 * 7500 promo price
    assert.equal(committedOrder.delivery_type, 'DELIVERY');
    assert.equal(committedOrder.cash_tendered_cents, 10000);
    assert.equal(committedOrder.change_due_cents, 5000);
    assert.equal(committedOrder.after_hours_flag, true);
    assert.equal(committedOrder.payment_splits.length, 2);

    // Deterministic receipt attached in Turn 2 reply
    assert.ok(turn2.text.includes('[COMPROVANTE OFICIAL DE PEDIDO]'));
    assert.ok(turn2.text.includes('Origem: Vitrine Online'));
    assert.ok(turn2.text.includes('Total: R$ 150,00'));
    assert.ok(turn2.text.includes('Troco: Para R$ 100,00 -> levar R$ 50,00'));
    assert.ok(turn2.text.includes('Aviso de Horário:'));

    // Atomic stock decremented 5 -> 3
    const updatedProduct = catalogRepository.findById(product.id, { partnerId });
    assert.equal(updatedProduct.stock_quantity, 3);

    // Storefront cache invalidated immediately after stock mutation (cache miss -> fresh build)
    assert.equal(storefrontService.getCacheStats().size, 0);

    // Force a stock-out mutation and verify ETag changes on public catalog
    await httpRequest(baseUrl, `/api/v1/partners/${partnerId}/catalog/${product.id}/sold-out`, {
      method: 'PATCH',
      headers: authHeaders,
      body: { soldOut: true },
    });
    const pubCatAfter = await httpRequest(baseUrl, '/api/v1/public/store/atelie-do-cacau/catalog', {
      headers: { 'If-None-Match': initialEtag },
    });
    assert.equal(pubCatAfter.status, 200);
    assert.notEqual(pubCatAfter.headers.etag, initialEtag);
    assert.equal(pubCatAfter.json.data.items.find((i) => i.id === product.id).isSoldOut, true);

    // 7. Storefront Dashboard aggregation reflects committed order
    const dashRes = await httpRequest(baseUrl, `/api/v1/partners/${partnerId}/storefront/dashboard`, {
      headers: authHeaders,
    });
    assert.equal(dashRes.status, 200);
    const metrics = dashRes.json.data.metrics;
    assert.equal(metrics.totalOrders, 1);
    assert.equal(metrics.totalRevenueCents, 15000);
    assert.equal(metrics.afterHoursCount, 1);
    assert.equal(metrics.byOrigin.STOREFRONT_DIRECT.count, 1);
    assert.equal(metrics.byPaymentMethod.CREDIT_CARD.amountCents, 10000);
    assert.equal(metrics.byPaymentMethod.CASH.amountCents, 5000);

    // 8. Orders REST list -> OrdersView.render() completeness
    const ordersRes = await httpRequest(baseUrl, `/api/v1/partners/${partnerId}/orders`, {
      headers: authHeaders,
    });
    assert.equal(ordersRes.status, 200);
    assert.equal(ordersRes.json.data.length, 1);
    const ordersView = new OrdersView(createViewCtx('advanced'));
    const renderedOrders = ordersView.render(ordersRes.json.data);
    assert.ok(renderedOrders.includes('Beatriz'));
    assert.ok(renderedOrders.includes('Vitrine Direta'));
    assert.ok(renderedOrders.includes('Rua Augusta, 500 - Consolação'));
    assert.ok(renderedOrders.includes('Recebido: R$ 100,00 • Troco: R$ 50,00'));
    assert.ok(renderedOrders.includes('Presente de aniversário'));

    // 9. Orders PDF endpoint returns valid pure-ASCII PDF 1.4 without emoji `?` artifacts
    const orderDate = String(committedOrder.created_at).slice(0, 10);
    const pdfRes = await httpRequest(
      baseUrl,
      `/api/v1/partners/${partnerId}/orders/pdf?date=${orderDate}`,
      { headers: authHeaders }
    );
    assert.equal(pdfRes.status, 200);
    assert.equal(pdfRes.headers['content-type'], 'application/pdf');
    assert.ok(pdfRes.text.startsWith('%PDF-1.4'));
    assert.ok(pdfRes.text.includes('Beatriz'));
    assert.ok(pdfRes.text.includes('Vitrine Online'));
    assert.ok(pdfRes.text.includes('Rua Augusta, 500 - Consolacao'));
    assert.ok(pdfRes.text.includes('Troco: Para R$ 100,00 -> levar R$ 50,00'));
    // Ensure pure ASCII bytes across entire PDF stream
    for (const byte of pdfRes.buffer) {
      assert.ok(byte <= 0x7f, `Non-ASCII byte 0x${byte.toString(16)} found in orders PDF`);
    }
  } finally {
    await server.close();
    mediaStorageService.stop();
    publicRateLimiter.stop();
    dbManager.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// DIMENSÃO E & F — DEPLOY MANIFESTS, ENV VARS, SW BYPASS, README & ROOT HYGIENE
// ============================================================================
test('Layer 11 (Dim E & F): Env vars parity in .env.example & render.*.yaml, sw.js bypass, valid README links & root hygiene', () => {
  const envExample = fs.readFileSync(path.join(ROOT_DIR, '.env.example'), 'utf8');
  const renderStarter = fs.readFileSync(path.join(ROOT_DIR, 'render.starter.yaml'), 'utf8');
  const renderFree = fs.readFileSync(path.join(ROOT_DIR, 'render.free.yaml'), 'utf8');
  const swJs = fs.readFileSync(path.join(ROOT_DIR, 'app-web', 'sw.js'), 'utf8');
  const readme = fs.readFileSync(path.join(ROOT_DIR, 'README.md'), 'utf8');

  const requiredRuntimeEnvVars = [
    'MEDIA_DIR',
    'PUBLIC_BASE_URL',
    'STOREFRONT_RATE_LIMIT_PER_MIN',
    'STOREFRONT_MEDIA_RATE_LIMIT_PER_MIN',
    'TRUST_PROXY',
  ];

  for (const envVar of requiredRuntimeEnvVars) {
    assert.ok(
      new RegExp(`^${envVar}=`, 'm').test(envExample),
      `.env.example missing ${envVar}`
    );
    assert.ok(
      renderStarter.includes(`key: ${envVar}`),
      `render.starter.yaml missing ${envVar}`
    );
    assert.ok(
      renderFree.includes(`key: ${envVar}`),
      `render.free.yaml missing ${envVar}`
    );
  }

  // Render reverse proxy MUST enable TRUST_PROXY="true"
  assert.match(renderStarter, /key:\s*TRUST_PROXY\r?\n\s*value:\s*"true"/);
  assert.match(renderFree, /key:\s*TRUST_PROXY\r?\n\s*value:\s*"true"/);

  // Persistent media dir on starter, workspace media dir on free
  assert.match(renderStarter, /key:\s*MEDIA_DIR\r?\n\s*value:\s*\/var\/data\/media/);
  assert.match(renderFree, /key:\s*MEDIA_DIR\r?\n\s*value:\s*\.\/workspace\/media/);

  // Service worker bypass for storefront & media
  for (const token of ['/loja', '/loja/', '/storefront', '/storefront/', '/media', '/media/']) {
    assert.ok(swJs.includes(`'${token}'`), `app-web/sw.js missing bypass for ${token}`);
  }

  // README reflects Layer 11 and all relative markdown links resolve to existing files
  assert.ok(readme.includes('layer11_adherence_promise_vs_delivery.test.js'));
  const relLinks = [...readme.matchAll(/\]\((\.\/[^)]+)\)/g)].map((m) => m[1]);
  assert.ok(relLinks.length >= 3, 'README should contain blueprint links');
  for (const relLink of relLinks) {
    const decoded = decodeURIComponent(relLink);
    const abs = path.resolve(ROOT_DIR, decoded);
    assert.ok(fs.existsSync(abs), `Broken link in README.md: ${relLink}`);
  }

  // Root hygiene: no stray temp scripts, output.txt, or donor folder
  const rootEntries = fs.readdirSync(ROOT_DIR);
  for (const name of rootEntries) {
    assert.equal(/^verify_onda.*\.js$/i.test(name), false, `Stray temp script in root: ${name}`);
    assert.notEqual(name.toLowerCase(), 'output.txt', 'Stray output.txt in root');
    assert.notEqual(name, 'catalogo-casa-do-chocolate', 'Donor folder must not exist in root');
  }
});
