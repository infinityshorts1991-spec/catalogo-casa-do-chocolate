'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { bootstrap } = require('../bin/start');
const { buildWeb } = require('../scripts/build_web');
const { DatabaseManager } = require('../core/storage/DatabaseManager');
const { loadMigrations } = require('../core/storage/migrations');
const { PartnerRepository } = require('../core/storage/repositories/PartnerRepository');
const { CustomerRepository } = require('../core/storage/repositories/CustomerRepository');
const { ConversationRepository } = require('../core/storage/repositories/ConversationRepository');
const { CatalogRepository } = require('../core/storage/repositories/CatalogRepository');
const { OrderRepository } = require('../core/storage/repositories/OrderRepository');
const { StorefrontRepository, RESERVED_SLUGS } = require('../core/storage/repositories/StorefrontRepository');
const { CatalogService } = require('../core/domain/CatalogService');
const { BookingService } = require('../core/domain/BookingService');
const { OrderService } = require('../core/domain/OrderService');
const { PaymentCalculator } = require('../core/domain/PaymentCalculator');
const { StoreHoursService } = require('../core/domain/StoreHoursService');
const { StorefrontService } = require('../core/domain/StorefrontService');
const { PdfService } = require('../core/domain/PdfService');
const { addDays, nowSP } = require('../core/domain/RegionalNormalizer');
const { PromptPin } = require('../core/ai/PromptPin');
const PROMPT_PIN_SHA256 = 'f63c0d56c7f136c0d2f311383d12d67fdfb5f8cb86e3e3287e9b5f85df2ed00a';
const { AgentEngine } = require('../core/ai/AgentEngine');
const { AtomicOutputGuard, formatDeterministicReceipt } = require('../core/ai/AtomicOutputGuard');
const { ChannelAdapter } = require('../core/messaging/ChannelAdapter');
const { LifecycleManager } = require('../core/lifecycle/LifecycleManager');

const VNEXT_ROOT = path.resolve(__dirname, '..');

// Minimal valid 1x1 PNG binary (67 bytes)
const VALID_PNG_BUFFER = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const VALID_PNG_DATA_URL = `data:image/png;base64,${VALID_PNG_BUFFER.toString('base64')}`;

// Minimal valid 1x1 JPEG binary (magic bytes FF D8 FF E0 + EOI FF D9)
const VALID_JPEG_BUFFER = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  0x01, 0x01, 0x00, 0x48, 0x00, 0x48, 0x00, 0x00, 0xff, 0xd9,
]);
const VALID_JPEG_DATA_URL = `data:image/jpeg;base64,${VALID_JPEG_BUFFER.toString('base64')}`;

const VALID_SVG_TEXT =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>';
const VALID_SVG_DATA_URL = `data:image/svg+xml;base64,${Buffer.from(VALID_SVG_TEXT, 'utf8').toString('base64')}`;

function createMockChannelAdapter(options = {}) {
  const connectedPhones = new Map(Object.entries(options.connectedPhones || {}));

  class Layer9MockAdapter extends ChannelAdapter {
    constructor() {
      super();
      this._statuses = new Map();
    }
    async connect(sessionKey) {
      this._statuses.set(sessionKey, 'CONNECTED');
    }
    async disconnect(sessionKey) {
      this._statuses.set(sessionKey, 'DISCONNECTED');
    }
    async getStatus(sessionKey) {
      return this._statuses.get(sessionKey) || 'DISCONNECTED';
    }
    async getQr() {
      return null;
    }
    getSessionDiagnostics(sessionKey) {
      const status = this._statuses.get(sessionKey) || 'DISCONNECTED';
      const phone = connectedPhones.get(sessionKey) || options.defaultPhone || null;
      return {
        sessionKey,
        status,
        phoneNumber: status === 'CONNECTED' ? phone : null,
        lastEventTime: new Date().toISOString(),
      };
    }
    async sendMessage() {
      return { ok: true, id: `mock_${crypto.randomUUID().slice(0, 8)}` };
    }
    async close() {
      this._statuses.clear();
    }
  }

  return new Layer9MockAdapter();
}

async function createWalBootstrap(options = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autonmax-l9-'));
  const dbPath = path.join(tmpDir, 'layer9_wal.sqlite');
  const sessionsDir = path.join(tmpDir, 'sessions');
  const mediaDir = path.join(tmpDir, 'media');

  const app = await bootstrap({
    dbPath,
    sessionsDir,
    mediaDir,
    port: 0,
    host: '127.0.0.1',
    startHttp: options.startHttp !== false,
    startWorker: false,
    startKeepAlive: false,
    startSqliteBackup: false,
    startMediaCleanup: false,
    installSignals: false,
    restoreSessions: false,
    startWatchdog: false,
    channelAdapter: options.channelAdapter || createMockChannelAdapter(),
    llmRouter: options.llmRouter,
    publicBaseUrl: options.publicBaseUrl,
    storefrontRateLimitPerMin: options.storefrontRateLimitPerMin,
    storefrontMediaRateLimitPerMin: options.storefrontMediaRateLimitPerMin,
  });

  const pragmas = app.dbManager.getPragmas();
  assert.equal(pragmas.journal_mode, 'wal');

  const baseUrl = app.listenInfo ? app.listenInfo.baseUrl : null;

  async function api(method, reqPath, body = null, headers = {}) {
    const res = await fetch(`${baseUrl}${reqPath}`, {
      method,
      headers: {
        ...(body !== null ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body !== null ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, headers: res.headers, text, json };
  }

  async function registerPartner(email, displayName, password = 'Password123!') {
    const res = await api('POST', '/api/v1/auth/register', {
      email,
      displayName,
      password,
    });
    assert.equal(res.status, 201, `registerPartner failed: ${res.text}`);
    return {
      partner: res.json.data.partner,
      token: res.json.data.token,
      authHeaders: { Authorization: `Bearer ${res.json.data.token}` },
    };
  }

  async function cleanup() {
    await app.lifecycle.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  return {
    tmpDir,
    dbPath,
    mediaDir,
    app,
    baseUrl,
    api,
    registerPartner,
    cleanup,
  };
}

function rawHttpGet(baseUrl, rawPath) {
  return new Promise((resolve, reject) => {
    const u = new URL(baseUrl);
    const req = http.request(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path: rawPath,
        method: 'GET',
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

function collectFilesRecursive(dir, extFilter = null) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFilesRecursive(full, extFilter));
    } else if (entry.isFile()) {
      if (!extFilter || extFilter(entry.name)) {
        out.push(full);
      }
    }
  }
  return out;
}

describe('Layer 9 — Storefront, Checkout Transacional, Pagamentos Híbridos & Mídia (16 Testes WAL)', () => {
  test('1. Migration 005, Backfill, short_code, RESERVED_SLUGS (400) & SLUG_ALREADY_TAKEN (409)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autonmax-l9-t1-'));
    const dbPath = path.join(tmpDir, 'migration_backfill.sqlite');
    const lifecycle = new LifecycleManager({ registerSignals: false });

    try {
      const dbManager = new DatabaseManager({ dbPath });
      dbManager.open();
      lifecycle.register('db', () => dbManager.close());
      assert.equal(dbManager.getPragmas().journal_mode, 'wal');

      // Apply only migrations 1..4 to simulate legacy database prior to Wave 1
      const allMigrations = loadMigrations();
      const pre005 = allMigrations.filter((m) => m.version < 5);
      assert.equal(pre005.length, 4);

      const rawDb = dbManager.getDb();
      rawDb.exec(
        'CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at DATETIME DEFAULT CURRENT_TIMESTAMP);'
      );
      for (const m of pre005) {
        rawDb.exec('BEGIN IMMEDIATE;');
        m.up(rawDb);
        rawDb.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(m.version);
        rawDb.exec('COMMIT;');
      }

      // Seed legacy partners, catalog_items (without short_code) and orders (without subtotal_cents)
      rawDb
        .prepare(
          `INSERT INTO partners (id, email, password_hash, display_name) VALUES (?, ?, ?, ?)`
        )
        .run('prt-legacy-a', 'a@legacy.test', 'salt:hash', 'Casa do Chocolate');
      rawDb
        .prepare(
          `INSERT INTO partners (id, email, password_hash, display_name) VALUES (?, ?, ?, ?)`
        )
        .run('prt-legacy-b', 'b@legacy.test', 'salt:hash', 'Casa do Chocolate');

      rawDb
        .prepare(
          `INSERT INTO catalog_items (id, partner_id, item_type, name, description, price_cents, duration_minutes, version_hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run('itm-p1', 'prt-legacy-a', 'PRODUCT', 'Trufa Tradicional', '20g', 500, 0, 'vh-p1');
      rawDb
        .prepare(
          `INSERT INTO catalog_items (id, partner_id, item_type, name, description, price_cents, duration_minutes, version_hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run('itm-s1', 'prt-legacy-a', 'SERVICE', 'Degustacao VIP', '30 min', 4500, 30, 'vh-s1');

      rawDb
        .prepare(
          `INSERT INTO orders (id, partner_id, client_name, items_json, total_cents, status)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run('ord-legacy-1', 'prt-legacy-a', 'Cliente Antigo', '[]', 1500, 'CONFIRMED');

      // Apply Migrations 005, 006 & 007 via dbManager.migrate()
      const res = dbManager.migrate();
      assert.deepEqual(res.applied, [5, 6, 7]);
      assert.equal(res.currentVersion, 7);

      // Idempotency: re-running migrate() and migration 005/006/007.up(rawDb) must be a clean no-op
      const rerun = dbManager.migrate();
      assert.deepEqual(rerun.applied, []);
      const mod005 = allMigrations.find((m) => m.version === 5);
      mod005.up(rawDb);
      const mod006 = allMigrations.find((m) => m.version === 6);
      mod006.up(rawDb);
      const mod007 = allMigrations.find((m) => m.version === 7);
      mod007.up(rawDb);

      // Verify backfill on storefront_configs (published = 0, unique slugs)
      const cfgA = rawDb
        .prepare('SELECT * FROM storefront_configs WHERE partner_id = ?')
        .get('prt-legacy-a');
      const cfgB = rawDb
        .prepare('SELECT * FROM storefront_configs WHERE partner_id = ?')
        .get('prt-legacy-b');
      assert.ok(cfgA && cfgB);
      assert.equal(Number(cfgA.published), 0);
      assert.equal(Number(cfgB.published), 0);
      assert.notEqual(cfgA.slug, cfgB.slug);

      // Verify short_code backfill (P01 / S01)
      const p1 = rawDb.prepare('SELECT short_code FROM catalog_items WHERE id = ?').get('itm-p1');
      const s1 = rawDb.prepare('SELECT short_code FROM catalog_items WHERE id = ?').get('itm-s1');
      assert.equal(p1.short_code, 'P01');
      assert.equal(s1.short_code, 'S01');

      // Verify orders.subtotal_cents backfill
      const ord = rawDb.prepare('SELECT subtotal_cents, total_cents FROM orders WHERE id = ?').get('ord-legacy-1');
      assert.equal(ord.subtotal_cents, 1500);
      assert.equal(ord.total_cents, 1500);

      // Verify RESERVED_SLUGS (400 INVALID_SLUG) & cross-tenant collision (409 SLUG_ALREADY_TAKEN)
      const sfService = new StorefrontService({ dbManager });
      for (const reserved of ['api', 'admin', 'loja', 'media']) {
        assert.ok(RESERVED_SLUGS.has(reserved));
        await assert.rejects(
          () => sfService.updateConfig('prt-legacy-a', { slug: reserved }),
          (err) => err.code === 'INVALID_SLUG' && err.statusCode === 400
        );
      }

      await sfService.updateConfig('prt-legacy-a', { slug: 'chocolates-alfa' });
      await assert.rejects(
        () => sfService.updateConfig('prt-legacy-b', { slug: 'chocolates-alfa' }),
        (err) => err.code === 'SLUG_ALREADY_TAKEN' && err.statusCode === 409
      );

      // Multi-tenant category isolation & atomic category_id nullification on delete
      const catA = sfService.createCategory('prt-legacy-a', { name: 'Trufas' });
      const catB = sfService.createCategory('prt-legacy-b', { name: 'Trufas' });
      assert.equal(catA.slug, catB.slug);
      assert.notEqual(catA.id, catB.id);

      rawDb
        .prepare('UPDATE catalog_items SET category_id = ? WHERE id = ?')
        .run(catA.id, 'itm-p1');
      sfService.deleteCategory('prt-legacy-a', catA.id);
      const p1After = rawDb.prepare('SELECT category_id FROM catalog_items WHERE id = ?').get('itm-p1');
      assert.equal(p1After.category_id, null);
      assert.equal(sfService.listCategories('prt-legacy-b').length, 1);
    } finally {
      await lifecycle.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('2. /loja/:slug Open Graph escapado contra XSS, /catalog ETag/304, invalidação imediata & 404 published=0', async () => {
    const fx = await createWalBootstrap();
    try {
      const { partner, authHeaders } = await fx.registerPartner(
        'vitrine@autonmax.test',
        'Doceria Teste'
      );

      // Create product
      const prodRes = await fx.api(
        'POST',
        `/api/v1/partners/${partner.id}/catalog`,
        {
          type: 'PRODUCT',
          name: 'Bombom Especial',
          description: 'Chocolate 70%',
          priceCents: 2500,
        },
        authHeaders
      );
      assert.equal(prodRes.status, 201);
      const item = prodRes.json.data;

      // Default published = 0 -> public routes return 404
      const cfgBefore = await fx.api('GET', `/api/v1/partners/${partner.id}/storefront/config`, null, authHeaders);
      assert.equal(cfgBefore.status, 200);
      const slug = cfgBefore.json.data.slug;

      assert.equal((await fx.api('GET', `/loja/${slug}`)).status, 404);
      assert.equal((await fx.api('GET', `/api/v1/public/store/${slug}/config`)).status, 404);
      assert.equal((await fx.api('GET', `/api/v1/public/store/${slug}/catalog`)).status, 404);

      // Publish with XSS payloads and cover image
      const xssTitle = 'Loja <script>alert("xss")</script>';
      const xssSubtitle = 'Doces " onmouseover="alert(1)';
      const pubRes = await fx.api(
        'PUT',
        `/api/v1/partners/${partner.id}/storefront/config`,
        {
          published: 1,
          slug: 'doceria-xss-safe',
          title: xssTitle,
          subtitle: xssSubtitle,
          coverUrl: '/media/demo/cover/hero.webp',
        },
        authHeaders
      );
      assert.equal(pubRes.status, 200);

      // GET /loja/:slug (zero-auth) renders Open Graph escaped against XSS
      const htmlRes = await fx.api('GET', '/loja/doceria-xss-safe');
      assert.equal(htmlRes.status, 200);
      assert.match(htmlRes.headers.get('content-type'), /text\/html/);
      assert.ok(htmlRes.text.includes('property="og:title"'));
      assert.ok(htmlRes.text.includes('property="og:description"'));
      assert.ok(htmlRes.text.includes('property="og:image"'));
      assert.ok(htmlRes.text.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'));
      assert.ok(htmlRes.text.includes('Doces &quot; onmouseover=&quot;alert(1)'));
      assert.ok(!htmlRes.text.includes('<script>alert("xss")</script>'));
      assert.ok(htmlRes.text.includes('\\u003cscript\\u003e'));

      // GET /catalog -> 200 + ETag
      const cat1 = await fx.api('GET', '/api/v1/public/store/doceria-xss-safe/catalog');
      assert.equal(cat1.status, 200);
      const etag1 = cat1.headers.get('etag');
      assert.ok(etag1);
      assert.equal(cat1.json.data.items[0].priceCents, 2500);

      // Repeat with If-None-Match -> 304 Not Modified
      const cat304 = await fx.api('GET', '/api/v1/public/store/doceria-xss-safe/catalog', null, {
        'If-None-Match': etag1,
      });
      assert.equal(cat304.status, 304);
      assert.equal(cat304.text, '');

      // Edit price in panel -> cache invalidated immediately -> new ETag + 200 with updated price
      const updRes = await fx.api(
        'PUT',
        `/api/v1/partners/${partner.id}/catalog/${item.id}`,
        { priceCents: 3200 },
        authHeaders
      );
      assert.equal(updRes.status, 200);

      const cat2 = await fx.api('GET', '/api/v1/public/store/doceria-xss-safe/catalog', null, {
        'If-None-Match': etag1,
      });
      assert.equal(cat2.status, 200);
      const etag2 = cat2.headers.get('etag');
      assert.ok(etag2 && etag2 !== etag1);
      assert.equal(cat2.json.data.items[0].priceCents, 3200);

      // Unpublish -> 404
      await fx.api(
        'PUT',
        `/api/v1/partners/${partner.id}/storefront/config`,
        { published: 0 },
        authHeaders
      );
      assert.equal((await fx.api('GET', '/loja/doceria-xss-safe')).status, 404);
      assert.equal((await fx.api('GET', '/api/v1/public/store/doceria-xss-safe/catalog')).status, 404);
    } finally {
      await fx.cleanup();
    }
  });

  test('3. Zero vazamento de dados privados em rotas públicas & PublicRateLimiter (429 + Retry-After)', async () => {
    const fx = await createWalBootstrap({ storefrontRateLimitPerMin: 5 });
    try {
      const { partner, authHeaders } = await fx.registerPartner(
        'segredo-owner@privado.test',
        'Loja Blindada'
      );

      // Set sensitive private fields on partner and storefront
      fx.app.server.deps.partnerRepository.update(partner.id, {
        ownerJid: '5511999990000@s.whatsapp.net',
      });
      await fx.api(
        'PUT',
        `/api/v1/partners/${partner.id}/storefront/config`,
        {
          published: 1,
          slug: 'loja-blindada',
          pixKey: 'chave-pix-ultra-secreta-999',
          pixKeyType: 'EVP',
          pixHolderName: 'Titular Secreto LTDA',
        },
        authHeaders
      );
      await fx.api(
        'POST',
        `/api/v1/partners/${partner.id}/catalog`,
        {
          type: 'PRODUCT',
          name: 'Caixa Trufas',
          priceCents: 4000,
          trackStock: true,
          stockQuantity: 17,
        },
        authHeaders
      );

      // Check public config, public catalog, and HTML page for zero sensitive leaks
      const pubCfg = await fx.api('GET', '/api/v1/public/store/loja-blindada/config');
      const pubCat = await fx.api('GET', '/api/v1/public/store/loja-blindada/catalog');
      const pubHtml = await fx.api('GET', '/loja/loja-blindada');
      assert.equal(pubCfg.status, 200);
      assert.equal(pubCat.status, 200);
      assert.equal(pubHtml.status, 200);

      const combinedPayload = `${pubCfg.text}\n${pubCat.text}\n${pubHtml.text}`;
      for (const forbiddenToken of [
        'chave-pix-ultra-secreta-999',
        '5511999990000@s.whatsapp.net',
        'segredo-owner@privado.test',
        'password_hash',
        'passwordHash',
        'owner_jid',
        'ownerJid',
        'pix_key',
        'pixKey',
        'pix_holder_name',
        'pixHolderName',
        'Titular Secreto LTDA',
        'stock_quantity',
        'stockQuantity',
        'track_stock',
        'trackStock',
      ]) {
        assert.ok(
          !combinedPayload.includes(forbiddenToken),
          `Public response leaked private token: ${forbiddenToken}`
        );
      }
      assert.equal(pubCfg.json.data.hasPixConfigured, true);

      // We already made 3 storefront requests; 2 more succeed (total 5 = limit), 6th gets 429
      const r4 = await fx.api('GET', '/api/v1/public/store/loja-blindada/config');
      const r5 = await fx.api('GET', '/api/v1/public/store/loja-blindada/config');
      assert.equal(r4.status, 200);
      assert.equal(r5.status, 200);

      const r6 = await fx.api('GET', '/api/v1/public/store/loja-blindada/config');
      assert.equal(r6.status, 429);
      assert.equal(r6.json.error.code, 'RATE_LIMIT_EXCEEDED');
      const retryAfter = Number(r6.headers.get('retry-after'));
      assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1);
    } finally {
      await fx.cleanup();
    }
  });

  test('4. MediaStorageService: isolamento por partnerId, magic bytes, traversal (403), CSP SVG & remoção antiga', async () => {
    const fx = await createWalBootstrap();
    try {
      const { partner, authHeaders } = await fx.registerPartner(
        'midia@autonmax.test',
        'Galeria Teste'
      );

      // Valid PNG upload -> products/<file>.png
      const upProd = await fx.api(
        'POST',
        `/api/v1/partners/${partner.id}/storefront/media/upload`,
        { kind: 'products', dataUrl: VALID_PNG_DATA_URL },
        authHeaders
      );
      assert.equal(upProd.status, 201);
      const prodPhotoUrl = upProd.json.data.url;
      assert.ok(prodPhotoUrl.startsWith(`/media/${DatabaseManager.sanitizeKey(partner.id)}/products/`));

      const prodDiskPath = path.join(
        fx.mediaDir,
        DatabaseManager.sanitizeKey(partner.id),
        'products',
        path.basename(prodPhotoUrl)
      );
      assert.equal(fs.existsSync(prodDiskPath), true);

      // Serve media with 200 + Cache-Control immutable
      const fetchMedia = await fetch(`${fx.baseUrl}${prodPhotoUrl}`);
      assert.equal(fetchMedia.status, 200);
      assert.match(fetchMedia.headers.get('cache-control'), /immutable/);
      assert.equal(fetchMedia.headers.get('x-content-type-options'), 'nosniff');
      const servedBuf = Buffer.from(await fetchMedia.arrayBuffer());
      assert.deepEqual(servedBuf, VALID_PNG_BUFFER);

      // Fake magic bytes -> 400
      const fakePng = `data:image/png;base64,${Buffer.from('not-a-real-png', 'utf8').toString('base64')}`;
      const badMagic = await fx.api(
        'POST',
        `/api/v1/partners/${partner.id}/storefront/media/upload`,
        { kind: 'products', dataUrl: fakePng },
        authHeaders
      );
      assert.equal(badMagic.status, 400);
      assert.equal(badMagic.json.error.code, 'INVALID_MEDIA_MAGIC_BYTES');

      // Anti-path-traversal -> 403
      const travRaw = await rawHttpGet(fx.baseUrl, '/media/../etc/passwd');
      assert.equal(travRaw.status, 403);
      const travEncoded = await fx.api(
        'GET',
        `/media/${partner.id}/products/..%2Fsecret.png`
      );
      assert.equal(travEncoded.status, 403);
      const directTrav = fx.app.mediaStorageService.resolveMediaFilePath('..', 'products', 'x.png');
      assert.equal(directTrav.statusCode, 403);

      // SVG in logo -> served with CSP sandbox
      const upSvgLogo = await fx.api(
        'POST',
        `/api/v1/partners/${partner.id}/storefront/media/upload`,
        { kind: 'logo', dataUrl: VALID_SVG_DATA_URL },
        authHeaders
      );
      assert.equal(upSvgLogo.status, 201);
      const svgUrl = upSvgLogo.json.data.url;
      const svgDiskPath = path.join(
        fx.mediaDir,
        DatabaseManager.sanitizeKey(partner.id),
        'logo',
        path.basename(svgUrl)
      );
      assert.equal(fs.existsSync(svgDiskPath), true);

      const getSvg = await fx.api('GET', svgUrl);
      assert.equal(getSvg.status, 200);
      assert.equal(getSvg.headers.get('content-type'), 'image/svg+xml');
      assert.equal(
        getSvg.headers.get('content-security-policy'),
        "sandbox; default-src 'none'; style-src 'unsafe-inline'"
      );

      // Replace logo with JPEG -> old SVG file removed from disk
      const upJpegLogo = await fx.api(
        'POST',
        `/api/v1/partners/${partner.id}/storefront/media/upload`,
        { kind: 'logo', dataUrl: VALID_JPEG_DATA_URL },
        authHeaders
      );
      assert.equal(upJpegLogo.status, 201);
      assert.equal(fs.existsSync(svgDiskPath), false);

      // Product photo replacement via PUT /catalog/:itemId removes old product file
      const createdProd = await fx.api(
        'POST',
        `/api/v1/partners/${partner.id}/catalog`,
        { type: 'PRODUCT', name: 'Trufa Foto', priceCents: 1000, photoUrl: prodPhotoUrl },
        authHeaders
      );
      assert.equal(createdProd.status, 201);
      const upProd2 = await fx.api(
        'POST',
        `/api/v1/partners/${partner.id}/storefront/media/upload`,
        { kind: 'products', dataUrl: VALID_JPEG_DATA_URL },
        authHeaders
      );
      assert.equal(upProd2.status, 201);
      const updProd = await fx.api(
        'PUT',
        `/api/v1/partners/${partner.id}/catalog/${createdProd.json.data.id}`,
        { photoUrl: upProd2.json.data.url },
        authHeaders
      );
      assert.equal(updProd.status, 200);
      assert.equal(fs.existsSync(prodDiskPath), false);
    } finally {
      await fx.cleanup();
    }
  });

  test('5. Anti-fraude de preço adulterado no wa.me + promo_price_cents autorizativo + version_hash em items_json', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autonmax-l9-t5-'));
    const dbPath = path.join(tmpDir, 'antifraud_wal.sqlite');
    const lifecycle = new LifecycleManager({ registerSignals: false });

    try {
      const dbManager = new DatabaseManager({ dbPath });
      dbManager.init();
      lifecycle.register('db', () => dbManager.close());

      const partnerRepo = new PartnerRepository(dbManager);
      const customerRepo = new CustomerRepository(dbManager);
      const convRepo = new ConversationRepository(dbManager);
      const orderRepo = new OrderRepository(dbManager);
      const catalogService = new CatalogService({ dbManager });

      const partner = partnerRepo.create({
        id: 'prt-l9-t5',
        email: 'promo@autonmax.test',
        displayName: 'Loja Promo',
      });

      const item = catalogService.createItem(partner.id, {
        type: 'PRODUCT',
        name: 'Caixa Bombons Finos',
        description: '12 unidades',
        priceCents: 5000,
        promoPriceCents: 3990,
      });
      assert.equal(item.short_code, 'P01');
      assert.equal(item.effective_price_cents, 3990);

      const customer = customerRepo.upsert({
        partnerId: partner.id,
        channel: 'whatsapp',
        externalId: '5511999991111@s.whatsapp.net',
        name: 'Maria',
      });
      const conv = convRepo.upsertConversation({
        partnerId: partner.id,
        customerId: customer.id,
        channel: 'whatsapp',
        externalChatId: '5511999991111@s.whatsapp.net',
      });

      let turnStep = 0;
      const mockRouter = {
        async generate() {
          turnStep += 1;
          if (turnStep === 1) {
            return {
              ok: true,
              status: 'SUCCESS',
              providerUsed: 'mock',
              model: 'mock-1',
              text: '',
              toolCalls: [
                {
                  id: 'tc-quote',
                  name: 'quote_order',
                  arguments: {
                    items: [{ short_code: 'P01', qty: 2 }],
                  },
                },
              ],
            };
          }
          if (turnStep === 2) {
            return {
              ok: true,
              status: 'SUCCESS',
              providerUsed: 'mock',
              model: 'mock-1',
              text: '',
              toolCalls: [
                {
                  id: 'tc-order',
                  name: 'create_order',
                  arguments: {
                    items: [{ short_code: 'P01', qty: 2, price_cents: 500 }],
                    client_name: 'Maria',
                    delivery_type: 'PICKUP',
                    payment_splits: [{ method: 'PIX', amount_cents: 'REMAINDER' }],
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
            model: 'mock-1',
            text: 'Seu pedido ficou em R$ 79,80!',
            toolCalls: [],
          };
        },
      };

      const agent = new AgentEngine({ dbManager, llmRouter: mockRouter });
      const tamperedWaMeMessage = [
        '🛍️ *Novo Pedido — Loja Promo*',
        '*Cliente:* Maria',
        '',
        '*Itens do Pedido:*',
        '• 2x Caixa Bombons Finos [#P01] — R$ 5,00/un (Subtotal: R$ 10,00)',
        '',
        '*Total dos Produtos: R$ 10,00*',
      ].join('\n');

      const turn = await agent.processTurn({
        partnerId: partner.id,
        conversationId: conv.id,
        customerId: customer.id,
        clientName: 'Maria',
        message: tamperedWaMeMessage,
      });

      assert.equal(turn.ok, true);
      assert.equal(turn.blocked, false);

      const quoteTool = turn.toolResults.find((t) => t.toolName === 'quote_order');
      assert.ok(quoteTool);
      assert.equal(quoteTool.result.total_cents, 7980);

      assert.equal(turn.committedTransactions.length, 1);
      const savedOrder = orderRepo.findById(turn.committedTransactions[0].record.id, {
        partnerId: partner.id,
      });
      assert.equal(savedOrder.total_cents, 7980);
      assert.equal(savedOrder.subtotal_cents, 7980);
      assert.equal(savedOrder.items[0].base_price_cents, 5000);
      assert.equal(savedOrder.items[0].promo_price_cents, 3990);
      assert.equal(savedOrder.items[0].price_cents, 3990);
      assert.equal(savedOrder.items[0].version_hash, item.version_hash);
      assert.equal(savedOrder.items[0].short_code, 'P01');
    } finally {
      await lifecycle.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('6. Recusa atômica MISSING_CHECKOUT_FIELDS listando todas as pendências + pergunta no mesmo turno + fallback', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autonmax-l9-t6-'));
    const dbPath = path.join(tmpDir, 'missing_fields_wal.sqlite');
    const lifecycle = new LifecycleManager({ registerSignals: false });

    try {
      const dbManager = new DatabaseManager({ dbPath });
      dbManager.init();
      lifecycle.register('db', () => dbManager.close());

      const partnerRepo = new PartnerRepository(dbManager);
      const customerRepo = new CustomerRepository(dbManager);
      const convRepo = new ConversationRepository(dbManager);
      const orderRepo = new OrderRepository(dbManager);
      const catalogService = new CatalogService({ dbManager });

      const partner = partnerRepo.create({
        id: 'prt-l9-t6',
        email: 'checkout@autonmax.test',
        displayName: 'Loja Checkout',
      });
      const item = catalogService.createItem(partner.id, {
        type: 'PRODUCT',
        name: 'Panetone Trufado',
        priceCents: 6000,
      });
      const customer = customerRepo.upsert({
        partnerId: partner.id,
        channel: 'whatsapp',
        externalId: '5511999992222@s.whatsapp.net',
        name: 'Ana',
      });
      const conv1 = convRepo.upsertConversation({
        partnerId: partner.id,
        customerId: customer.id,
        channel: 'whatsapp',
        externalChatId: '5511999992222@s.whatsapp.net',
      });

      // Part A: LLM attempts create_order without delivery_type & payment -> atomic rejection + asks in same turn
      let stepA = 0;
      const agentA = new AgentEngine({
        dbManager,
        llmRouter: {
          async generate() {
            stepA += 1;
            if (stepA === 1) {
              return {
                ok: true,
                status: 'SUCCESS',
                providerUsed: 'mock',
                model: 'mock-1',
                text: '',
                toolCalls: [
                  {
                    id: 'tc-missing-1',
                    name: 'create_order',
                    arguments: {
                      items: [{ item_id: item.id, qty: 1 }],
                      client_name: 'Ana',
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
              model: 'mock-1',
              text: 'O total é R$ 60,00. Você prefere entrega ou retirada na loja, e qual a forma de pagamento?',
              toolCalls: [],
            };
          },
        },
      });

      const resA = await agentA.processTurn({
        partnerId: partner.id,
        conversationId: conv1.id,
        customerId: customer.id,
        clientName: 'Ana',
        message: 'Quero 1 Panetone Trufado, pode fechar!',
      });
      assert.equal(resA.ok, true);
      assert.equal(resA.committedTransactions.length, 0);
      assert.equal(orderRepo.listByPartner(partner.id).length, 0);

      const rej = resA.toolResults[0].result;
      assert.equal(rej.ok, false);
      assert.equal(rej.code, 'MISSING_CHECKOUT_FIELDS');
      assert.deepEqual(rej.details.missing, ['delivery_type', 'payment_method']);
      assert.match(resA.text, /entrega ou retirada/i);
      assert.match(resA.text, /forma de pagamento/i);

      // Part B: Exhausting MAX_TOOL_ITERATIONS triggers deterministic fallback without silencing
      const conv2 = convRepo.upsertConversation({
        partnerId: partner.id,
        customerId: customer.id,
        channel: 'whatsapp',
        externalChatId: '5511999993333@s.whatsapp.net',
      });
      let stepB = 0;
      const agentB = new AgentEngine({
        dbManager,
        maxToolIterations: 2,
        llmRouter: {
          async generate({ tools }) {
            stepB += 1;
            if (tools && tools.length > 0) {
              return {
                ok: true,
                status: 'SUCCESS',
                providerUsed: 'mock',
                model: 'mock-1',
                text: '',
                toolCalls: [
                  {
                    id: `tc-loop-${stepB}`,
                    name: 'create_order',
                    arguments: {
                      items: [{ item_id: item.id, qty: 1 }],
                      client_name: 'Ana',
                      confirmed: true,
                      delivery_type: 'DELIVERY',
                    },
                  },
                ],
              };
            }
            return {
              ok: false,
              status: 'LOCAL_FALLBACK',
              providerUsed: 'fallback',
              model: 'none',
              text: '',
              toolCalls: [],
            };
          },
        },
      });

      const resB = await agentB.processTurn({
        partnerId: partner.id,
        conversationId: conv2.id,
        customerId: customer.id,
        clientName: 'Ana',
        message: 'Entrega por favor',
      });
      assert.equal(resB.ok, true);
      assert.equal(resB.committedTransactions.length, 0);
      assert.equal(orderRepo.listByPartner(partner.id).length, 0);
      assert.ok(resB.text.length > 20);
      assert.match(resB.text, /endere[çc]o/i);
      assert.match(resB.text, /forma de pagamento/i);
    } finally {
      await lifecycle.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('7. DELIVERY exige endereço + delivery_fee_cents = 0 + nota frete a combinar vs PICKUP sem endereço', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autonmax-l9-t7-'));
    const dbPath = path.join(tmpDir, 'delivery_pickup_wal.sqlite');
    const lifecycle = new LifecycleManager({ registerSignals: false });

    try {
      const dbManager = new DatabaseManager({ dbPath });
      dbManager.init();
      lifecycle.register('db', () => dbManager.close());

      const partnerRepo = new PartnerRepository(dbManager);
      const catalogService = new CatalogService({ dbManager });
      const orderService = new OrderService({ dbManager });

      const partner = partnerRepo.create({
        id: 'prt-l9-t7',
        email: 'delivery@autonmax.test',
        displayName: 'Loja Entrega',
      });
      const item = catalogService.createItem(partner.id, {
        type: 'PRODUCT',
        name: 'Bolo no Pote',
        priceCents: 1800,
      });

      // DELIVERY without address -> MISSING_CHECKOUT_FIELDS ('address')
      assert.throws(
        () =>
          orderService.createOrder({
            partnerId: partner.id,
            items: [{ itemId: item.id, qty: 1 }],
            clientName: 'João',
            deliveryType: 'DELIVERY',
            paymentSplits: [{ method: 'PIX', amount_cents: 'REMAINDER' }],
            strictCheckout: true,
            confirmed: true,
          }),
        (err) =>
          err.code === 'MISSING_CHECKOUT_FIELDS' &&
          Array.isArray(err.details?.missing) &&
          err.details.missing.includes('address')
      );

      // DELIVERY with full address -> delivery_fee_cents = 0 + deterministic receipt notice
      const deliveryRes = orderService.createOrder({
        partnerId: partner.id,
        items: [{ itemId: item.id, qty: 2 }],
        clientName: 'João',
        deliveryType: 'DELIVERY',
        address: 'Rua das Flores, 123 - Centro',
        paymentSplits: [{ method: 'PIX', amount_cents: 'REMAINDER' }],
        strictCheckout: true,
        confirmed: true,
      });
      assert.equal(deliveryRes.ok, true);
      assert.equal(deliveryRes.order.delivery_type, 'DELIVERY');
      assert.equal(deliveryRes.order.delivery_fee_cents, 0);
      assert.equal(deliveryRes.order.address, 'Rua das Flores, 123 - Centro');

      const deliveryReceipt = formatDeterministicReceipt({
        type: 'order',
        record: deliveryRes.order,
      });
      assert.ok(deliveryReceipt.includes('Endereço: Rua das Flores, 123 - Centro'));
      assert.ok(deliveryReceipt.includes('Taxa de entrega: A combinar com a loja'));

      // PICKUP without address -> commits cleanly
      const pickupRes = orderService.createOrder({
        partnerId: partner.id,
        items: [{ itemId: item.id, qty: 1 }],
        clientName: 'Paula',
        deliveryType: 'PICKUP',
        paymentSplits: [{ method: 'DEBIT_CARD', amount_cents: 'REMAINDER' }],
        strictCheckout: true,
        confirmed: true,
      });
      assert.equal(pickupRes.ok, true);
      assert.equal(pickupRes.order.delivery_type, 'PICKUP');
      assert.equal(pickupRes.order.address, null);
      assert.equal(pickupRes.order.delivery_fee_cents, 0);
    } finally {
      await lifecycle.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('8. Pagamento em dinheiro com troco exato em centavos + 400 INSUFFICIENT_CASH_FOR_TOTAL', async () => {
    const fx = await createWalBootstrap();
    try {
      const { partner, authHeaders } = await fx.registerPartner(
        'dinheiro@autonmax.test',
        'Loja Dinheiro'
      );
      const prod = await fx.api(
        'POST',
        `/api/v1/partners/${partner.id}/catalog`,
        { type: 'PRODUCT', name: 'Barra Gourmet', priceCents: 6350 },
        authHeaders
      );
      assert.equal(prod.status, 201);
      const itemId = prod.json.data.id;

      // Insufficient cash: R$ 50,00 (5000) for R$ 63,50 (6350) -> 400 INSUFFICIENT_CASH_FOR_TOTAL
      const failCash = await fx.api(
        'POST',
        `/api/v1/partners/${partner.id}/orders`,
        {
          items: [{ itemId, qty: 1 }],
          clientName: 'Lucas',
          deliveryType: 'PICKUP',
          paymentSplits: [{ method: 'CASH', amount_cents: 6350, cash_tendered_cents: 5000 }],
          strictCheckout: true,
          confirmed: true,
        },
        authHeaders
      );
      assert.equal(failCash.status, 400);
      assert.equal(failCash.json.error.code, 'INSUFFICIENT_CASH_FOR_TOTAL');

      // Exact change: R$ 100,00 (10000) for R$ 63,50 (6350) -> change_due_cents = 3650
      const okCash = await fx.api(
        'POST',
        `/api/v1/partners/${partner.id}/orders`,
        {
          items: [{ itemId, qty: 1 }],
          clientName: 'Lucas',
          deliveryType: 'PICKUP',
          paymentSplits: [{ method: 'CASH', amount_cents: 6350, cash_tendered_cents: 10000 }],
          strictCheckout: true,
          confirmed: true,
        },
        authHeaders
      );
      assert.equal(okCash.status, 201);
      const order = okCash.json.data.order;
      assert.equal(order.cash_tendered_cents, 10000);
      assert.equal(order.change_due_cents, 3650);

      // Elo 3 whitelist allows R$ 63,50, R$ 100,00 and R$ 36,50
      const guard = new AtomicOutputGuard();
      const validation = guard.validate({
        text: 'Total R$ 63,50. Pagamento em dinheiro para R$ 100,00 com troco de R$ 36,50.',
        catalogItems: [prod.json.data],
        toolResults: [{ toolName: 'create_order', result: { order } }],
        committedTransactions: [{ type: 'order', toolName: 'create_order', record: order }],
      });
      assert.equal(validation.blocked, false);
      assert.ok(validation.text.includes('Troco: Para R$ 100,00 -> levar R$ 36,50'));
    } finally {
      await fx.cleanup();
    }
  });

  test('9. Crédito parcelado com trava max_credit_installments (400) + soma exata de parcelas + Chave Pix no recibo', async () => {
    const fx = await createWalBootstrap();
    try {
      const { partner, authHeaders } = await fx.registerPartner(
        'credito@autonmax.test',
        'Loja Parcelada'
      );

      await fx.api(
        'PUT',
        `/api/v1/partners/${partner.id}/storefront/config`,
        {
          maxCreditInstallments: 3,
          pixKey: '12345678000199',
          pixKeyType: 'CNPJ',
        },
        authHeaders
      );

      const prod = await fx.api(
        'POST',
        `/api/v1/partners/${partner.id}/catalog`,
        { type: 'PRODUCT', name: 'Cesta Premium', priceCents: 10000 },
        authHeaders
      );
      assert.equal(prod.status, 201);
      const itemId = prod.json.data.id;

      // 4x exceeds limit 3 -> 400 INSTALLMENTS_EXCEED_LIMIT
      const exceed = await fx.api(
        'POST',
        `/api/v1/partners/${partner.id}/orders`,
        {
          items: [{ itemId, qty: 1 }],
          clientName: 'Fernanda',
          deliveryType: 'PICKUP',
          paymentSplits: [{ method: 'CREDIT_CARD', amount_cents: 10000, installments: 4 }],
          strictCheckout: true,
          confirmed: true,
        },
        authHeaders
      );
      assert.equal(exceed.status, 400);
      assert.equal(exceed.json.error.code, 'INSTALLMENTS_EXCEED_LIMIT');

      // 3x of R$ 100,00 -> 3334 + 3333 + 3333 = 10000 exact cents + passes Elo 3
      const creditOk = await fx.api(
        'POST',
        `/api/v1/partners/${partner.id}/orders`,
        {
          items: [{ itemId, qty: 1 }],
          clientName: 'Fernanda',
          deliveryType: 'PICKUP',
          paymentSplits: [{ method: 'CREDIT_CARD', amount_cents: 10000, installments: 3 }],
          strictCheckout: true,
          confirmed: true,
        },
        authHeaders
      );
      assert.equal(creditOk.status, 201);
      const creditOrder = creditOk.json.data.order;
      const split = creditOrder.payment_splits[0];
      assert.equal(split.installments, 3);
      assert.equal(split.first_installment_cents, 3334);
      assert.equal(split.installment_value_cents, 3333);
      assert.equal(split.first_installment_cents + split.installment_value_cents * 2, 10000);

      const guard = new AtomicOutputGuard();
      const guardCredit = guard.validate({
        text: 'Pedido de R$ 100,00 em 3x: 1ª parcela de R$ 33,34 e 2x de R$ 33,33.',
        catalogItems: [prod.json.data],
        toolResults: [{ toolName: 'create_order', result: { order: creditOrder } }],
        committedTransactions: [{ type: 'order', toolName: 'create_order', record: creditOrder }],
      });
      assert.equal(guardCredit.blocked, false);

      // PIX order -> deterministic receipt injects official Pix key from SQLite
      const pixOk = await fx.api(
        'POST',
        `/api/v1/partners/${partner.id}/orders`,
        {
          items: [{ itemId, qty: 1 }],
          clientName: 'Rafael',
          deliveryType: 'PICKUP',
          paymentSplits: [{ method: 'PIX', amount_cents: 10000 }],
          strictCheckout: true,
          confirmed: true,
        },
        authHeaders
      );
      assert.equal(pixOk.status, 201);
      const pixReceipt = formatDeterministicReceipt({
        type: 'order',
        record: pixOk.json.data.order,
      });
      assert.ok(pixReceipt.includes('Chave Pix da loja: 12345678000199 (CNPJ)'));
      assert.equal(pixReceipt.includes('Favorecido / Titular Pix:'), false);
      assert.equal(pixOk.json.data.order.checkout_metadata.pixHolderName, null);

      // Update config with optional pixHolderName (trimmed) -> snapshot + receipt + PDF
      const holderUpdate = await fx.api(
        'PUT',
        `/api/v1/partners/${partner.id}/storefront/config`,
        { pixHolderName: '  Loja Parcelada Comércio Ltda  ' },
        authHeaders
      );
      assert.equal(holderUpdate.status, 200);
      assert.equal(holderUpdate.json.data.pix_holder_name, 'Loja Parcelada Comércio Ltda');

      const pixWithHolder = await fx.api(
        'POST',
        `/api/v1/partners/${partner.id}/orders`,
        {
          items: [{ itemId, qty: 1 }],
          clientName: 'Marina',
          deliveryType: 'PICKUP',
          paymentSplits: [{ method: 'PIX', amount_cents: 10000 }],
          strictCheckout: true,
          confirmed: true,
        },
        authHeaders
      );
      assert.equal(pixWithHolder.status, 201);
      const pixHolderOrder = pixWithHolder.json.data.order;
      assert.equal(
        pixHolderOrder.checkout_metadata.pixHolderName,
        'Loja Parcelada Comércio Ltda'
      );
      const pixHolderReceipt = formatDeterministicReceipt({
        type: 'order',
        record: pixHolderOrder,
      });
      assert.ok(
        pixHolderReceipt.includes(
          'Chave Pix da loja: 12345678000199 (CNPJ)\nFavorecido / Titular Pix: Loja Parcelada Comércio Ltda'
        )
      );

      const { PdfService } = require('../core/domain/PdfService');
      const pdfService = new PdfService();
      const pdfOut = pdfService.buildReceiptPdf({
        kind: 'order',
        partnerName: 'Loja Parcelada',
        record: pixHolderOrder,
      });
      assert.ok(
        pdfOut.content.includes(
          'Chave Pix da loja: 12345678000199 (CNPJ)\nFavorecido / Titular Pix: Loja Parcelada Comércio Ltda'
        )
      );
      assert.ok(
        pdfOut.buffer.toString('latin1').includes('Favorecido / Titular Pix: Loja Parcelada Comercio Ltda')
      );

      // Clearing pixHolderName with whitespace persists null without breaking pix_key
      const holderClear = await fx.api(
        'PUT',
        `/api/v1/partners/${partner.id}/storefront/config`,
        { pixHolderName: '   ' },
        authHeaders
      );
      assert.equal(holderClear.status, 200);
      assert.equal(holderClear.json.data.pix_holder_name, null);
      assert.equal(holderClear.json.data.pix_key, '12345678000199');
    } finally {
      await fx.cleanup();
    }
  });

  test('10. Pagamento híbrido (CREDIT_CARD parcelado + CASH com troco) com whitelist do Elo 3 validada', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autonmax-l9-t10-'));
    const dbPath = path.join(tmpDir, 'hybrid_pay_wal.sqlite');
    const lifecycle = new LifecycleManager({ registerSignals: false });

    try {
      const dbManager = new DatabaseManager({ dbPath });
      dbManager.init();
      lifecycle.register('db', () => dbManager.close());

      const partnerRepo = new PartnerRepository(dbManager);
      const storefrontRepo = new StorefrontRepository(dbManager);
      const catalogService = new CatalogService({ dbManager });
      const orderService = new OrderService({ dbManager });

      const partner = partnerRepo.create({
        id: 'prt-l9-t10',
        email: 'hibrido@autonmax.test',
        displayName: 'Loja Hibrida',
      });
      storefrontRepo.upsertConfig(partner.id, { maxCreditInstallments: 3 });

      const item = catalogService.createItem(partner.id, {
        type: 'PRODUCT',
        name: 'Kit Degustacao',
        priceCents: 12000,
      });

      // R$ 70,00 Crédito 2x (3500 x 2) + R$ 50,00 Dinheiro com nota de R$ 100,00 (troco R$ 50,00)
      const orderRes = orderService.createOrder({
        partnerId: partner.id,
        items: [{ itemId: item.id, qty: 1 }],
        clientName: 'Camila',
        deliveryType: 'PICKUP',
        paymentSplits: [
          { method: 'CREDIT_CARD', amount_cents: 7000, installments: 2 },
          { method: 'CASH', amount_cents: 5000, cash_tendered_cents: 10000 },
        ],
        strictCheckout: true,
        confirmed: true,
      });

      assert.equal(orderRes.ok, true);
      const ord = orderRes.order;
      assert.equal(ord.total_cents, 12000);
      assert.equal(ord.payment_method, 'HYBRID');
      assert.equal(ord.cash_tendered_cents, 10000);
      assert.equal(ord.change_due_cents, 5000);
      assert.equal(ord.payment_splits.length, 2);
      assert.equal(ord.payment_splits[0].installment_value_cents, 3500);
      assert.equal(ord.payment_splits[1].change_due_cents, 5000);

      for (const expectedCent of [12000, 7000, 3500, 5000, 10000]) {
        assert.ok(orderRes.allowedWhitelistCents.includes(expectedCent));
      }

      const guard = new AtomicOutputGuard();
      const validOut = guard.validate({
        text: 'Total R$ 120,00: R$ 70,00 no cartão em 2x de R$ 35,00 e R$ 50,00 em dinheiro (para R$ 100,00, troco R$ 50,00).',
        catalogItems: [item],
        toolResults: [{ toolName: 'create_order', result: orderRes }],
        committedTransactions: [{ type: 'order', toolName: 'create_order', record: ord }],
      });
      assert.equal(validOut.blocked, false);

      // Hallucinated value outside splits must still be blocked
      const hallucinatedOut = guard.validate({
        text: 'Total R$ 120,00 com taxa extra de R$ 42,00.',
        catalogItems: [item],
        toolResults: [{ toolName: 'create_order', result: orderRes }],
        committedTransactions: [{ type: 'order', toolName: 'create_order', record: ord }],
      });
      assert.equal(hallucinatedOut.blocked, true);
      assert.equal(hallucinatedOut.reason, 'PRICE_HALLUCINATION');
    } finally {
      await lifecycle.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('11. Injeção do link da vitrine no AgentEngine + detecção determinística de origem via messages', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autonmax-l9-t11-'));
    const dbPath = path.join(tmpDir, 'origin_detection_wal.sqlite');
    const lifecycle = new LifecycleManager({ registerSignals: false });

    try {
      const dbManager = new DatabaseManager({ dbPath });
      dbManager.init();
      lifecycle.register('db', () => dbManager.close());

      const promptPin = new PromptPin();
      const pinCheck = promptPin.verifyAtBoot({ strict: true });
      assert.equal(pinCheck.sha256, PROMPT_PIN_SHA256);

      const partnerRepo = new PartnerRepository(dbManager);
      const customerRepo = new CustomerRepository(dbManager);
      const convRepo = new ConversationRepository(dbManager);
      const storefrontRepo = new StorefrontRepository(dbManager);
      const catalogService = new CatalogService({ dbManager });

      const partner = partnerRepo.create({
        id: 'prt-l9-t11',
        email: 'origem@autonmax.test',
        displayName: 'Doce Loja',
      });
      storefrontRepo.upsertConfig(partner.id, {
        slug: 'doce-loja',
        published: 1,
      });
      const item = catalogService.createItem(partner.id, {
        type: 'PRODUCT',
        name: 'Brigadeiro Belga',
        priceCents: 800,
      });

      const makeRouter = (clientName) => {
        let step = 0;
        return {
          async generate() {
            step += 1;
            if (step === 1) {
              return {
                ok: true,
                status: 'SUCCESS',
                providerUsed: 'mock',
                model: 'mock-1',
                text: '',
                toolCalls: [
                  {
                    id: `tc-${step}`,
                    name: 'create_order',
                    arguments: {
                      items: [{ short_code: 'P01', qty: 2 }],
                      client_name: clientName,
                      delivery_type: 'PICKUP',
                      payment_splits: [{ method: 'PIX', amount_cents: 1600 }],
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
              model: 'mock-1',
              text: 'Pedido anotado no valor de R$ 16,00!',
              toolCalls: [],
            };
          },
        };
      };

      // Case A: Brand new conversation with storefront payload -> STOREFRONT_DIRECT
      const custA = customerRepo.upsert({
        partnerId: partner.id,
        channel: 'whatsapp',
        externalId: '5511911110001@s.whatsapp.net',
        name: 'Cliente A',
      });
      const convA = convRepo.upsertConversation({
        partnerId: partner.id,
        customerId: custA.id,
        channel: 'whatsapp',
        externalChatId: '5511911110001@s.whatsapp.net',
      });

      const agentA = new AgentEngine({
        dbManager,
        promptPin,
        publicBaseUrl: 'https://loja.autonmax.dev',
        llmRouter: makeRouter('Cliente A'),
      });
      const ctxA = agentA.buildContext({
        partnerId: partner.id,
        customerId: custA.id,
        conversationId: convA.id,
        currentUserMessage: 'Oi, quero ver o catálogo',
      });
      assert.ok(ctxA.systemPrompt.includes('https://loja.autonmax.dev/loja/doce-loja'));
      assert.equal(ctxA.detectedOrigin, 'WHATSAPP_DIRECT');

      const turnA = await agentA.processTurn({
        partnerId: partner.id,
        conversationId: convA.id,
        customerId: custA.id,
        clientName: 'Cliente A',
        message: '🛍️ *Novo Pedido — Doce Loja*\n• 2x Brigadeiro Belga [#P01]',
      });
      assert.equal(turnA.detectedOrigin, 'STOREFRONT_DIRECT');
      assert.equal(turnA.committedTransactions[0].record.origin, 'STOREFRONT_DIRECT');

      // Case B: Existing 1:1 WhatsApp conversation returning with storefront cart -> WHATSAPP_ASSISTED_STOREFRONT
      const custB = customerRepo.upsert({
        partnerId: partner.id,
        channel: 'whatsapp',
        externalId: '5511911110002@s.whatsapp.net',
        name: 'Cliente B',
      });
      const convB = convRepo.upsertConversation({
        partnerId: partner.id,
        customerId: custB.id,
        channel: 'whatsapp',
        externalChatId: '5511911110002@s.whatsapp.net',
      });
      convRepo.addMessage({
        conversationId: convB.id,
        partnerId: partner.id,
        direction: 'INBOUND',
        role: 'user',
        content: 'Vocês têm fotos dos brigadeiros?',
      });
      convRepo.addMessage({
        conversationId: convB.id,
        partnerId: partner.id,
        direction: 'OUTBOUND',
        role: 'assistant',
        content: 'Veja aqui: https://loja.autonmax.dev/loja/doce-loja',
      });

      const agentB = new AgentEngine({
        dbManager,
        promptPin,
        publicBaseUrl: 'https://loja.autonmax.dev',
        llmRouter: makeRouter('Cliente B'),
      });
      const turnB = await agentB.processTurn({
        partnerId: partner.id,
        conversationId: convB.id,
        customerId: custB.id,
        clientName: 'Cliente B',
        message: '🛍️ *Novo Pedido — Doce Loja*\n• 2x Brigadeiro Belga [#P01]',
      });
      assert.equal(turnB.detectedOrigin, 'WHATSAPP_ASSISTED_STOREFRONT');
      assert.equal(
        turnB.committedTransactions[0].record.origin,
        'WHATSAPP_ASSISTED_STOREFRONT'
      );

      // Case C: Direct WhatsApp message without storefront payload -> WHATSAPP_DIRECT
      const custC = customerRepo.upsert({
        partnerId: partner.id,
        channel: 'whatsapp',
        externalId: '5511911110003@s.whatsapp.net',
        name: 'Cliente C',
      });
      const convC = convRepo.upsertConversation({
        partnerId: partner.id,
        customerId: custC.id,
        channel: 'whatsapp',
        externalChatId: '5511911110003@s.whatsapp.net',
      });
      const agentC = new AgentEngine({
        dbManager,
        promptPin,
        llmRouter: makeRouter('Cliente C'),
      });
      const turnC = await agentC.processTurn({
        partnerId: partner.id,
        conversationId: convC.id,
        customerId: custC.id,
        clientName: 'Cliente C',
        message: 'Quero 2 brigadeiros para retirar hoje',
      });
      assert.equal(turnC.detectedOrigin, 'WHATSAPP_DIRECT');
      assert.equal(turnC.committedTransactions[0].record.origin, 'WHATSAPP_DIRECT');
      assert.equal(item.short_code, 'P01');
    } finally {
      await lifecycle.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('12. SERVICE na vitrine pública (hasServices, durationMinutes) + Elo 1 em create_order + BookingService promo_price_cents', async () => {
    const fx = await createWalBootstrap();
    try {
      const { partner, authHeaders } = await fx.registerPartner(
        'hibrida-vitrine@autonmax.test',
        'Espaco Hibrido'
      );
      await fx.api(
        'PUT',
        `/api/v1/partners/${partner.id}/storefront/config`,
        { published: 1, slug: 'espaco-hibrido' },
        authHeaders
      );

      const prodRes = await fx.api(
        'POST',
        `/api/v1/partners/${partner.id}/catalog`,
        { type: 'PRODUCT', name: 'Oleo Capilar', priceCents: 5500 },
        authHeaders
      );
      const svcRes = await fx.api(
        'POST',
        `/api/v1/partners/${partner.id}/catalog`,
        {
          type: 'SERVICE',
          name: 'Corte Visagismo',
          priceCents: 10000,
          promoPriceCents: 8000,
          durationMinutes: 45,
        },
        authHeaders
      );
      assert.equal(prodRes.status, 201);
      assert.equal(svcRes.status, 201);

      // Public catalog lists both with hasServices=true and durationMinutes
      const pubCat = await fx.api('GET', '/api/v1/public/store/espaco-hibrido/catalog');
      assert.equal(pubCat.status, 200);
      assert.equal(pubCat.json.data.hasProducts, true);
      assert.equal(pubCat.json.data.hasServices, true);
      const svcPublic = pubCat.json.data.items.find((i) => i.itemType === 'SERVICE');
      assert.ok(svcPublic);
      assert.equal(svcPublic.durationMinutes, 45);
      assert.equal(svcPublic.promoPriceCents, 8000);
      assert.equal(svcPublic.effectivePriceCents, 8000);

      // Elo 1: trying to order SERVICE via OrderService fails with INVALID_ITEM_TYPE
      const orderService = new OrderService({ dbManager: fx.app.server.deps.dbManager });
      assert.throws(
        () =>
          orderService.createOrder({
            partnerId: partner.id,
            items: [{ itemId: svcRes.json.data.id, qty: 1 }],
            clientName: 'Marcos',
            confirmed: true,
          }),
        (err) => err.code === 'INVALID_ITEM_TYPE'
      );

      // BookingService applies authoritative promo_price_cents (8000)
      const bookingService = fx.app.server.deps.bookingService;
      const futureDate = addDays(nowSP().dateStr, 2);
      const booked = bookingService.bookService({
        partnerId: partner.id,
        itemId: svcRes.json.data.id,
        dateStr: futureDate,
        timeSlot: '10:00',
        clientName: 'Marcos',
        confirmed: true,
      });
      assert.equal(booked.ok, true);
      assert.equal(booked.appointment.price_cents_snapshot, 8000);
      assert.equal(booked.appointment.duration_minutes_snapshot, 45);
    } finally {
      await fx.cleanup();
    }
  });

  test('13. StoreHoursService (weekly + manual_closed_override) isOpen=false sem travar 24h + after_hours_flag=1 + aviso no recibo', async () => {
    const fx = await createWalBootstrap();
    try {
      const { partner, authHeaders } = await fx.registerPartner(
        'horario@autonmax.test',
        'Loja 24h'
      );

      // Configure weekly schedule (all days 09:00-18:00 except Sunday closed) + manual_closed_override = 1
      await fx.api(
        'PUT',
        `/api/v1/partners/${partner.id}/config`,
        {
          workingHours: {
            weekly: [
              { dayOfWeek: 0, closed: true },
              { dayOfWeek: 1, open: '09:00', close: '18:00' },
              { dayOfWeek: 2, open: '09:00', close: '18:00' },
              { dayOfWeek: 3, open: '09:00', close: '18:00' },
              { dayOfWeek: 4, open: '09:00', close: '18:00' },
              { dayOfWeek: 5, open: '09:00', close: '18:00' },
              { dayOfWeek: 6, open: '09:00', close: '14:00' },
            ],
          },
        },
        authHeaders
      );
      await fx.api(
        'PUT',
        `/api/v1/partners/${partner.id}/storefront/config`,
        {
          published: 1,
          slug: 'loja-24h',
          manualClosedOverride: true,
          manualClosedReason: 'Feriado Nacional',
        },
        authHeaders
      );

      // Check StoreHoursService for both closed weekly day (Sunday) and manual override
      const hoursSvc = new StoreHoursService();
      const partnerRow = fx.app.server.deps.partnerRepository.findById(partner.id);
      const sundayCheck = hoursSvc.evaluateNow(
        partnerRow,
        { manual_closed_override: 0 },
        new Date('2026-11-29T15:00:00Z') // Sunday 12:00 SP
      );
      assert.equal(sundayCheck.isOpen, false);
      assert.equal(sundayCheck.reason, 'CLOSED_DAY');
      assert.ok(sundayCheck.nextOpenLabel);

      // Public /config reports isOpen = false with nextOpenLabel
      const pubCfg = await fx.api('GET', '/api/v1/public/store/loja-24h/config');
      assert.equal(pubCfg.status, 200);
      assert.equal(pubCfg.json.data.storeHours.isOpen, false);
      assert.equal(pubCfg.json.data.storeHours.reason, 'MANUAL_OVERRIDE');
      assert.ok(pubCfg.json.data.storeHours.nextOpenLabel);

      // Order still commits 24/7 with after_hours_flag = 1 and warning in receipt
      const prod = await fx.api(
        'POST',
        `/api/v1/partners/${partner.id}/catalog`,
        { type: 'PRODUCT', name: 'Trufa Noturna', priceCents: 1200 },
        authHeaders
      );
      const ordRes = await fx.api(
        'POST',
        `/api/v1/partners/${partner.id}/orders`,
        {
          items: [{ itemId: prod.json.data.id, qty: 2 }],
          clientName: 'Coruja',
          deliveryType: 'PICKUP',
          paymentSplits: [{ method: 'PIX', amount_cents: 2400 }],
          strictCheckout: true,
          confirmed: true,
        },
        authHeaders
      );
      assert.equal(ordRes.status, 201);
      const order = ordRes.json.data.order;
      assert.equal(order.status, 'CONFIRMED');
      assert.equal(order.after_hours_flag, true);
      assert.ok(order.next_open_label);

      const rawFlag = fx.app.dbManager
        .getDb()
        .prepare('SELECT after_hours_flag FROM orders WHERE id = ?')
        .get(order.id);
      assert.equal(rawFlag.after_hours_flag, 1);

      const receipt = formatDeterministicReceipt({ type: 'order', record: order });
      assert.ok(receipt.includes('Aviso de Horário: Nossa loja física está fechada no momento.'));
    } finally {
      await fx.cleanup();
    }
  });

  test('14. Concorrência TOCTOU: 20 pedidos simultâneos em estoque 2 (2x201 + 18x409) + bloqueio manual_sold_out=1 (409)', async () => {
    const fx = await createWalBootstrap();
    try {
      const { partner, authHeaders } = await fx.registerPartner(
        'toctou-sf@autonmax.test',
        'Loja Estoque'
      );
      await fx.api(
        'PUT',
        `/api/v1/partners/${partner.id}/storefront/config`,
        { published: 1, slug: 'loja-estoque' },
        authHeaders
      );

      const limited = await fx.api(
        'POST',
        `/api/v1/partners/${partner.id}/catalog`,
        {
          type: 'PRODUCT',
          name: 'Ovo Edicao Limitada',
          priceCents: 9000,
          trackStock: true,
          stockQuantity: 2,
        },
        authHeaders
      );
      const unlimited = await fx.api(
        'POST',
        `/api/v1/partners/${partner.id}/catalog`,
        {
          type: 'PRODUCT',
          name: 'Bombom Ilimitado',
          priceCents: 1500,
          trackStock: false,
        },
        authHeaders
      );
      assert.equal(limited.status, 201);
      assert.equal(unlimited.status, 201);

      // 20 simultaneous requests competing for stock=2
      const bursts = Array.from({ length: 20 }, (_, idx) =>
        fx.api(
          'POST',
          `/api/v1/partners/${partner.id}/orders`,
          {
            items: [{ itemId: limited.json.data.id, qty: 1 }],
            clientName: `Comprador ${idx + 1}`,
            deliveryType: 'PICKUP',
            paymentSplits: [{ method: 'PIX', amount_cents: 9000 }],
            strictCheckout: true,
            confirmed: true,
          },
          authHeaders
        )
      );
      const outcomes = await Promise.all(bursts);
      const created = outcomes.filter((o) => o.status === 201);
      const rejected = outcomes.filter(
        (o) => o.status === 409 && o.json?.error?.code === 'INSUFFICIENT_STOCK'
      );
      assert.equal(created.length, 2);
      assert.equal(rejected.length, 18);

      // Warm catalog cache first, then toggle manual_sold_out = true -> immediate cache invalidation + 409 ITEM_SOLD_OUT
      const beforeToggle = await fx.api('GET', '/api/v1/public/store/loja-estoque/catalog');
      const etagBefore = beforeToggle.headers.get('etag');
      const unlimBefore = beforeToggle.json.data.items.find((i) => i.id === unlimited.json.data.id);
      assert.equal(unlimBefore.isSoldOut, false);

      const patchSoldOut = await fx.api(
        'PATCH',
        `/api/v1/partners/${partner.id}/catalog/${unlimited.json.data.id}/sold-out`,
        { soldOut: true },
        authHeaders
      );
      assert.equal(patchSoldOut.status, 200);
      assert.equal(patchSoldOut.json.data.manualSoldOut, true);
      assert.equal(patchSoldOut.json.data.isSoldOut, true);

      const afterToggle = await fx.api('GET', '/api/v1/public/store/loja-estoque/catalog', null, {
        'If-None-Match': etagBefore,
      });
      assert.equal(afterToggle.status, 200);
      assert.notEqual(afterToggle.headers.get('etag'), etagBefore);
      const unlimAfter = afterToggle.json.data.items.find((i) => i.id === unlimited.json.data.id);
      assert.equal(unlimAfter.isSoldOut, true);

      const soldOutOrder = await fx.api(
        'POST',
        `/api/v1/partners/${partner.id}/orders`,
        {
          items: [{ itemId: unlimited.json.data.id, qty: 1 }],
          clientName: 'Atrasado',
          deliveryType: 'PICKUP',
          paymentSplits: [{ method: 'PIX', amount_cents: 1500 }],
          strictCheckout: true,
          confirmed: true,
        },
        authHeaders
      );
      assert.equal(soldOutOrder.status, 409);
      assert.equal(soldOutOrder.json.error.code, 'ITEM_SOLD_OUT');
    } finally {
      await fx.cleanup();
    }
  });

  test('15. PdfService ASCII puro sem "?" + GET .../storefront/dashboard agregado + matriz hostil multi-tenant (403/404)', async () => {
    const fx = await createWalBootstrap();
    try {
      const tenantA = await fx.registerPartner('tenant-a@autonmax.test', 'Tenant Alfa');
      const tenantB = await fx.registerPartner('tenant-b@autonmax.test', 'Tenant Beta');

      await fx.api(
        'PUT',
        `/api/v1/partners/${tenantB.partner.id}/storefront/config`,
        { maxCreditInstallments: 4, manualClosedOverride: true },
        tenantB.authHeaders
      );
      const catB = await fx.api(
        'POST',
        `/api/v1/partners/${tenantB.partner.id}/storefront/categories`,
        { name: 'Especiais' },
        tenantB.authHeaders
      );
      assert.equal(catB.status, 201);

      const prodB = await fx.api(
        'POST',
        `/api/v1/partners/${tenantB.partner.id}/catalog`,
        { type: 'PRODUCT', name: 'Trufa Belga 🍫', priceCents: 5000 },
        tenantB.authHeaders
      );
      assert.equal(prodB.status, 201);
      const prodId = prodB.json.data.id;

      // Create orders with distinct origins, hybrid payment, change, notes (with emoji), and 1 CANCELLED
      const o1 = await fx.api(
        'POST',
        `/api/v1/partners/${tenantB.partner.id}/orders`,
        {
          items: [{ itemId: prodId, qty: 2 }],
          clientName: 'Bianca',
          customerPhone: '5511988881111',
          origin: 'STOREFRONT_DIRECT',
          deliveryType: 'DELIVERY',
          address: 'Av Paulista, 1000 - Bela Vista',
          paymentSplits: [
            { method: 'CREDIT_CARD', amount_cents: 6000, installments: 2 },
            { method: 'CASH', amount_cents: 4000, cash_tendered_cents: 5000 },
          ],
          notes: 'Embalar para presente 🛍️',
          strictCheckout: true,
          confirmed: true,
        },
        tenantB.authHeaders
      );
      assert.equal(o1.status, 201);

      const o2 = await fx.api(
        'POST',
        `/api/v1/partners/${tenantB.partner.id}/orders`,
        {
          items: [{ itemId: prodId, qty: 1 }],
          clientName: 'Diego',
          origin: 'WHATSAPP_ASSISTED_STOREFRONT',
          deliveryType: 'PICKUP',
          paymentSplits: [{ method: 'PIX', amount_cents: 5000 }],
          strictCheckout: true,
          confirmed: true,
        },
        tenantB.authHeaders
      );
      assert.equal(o2.status, 201);

      const o3 = await fx.api(
        'POST',
        `/api/v1/partners/${tenantB.partner.id}/orders`,
        {
          items: [{ itemId: prodId, qty: 1 }],
          clientName: 'Cancelado',
          origin: 'STOREFRONT_DIRECT',
          deliveryType: 'PICKUP',
          paymentSplits: [{ method: 'PIX', amount_cents: 5000 }],
          strictCheckout: true,
          confirmed: true,
        },
        tenantB.authHeaders
      );
      assert.equal(o3.status, 201);
      await fx.api(
        'POST',
        `/api/v1/partners/${tenantB.partner.id}/orders/${o3.json.data.orderId}/cancel`,
        {},
        tenantB.authHeaders
      );

      // 1. PDF ASCII check
      const orderDate = String(o1.json.data.order.created_at).slice(0, 10);
      const pdfRes = await fetch(
        `${fx.baseUrl}/api/v1/partners/${tenantB.partner.id}/orders/pdf?date=${orderDate}`,
        { headers: tenantB.authHeaders }
      );
      assert.equal(pdfRes.status, 200);
      assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
      const pdfBytes = Buffer.from(await pdfRes.arrayBuffer());
      const pdfText = pdfBytes.toString('latin1');
      assert.ok(pdfText.startsWith('%PDF-1.4'));
      assert.ok(!pdfText.includes('?'), 'PDF must not contain "?" emoji replacement artifacts');
      for (const b of pdfBytes) {
        assert.ok(
          b === 0x0a || b === 0x0d || (b >= 0x20 && b <= 0x7e),
          `Non-ASCII byte 0x${b.toString(16)} found in PDF`
        );
      }
      assert.ok(pdfText.includes('Vitrine Online'));
      assert.ok(pdfText.includes('Modalidade: Entrega'));
      assert.ok(pdfText.includes('Av Paulista, 1000 - Bela Vista'));
      assert.ok(pdfText.includes('Hibrido:'));
      assert.ok(pdfText.includes('Troco: Para R$ 50,00 -> levar R$ 10,00'));
      assert.ok(pdfText.includes('Obs: Embalar para presente'));
      assert.ok(pdfText.includes('Fora do horario:'));

      // 2. Dashboard aggregated metrics (excludes CANCELLED)
      const dashRes = await fx.api(
        'GET',
        `/api/v1/partners/${tenantB.partner.id}/storefront/dashboard`,
        null,
        tenantB.authHeaders
      );
      assert.equal(dashRes.status, 200);
      const metrics = dashRes.json.data.metrics;
      assert.equal(metrics.totalOrders, 2);
      assert.equal(metrics.totalRevenueCents, 15000);
      assert.equal(metrics.afterHoursCount, 2);
      assert.equal(metrics.byOrigin.STOREFRONT_DIRECT.count, 1);
      assert.equal(metrics.byOrigin.STOREFRONT_DIRECT.revenueCents, 10000);
      assert.equal(metrics.byOrigin.WHATSAPP_ASSISTED_STOREFRONT.count, 1);
      assert.equal(metrics.byOrigin.WHATSAPP_ASSISTED_STOREFRONT.revenueCents, 5000);
      assert.equal(metrics.byPaymentMethod.CREDIT_CARD.amountCents, 6000);
      assert.equal(metrics.byPaymentMethod.CASH.amountCents, 4000);
      assert.equal(metrics.byPaymentMethod.PIX.amountCents, 5000);

      // 3. Hostile multi-tenant matrix: Tenant A cannot read/mutate Tenant B storefront, media, categories or catalog
      const hostileCalls = [
        ['GET', `/api/v1/partners/${tenantB.partner.id}/storefront/config`],
        ['PUT', `/api/v1/partners/${tenantB.partner.id}/storefront/config`, { title: 'Hacked' }],
        ['GET', `/api/v1/partners/${tenantB.partner.id}/storefront/dashboard`],
        ['GET', `/api/v1/partners/${tenantB.partner.id}/storefront/categories`],
        ['POST', `/api/v1/partners/${tenantB.partner.id}/storefront/categories`, { name: 'Hack' }],
        ['PUT', `/api/v1/partners/${tenantB.partner.id}/storefront/categories/${catB.json.data.id}`, { name: 'Hack' }],
        ['DELETE', `/api/v1/partners/${tenantB.partner.id}/storefront/categories/${catB.json.data.id}`],
        ['POST', `/api/v1/partners/${tenantB.partner.id}/storefront/media/upload`, { kind: 'logo', dataUrl: VALID_PNG_DATA_URL }],
        ['DELETE', `/api/v1/partners/${tenantB.partner.id}/storefront/media/logo`],
        ['PATCH', `/api/v1/partners/${tenantB.partner.id}/catalog/${prodId}/sold-out`, { soldOut: true }],
      ];
      for (const [m, p, b] of hostileCalls) {
        const res = await fx.api(m, p, b ?? null, tenantA.authHeaders);
        assert.ok(
          res.status === 403 || res.status === 404,
          `Expected 403/404 for hostile ${m} ${p}, got ${res.status}`
        );
      }

      // Repository direct isolation check
      assert.equal(
        fx.app.storefrontRepository.updateCategory(catB.json.data.id, tenantA.partner.id, { name: 'X' }),
        null
      );
      assert.equal(
        fx.app.storefrontRepository.deleteCategory(catB.json.data.id, tenantA.partner.id),
        false
      );
      assert.equal(
        fx.app.storefrontRepository.findConfigByPartnerId(tenantB.partner.id).title,
        'Tenant Beta'
      );
    } finally {
      await fx.cleanup();
    }
  });

  test('16. Bypass sw.js, 7 invariantes, storefront-web fora de app-web/dist, phoneNumber em /channels/sessions & zero referências à pasta doadora', async () => {
    // 1. Verify sw.js bypass tokens
    const swContent = fs.readFileSync(path.join(VNEXT_ROOT, 'app-web', 'sw.js'), 'utf8');
    for (const token of ['/loja/', '/loja', '/storefront/', '/media/']) {
      assert.ok(swContent.includes(token), `sw.js missing bypass token ${token}`);
    }

    // 2. Verify buildWeb() output does not include storefront-web/
    const tmpBuildRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'autonmax-l9-dist-'));
    try {
      const tempDist = path.join(tmpBuildRoot, 'dist');
      const buildRes = buildWeb({ distDir: tempDist });
      assert.equal(buildRes.ok, true);
      assert.equal(fs.existsSync(path.join(tempDist, 'storefront-web')), false);
      const realDist = path.join(VNEXT_ROOT, 'app-web', 'dist');
      if (fs.existsSync(realDist)) {
        assert.equal(fs.existsSync(path.join(realDist, 'storefront-web')), false);
      }
    } finally {
      fs.rmSync(tmpBuildRoot, { recursive: true, force: true });
    }

    // 3. Verify 7 UI invariants in views/ and components/ + zero runtime donor references
    const uiDirs = [
      path.join(VNEXT_ROOT, 'app-web', 'src', 'views'),
      path.join(VNEXT_ROOT, 'app-web', 'src', 'components'),
    ];
    for (const dir of uiDirs) {
      for (const file of collectFilesRecursive(dir, (n) => n.endsWith('.js'))) {
        const content = fs.readFileSync(file, 'utf8');
        assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(content), false, `Hex color in ${file}`);
        assert.equal(/@capacitor\/|indexedDB|localStorage/i.test(content), false, `Forbidden API in ${file}`);
        assert.equal(/font-family\s*:(?!\s*var\(--)/i.test(content), false, `Hardcoded font-family in ${file}`);
      }
    }

    for (const dir of [
      path.join(VNEXT_ROOT, 'core'),
      path.join(VNEXT_ROOT, 'app-web', 'src'),
      path.join(VNEXT_ROOT, 'storefront-web'),
    ]) {
      for (const file of collectFilesRecursive(dir)) {
        const content = fs.readFileSync(file, 'utf8');
        assert.equal(
          content.includes('catalogo-casa-do-chocolate'),
          false,
          `Donor reference found in ${file}`
        );
      }
    }

    // 4. Verify GET /api/v1/channels/sessions returns phoneNumber and feeds storefront auto-WhatsApp + manual override
    const mockAdapter = createMockChannelAdapter({ defaultPhone: '5511977771234' });
    const fx = await createWalBootstrap({ channelAdapter: mockAdapter });
    try {
      const { partner, authHeaders } = await fx.registerPartner(
        'canal-sf@autonmax.test',
        'Loja WhatsApp Auto'
      );

      const connRes = await fx.api(
        'POST',
        '/api/v1/channels/sessions',
        { partnerId: partner.id, lineId: 'default' },
        authHeaders
      );
      assert.equal(connRes.status, 201);

      const listRes = await fx.api('GET', '/api/v1/channels/sessions', null, authHeaders);
      assert.equal(listRes.status, 200);
      assert.equal(listRes.json.data.length, 1);
      assert.equal(listRes.json.data[0].phoneNumber, '5511977771234');
      assert.equal(listRes.json.data[0].jid, undefined);

      await fx.api(
        'PUT',
        `/api/v1/partners/${partner.id}/storefront/config`,
        { published: 1, slug: 'loja-wa-auto' },
        authHeaders
      );

      const pubAuto = await fx.api('GET', '/api/v1/public/store/loja-wa-auto/config');
      assert.equal(pubAuto.status, 200);
      assert.equal(pubAuto.json.data.whatsapp, '5511977771234');

      // Manual override takes precedence over connected Baileys phoneNumber
      await fx.api(
        'PUT',
        `/api/v1/partners/${partner.id}/storefront/config`,
        { whatsappOverride: '(21) 98888-9999' },
        authHeaders
      );
      const pubOverride = await fx.api('GET', '/api/v1/public/store/loja-wa-auto/config');
      assert.equal(pubOverride.status, 200);
      assert.equal(pubOverride.json.data.whatsapp, '5521988889999');
    } finally {
      await fx.cleanup();
    }
  });

  test('17. Quadro de Aviso editável na Vitrine (persistência, DTO público, blindagem XSS, estilo inválido 400 e desativação)', async () => {
    const fx = await createWalBootstrap();
    try {
      const { partner, authHeaders } = await fx.registerPartner(
        'aviso-vitrine@autonmax.test',
        'Ateliê dos Avisos'
      );

      // 1. Salvar quadro de aviso completo via PUT /storefront/config
      const putRes = await fx.api(
        'PUT',
        `/api/v1/partners/${partner.id}/storefront/config`,
        {
          published: 1,
          slug: 'atelie-avisos',
          pixKey: 'segredo-pix-aviso-123',
          pixKeyType: 'EVP',
          pixHolderName: 'Titular Aviso LTDA',
          noticeEnabled: true,
          noticeTitle: 'Aviso de Natal\nEspecial',
          noticeMessage: 'Linha 1: Pedidos até 22/12!\nLinha 2: Retirada até 18h.',
          noticeStyle: 'HIGHLIGHT',
        },
        authHeaders
      );
      assert.equal(putRes.status, 200);

      // Confirmar persistência em GET /storefront/config (painel privado)
      const getCfg = await fx.api(
        'GET',
        `/api/v1/partners/${partner.id}/storefront/config`,
        null,
        authHeaders
      );
      assert.equal(getCfg.status, 200);
      assert.equal(getCfg.json.data.notice_enabled, 1);
      assert.equal(getCfg.json.data.notice_title, 'Aviso de Natal Especial');
      assert.equal(
        getCfg.json.data.notice_message,
        'Linha 1: Pedidos até 22/12!\nLinha 2: Retirada até 18h.'
      );
      assert.equal(getCfg.json.data.notice_style, 'HIGHLIGHT');

      // 2. Confirmar DTO público e zero vazamento de dados Pix no config público e SSR
      const pubCfg = await fx.api('GET', '/api/v1/public/store/atelie-avisos/config');
      assert.equal(pubCfg.status, 200);
      assert.equal(pubCfg.json.data.noticeEnabled, true);
      assert.equal(pubCfg.json.data.noticeTitle, 'Aviso de Natal Especial');
      assert.equal(
        pubCfg.json.data.noticeMessage,
        'Linha 1: Pedidos até 22/12!\nLinha 2: Retirada até 18h.'
      );
      assert.equal(pubCfg.json.data.noticeStyle, 'HIGHLIGHT');

      const pubHtml = await fx.api('GET', '/loja/atelie-avisos');
      assert.equal(pubHtml.status, 200);
      assert.ok(pubHtml.text.includes('id="customNoticeBanner"'));

      const bootMatch = pubHtml.text.match(
        /<script>window\.__STOREFRONT_BOOT__\s*=\s*([\s\S]*?);<\/script>/
      );
      assert.ok(bootMatch, 'SSR HTML must inject window.__STOREFRONT_BOOT__');
      const bootData = JSON.parse(bootMatch[1]);
      assert.equal(bootData.noticeEnabled, true);
      assert.equal(bootData.noticeTitle, 'Aviso de Natal Especial');
      assert.equal(
        bootData.noticeMessage,
        'Linha 1: Pedidos até 22/12!\nLinha 2: Retirada até 18h.'
      );
      assert.equal(bootData.noticeStyle, 'HIGHLIGHT');

      for (const forbidden of [
        'segredo-pix-aviso-123',
        'Titular Aviso LTDA',
        'pix_key',
        'pixKey',
        'pix_key_type',
        'pixKeyType',
        'pix_holder_name',
        'pixHolderName',
      ]) {
        assert.equal(pubCfg.text.includes(forbidden), false, `Public config leaked ${forbidden}`);
        assert.equal(pubHtml.text.includes(forbidden), false, `Public HTML leaked ${forbidden}`);
      }

      // 3. noticeStyle inválido -> 400 VALIDATION_ERROR
      const badStyleRes = await fx.api(
        'PUT',
        `/api/v1/partners/${partner.id}/storefront/config`,
        { noticeStyle: 'INVALID_STYLE' },
        authHeaders
      );
      assert.equal(badStyleRes.status, 400);
      assert.equal(badStyleRes.json.error.code, 'VALIDATION_ERROR');

      // 4. Payload XSS em noticeTitle e noticeMessage neutralizado no boot SSR
      const xssPayload = '<img src=x onerror=alert(1)>';
      const xssRes = await fx.api(
        'PUT',
        `/api/v1/partners/${partner.id}/storefront/config`,
        {
          noticeEnabled: true,
          noticeTitle: `Promo ${xssPayload}`,
          noticeMessage: `Detalhes ${xssPayload}`,
          noticeStyle: 'WARNING',
        },
        authHeaders
      );
      assert.equal(xssRes.status, 200);

      const xssHtml = await fx.api('GET', '/loja/atelie-avisos');
      assert.equal(xssHtml.status, 200);
      assert.equal(xssHtml.text.includes(xssPayload), false, 'Raw XSS payload must not appear in SSR HTML');
      assert.ok(xssHtml.text.includes('\\u003cimg src=x onerror=alert(1)\\u003e'));

      // 5. Desativar noticeEnabled: false persiste corretamente false / 0
      const disableRes = await fx.api(
        'PUT',
        `/api/v1/partners/${partner.id}/storefront/config`,
        { noticeEnabled: false },
        authHeaders
      );
      assert.equal(disableRes.status, 200);

      const cfgAfterDisable = await fx.api(
        'GET',
        `/api/v1/partners/${partner.id}/storefront/config`,
        null,
        authHeaders
      );
      assert.equal(cfgAfterDisable.status, 200);
      assert.equal(cfgAfterDisable.json.data.notice_enabled, 0);

      const pubAfterDisable = await fx.api('GET', '/api/v1/public/store/atelie-avisos/config');
      assert.equal(pubAfterDisable.status, 200);
      assert.equal(pubAfterDisable.json.data.noticeEnabled, false);
    } finally {
      await fx.cleanup();
    }
  });
});
