'use strict';

const crypto = require('node:crypto');

const RESERVED_STORE_SLUGS = new Set([
  'api',
  'admin',
  'login',
  'logout',
  'register',
  'auth',
  'loja',
  'store',
  'storefront',
  'media',
  'health',
  'assets',
  'src',
  'webhooks',
  'webhook',
  'public',
  'app',
  'static',
  'sw',
  'manifest',
  'favicon',
]);

/**
 * Sanitizes free text into a URL-safe lowercase slug (ASCII).
 * @param {string} text
 * @returns {string}
 */
function slugifyText(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Adds a column to a table only if it does not already exist (100% idempotent).
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} tableName
 * @param {string} columnName
 * @param {string} columnDef
 */
function addColumnIfMissing(db, tableName, columnName, columnDef) {
  const columns = db.prepare(`PRAGMA table_info(${tableName})`).all();
  const exists = columns.some((col) => col.name === columnName);
  if (!exists) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDef};`);
  }
}

/**
 * Generates a unique, non-reserved storefront slug for a partner during backfill.
 * @param {string} displayName
 * @param {string} partnerId
 * @param {Set<string>} usedSlugs
 * @returns {string}
 */
function allocatePartnerSlug(displayName, partnerId, usedSlugs) {
  let base = slugifyText(displayName).slice(0, 48).replace(/-+$/g, '');
  if (!base || base.length < 2 || RESERVED_STORE_SLUGS.has(base)) {
    const shortHash = crypto
      .createHash('sha256')
      .update(String(partnerId))
      .digest('hex')
      .slice(0, 6);
    base = base && !RESERVED_STORE_SLUGS.has(base) ? `${base}-${shortHash}` : `loja-${shortHash}`;
  }

  let candidate = base;
  let counter = 2;
  while (usedSlugs.has(candidate) || RESERVED_STORE_SLUGS.has(candidate)) {
    const suffix = `-${counter}`;
    candidate = `${base.slice(0, 60 - suffix.length)}${suffix}`;
    counter += 1;
  }
  usedSlugs.add(candidate);
  return candidate;
}

/**
 * Backfills storefront_configs for existing partners without a config row.
 * @param {import('node:sqlite').DatabaseSync} db
 */
function backfillStorefrontConfigs(db) {
  const existingSlugs = db
    .prepare('SELECT slug FROM storefront_configs')
    .all()
    .map((r) => String(r.slug).toLowerCase());
  const usedSlugs = new Set(existingSlugs);

  const missingPartners = db
    .prepare(
      `SELECT p.id, p.display_name
       FROM partners p
       LEFT JOIN storefront_configs sc ON sc.partner_id = p.id
       WHERE sc.partner_id IS NULL
       ORDER BY p.created_at ASC, p.id ASC`
    )
    .all();

  if (missingPartners.length === 0) return;

  const insertStmt = db.prepare(
    `INSERT INTO storefront_configs (partner_id, slug, published, title)
     VALUES (?, ?, 0, ?)`
  );

  for (const partner of missingPartners) {
    const title = String(partner.display_name || 'Minha Loja').trim() || 'Minha Loja';
    const slug = allocatePartnerSlug(title, partner.id, usedSlugs);
    insertStmt.run(partner.id, slug, title);
  }
}

/**
 * Backfills deterministic short_code (P01.. / S01..) for existing catalog_items.
 * @param {import('node:sqlite').DatabaseSync} db
 */
function backfillCatalogShortCodes(db) {
  const existingRows = db
    .prepare('SELECT partner_id, short_code FROM catalog_items WHERE short_code IS NOT NULL')
    .all();

  /** @type {Map<string, Set<string>>} */
  const usedByPartner = new Map();
  for (const row of existingRows) {
    let set = usedByPartner.get(row.partner_id);
    if (!set) {
      set = new Set();
      usedByPartner.set(row.partner_id, set);
    }
    set.add(String(row.short_code).toUpperCase());
  }

  const missingItems = db
    .prepare(
      `SELECT id, partner_id, item_type
       FROM catalog_items
       WHERE short_code IS NULL
       ORDER BY partner_id ASC, rowid ASC`
    )
    .all();

  if (missingItems.length === 0) return;

  /** @type {Map<string, { P: number, S: number }>} */
  const countersByPartner = new Map();
  const updateStmt = db.prepare('UPDATE catalog_items SET short_code = ? WHERE id = ?');

  for (const item of missingItems) {
    const partnerId = item.partner_id;
    let usedSet = usedByPartner.get(partnerId);
    if (!usedSet) {
      usedSet = new Set();
      usedByPartner.set(partnerId, usedSet);
    }
    let counters = countersByPartner.get(partnerId);
    if (!counters) {
      counters = { P: 1, S: 1 };
      countersByPartner.set(partnerId, counters);
    }

    const prefix = String(item.item_type || '').toUpperCase() === 'SERVICE' ? 'S' : 'P';
    let code;
    do {
      const seq = counters[prefix];
      counters[prefix] = seq + 1;
      code = `${prefix}${String(seq).padStart(2, '0')}`;
    } while (usedSet.has(code));

    usedSet.add(code);
    updateStmt.run(code, item.id);
  }
}

/**
 * Migration 005: Adds storefront_configs, storefront_categories, unified catalog
 * extensions (short_code, sku, brand, category_id, photo_url, promo_price_cents,
 * manual_sold_out), deterministic checkout columns on orders, and automatic backfill.
 */
module.exports = {
  version: 5,
  name: '005_storefront_and_checkout',
  up(db) {
    db.exec(`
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
    `);

    // Extensions on catalog_items (idempotent via PRAGMA table_info)
    addColumnIfMissing(db, 'catalog_items', 'short_code', 'TEXT DEFAULT NULL');
    addColumnIfMissing(db, 'catalog_items', 'sku', 'TEXT DEFAULT NULL');
    addColumnIfMissing(db, 'catalog_items', 'brand', 'TEXT DEFAULT NULL');
    addColumnIfMissing(
      db,
      'catalog_items',
      'category_id',
      'TEXT REFERENCES storefront_categories(id) ON DELETE SET NULL'
    );
    addColumnIfMissing(db, 'catalog_items', 'photo_url', 'TEXT DEFAULT NULL');
    addColumnIfMissing(
      db,
      'catalog_items',
      'promo_price_cents',
      'INTEGER DEFAULT NULL CHECK(promo_price_cents IS NULL OR promo_price_cents > 0)'
    );
    addColumnIfMissing(
      db,
      'catalog_items',
      'manual_sold_out',
      'INTEGER NOT NULL DEFAULT 0 CHECK(manual_sold_out IN (0, 1))'
    );

    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_catalog_partner_short_code
        ON catalog_items(partner_id, short_code)
        WHERE short_code IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_catalog_partner_category
        ON catalog_items(partner_id, category_id, active);
    `);

    // Extensions on orders (idempotent via PRAGMA table_info)
    addColumnIfMissing(
      db,
      'orders',
      'origin',
      "TEXT NOT NULL DEFAULT 'WHATSAPP_DIRECT'"
    );
    addColumnIfMissing(db, 'orders', 'subtotal_cents', 'INTEGER DEFAULT NULL');
    addColumnIfMissing(
      db,
      'orders',
      'delivery_fee_cents',
      'INTEGER NOT NULL DEFAULT 0 CHECK(delivery_fee_cents >= 0)'
    );
    addColumnIfMissing(
      db,
      'orders',
      'payment_splits_json',
      "TEXT NOT NULL DEFAULT '[]'"
    );
    addColumnIfMissing(
      db,
      'orders',
      'cash_tendered_cents',
      'INTEGER DEFAULT NULL CHECK(cash_tendered_cents IS NULL OR cash_tendered_cents >= 0)'
    );
    addColumnIfMissing(
      db,
      'orders',
      'change_due_cents',
      'INTEGER DEFAULT NULL CHECK(change_due_cents IS NULL OR change_due_cents >= 0)'
    );
    addColumnIfMissing(
      db,
      'orders',
      'after_hours_flag',
      'INTEGER NOT NULL DEFAULT 0 CHECK(after_hours_flag IN (0, 1))'
    );
    addColumnIfMissing(db, 'orders', 'next_open_label', 'TEXT DEFAULT NULL');
    addColumnIfMissing(
      db,
      'orders',
      'checkout_metadata_json',
      "TEXT NOT NULL DEFAULT '{}'"
    );

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_orders_partner_origin_created
        ON orders(partner_id, origin, created_at);
    `);

    // Backfill existing data safely
    backfillStorefrontConfigs(db);
    backfillCatalogShortCodes(db);
    db.exec('UPDATE orders SET subtotal_cents = total_cents WHERE subtotal_cents IS NULL;');
  },
};
