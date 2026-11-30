'use strict';

const crypto = require('node:crypto');
const { DatabaseManager } = require('../DatabaseManager');

const VALID_ITEM_TYPES = new Set(['SERVICE', 'PRODUCT']);

/**
 * Computes canonical SHA-256 hash for a catalog item:
 * - Legacy compatible when promoPriceCents == null:
 *   SHA256(id|item_type|name|description|price_cents|duration_minutes)
 * - Includes |promo:${promoPriceCents} when promoPriceCents != null
 * @param {{ id: string, itemType: string, name: string, description: string, priceCents: number, durationMinutes: number, promoPriceCents?: number | null }} fields
 * @returns {string}
 */
function computeVersionHash({
  id,
  itemType,
  name,
  description,
  priceCents,
  durationMinutes,
  promoPriceCents = null,
}) {
  const base = `${id}|${itemType}|${name}|${description}|${priceCents}|${durationMinutes}`;
  const canonical =
    promoPriceCents !== null && promoPriceCents !== undefined
      ? `${base}|promo:${promoPriceCents}`
      : base;
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

/**
 * Hydrates a catalog_items row with computed effective_price_cents, is_sold_out, and category_name.
 * @param {Record<string, unknown> | null | undefined} row
 */
function hydrateItem(row) {
  const plain = DatabaseManager.toPlain(row);
  if (!plain) return null;

  const priceCents = Number(plain.price_cents);
  const promoPriceCents =
    plain.promo_price_cents !== null && plain.promo_price_cents !== undefined
      ? Number(plain.promo_price_cents)
      : null;
  const effectivePriceCents =
    promoPriceCents !== null && promoPriceCents > 0 && promoPriceCents < priceCents
      ? promoPriceCents
      : priceCents;
  const trackStock = Number(plain.track_stock ?? 0);
  const stockQuantity =
    plain.stock_quantity !== null && plain.stock_quantity !== undefined
      ? Number(plain.stock_quantity)
      : null;
  const manualSoldOut = Number(plain.manual_sold_out ?? 0);
  const isSoldOut = Boolean(
    manualSoldOut === 1 || (trackStock === 1 && (stockQuantity ?? 0) <= 0)
  );

  return {
    ...plain,
    price_cents: priceCents,
    promo_price_cents: promoPriceCents,
    effective_price_cents: effectivePriceCents,
    duration_minutes: Number(plain.duration_minutes ?? 30),
    active: Number(plain.active ?? 1),
    track_stock: trackStock,
    stock_quantity: stockQuantity,
    manual_sold_out: manualSoldOut,
    is_sold_out: isSoldOut,
    category_name: plain.category_name ?? null,
  };
}

function normalizeOptionalString(val) {
  if (val === undefined || val === null) return null;
  const trimmed = String(val).trim();
  return trimmed === '' ? null : trimmed;
}

function normalizePromoPriceCents(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0) {
    throw new Error(`promo_price_cents must be a positive integer or null, got: ${raw}`);
  }
  return num;
}

/**
 * Repository for catalog products and services (`catalog_items`) with canonical
 * SHA-256 version hashing, short codes, categories, promotional pricing, and soft-delete.
 */
class CatalogRepository {
  /**
   * @param {DatabaseManager | import('node:sqlite').DatabaseSync} dbOrManager
   */
  constructor(dbOrManager) {
    this.dbOrManager = dbOrManager;
  }

  /**
   * @private
   */
  _db() {
    return DatabaseManager.resolveDb(this.dbOrManager);
  }

  /**
   * Exposes canonical version hash computation.
   */
  static computeVersionHash(fields) {
    return computeVersionHash({
      id: fields.id,
      itemType: fields.itemType ?? fields.item_type,
      name: fields.name,
      description: fields.description ?? '',
      priceCents: fields.priceCents ?? fields.price_cents,
      durationMinutes: fields.durationMinutes ?? fields.duration_minutes ?? 30,
      promoPriceCents: fields.promoPriceCents ?? fields.promo_price_cents ?? null,
    });
  }

  /**
   * Generates the next unique short_code (`P01`.. / `S01`..) for a partner inside a transaction.
   * @param {import('node:sqlite').DatabaseSync} db
   * @param {string} partnerId
   * @param {'PRODUCT' | 'SERVICE'} itemType
   * @returns {string}
   * @private
   */
  _nextShortCode(db, partnerId, itemType) {
    const prefix = itemType === 'SERVICE' ? 'S' : 'P';
    const existingRows = db
      .prepare('SELECT short_code FROM catalog_items WHERE partner_id = ? AND short_code IS NOT NULL')
      .all(partnerId);

    const used = new Set();
    let maxSeq = 0;
    const prefixRe = new RegExp(`^${prefix}(\\d+)$`);

    for (const row of existingRows) {
      const code = String(row.short_code).toUpperCase();
      used.add(code);
      const m = prefixRe.exec(code);
      if (m) {
        const n = Number(m[1]);
        if (n > maxSeq) maxSeq = n;
      }
    }

    let seq = maxSeq + 1;
    let candidate = `${prefix}${String(seq).padStart(2, '0')}`;
    while (used.has(candidate)) {
      seq += 1;
      candidate = `${prefix}${String(seq).padStart(2, '0')}`;
    }
    return candidate;
  }

  /**
   * Creates a new catalog item and computes its canonical version_hash and short_code.
   * @param {Record<string, unknown>} data
   */
  create(data) {
    const id = data.id || crypto.randomUUID();
    const partnerId = data.partnerId ?? data.partner_id;
    const itemType = String((data.itemType ?? data.item_type) || '').toUpperCase();
    const name = String(data.name || '').trim();
    const description = String(data.description ?? '');
    const priceCents = Number(data.priceCents ?? data.price_cents);
    const durationMinutes =
      data.durationMinutes !== undefined
        ? Number(data.durationMinutes)
        : data.duration_minutes !== undefined
          ? Number(data.duration_minutes)
          : 30;
    const category = String(data.category ?? 'geral');
    const active =
      data.active !== undefined ? Number(Boolean(data.active)) : 1;
    const trackStock = Number(
      Boolean(data.trackStock ?? data.track_stock ?? false)
    );
    const rawStockQty = data.stockQuantity ?? data.stock_quantity;
    const stockQuantity =
      trackStock === 1 && rawStockQty !== null && rawStockQty !== undefined && rawStockQty !== ''
        ? Math.max(0, Math.floor(Number(rawStockQty) || 0))
        : trackStock === 1
          ? 0
          : null;

    const explicitShortCode = normalizeOptionalString(data.shortCode ?? data.short_code);
    const sku = normalizeOptionalString(data.sku);
    const brand = normalizeOptionalString(data.brand);
    const categoryId = normalizeOptionalString(data.categoryId ?? data.category_id);
    const photoUrl = normalizeOptionalString(data.photoUrl ?? data.photo_url);
    const promoPriceCents = normalizePromoPriceCents(
      data.promoPriceCents ?? data.promo_price_cents
    );
    const manualSoldOut = Number(
      Boolean(data.manualSoldOut ?? data.manual_sold_out ?? false)
    );

    if (!partnerId || !name) {
      throw new Error('CatalogRepository.create requires partnerId and name');
    }
    if (!VALID_ITEM_TYPES.has(itemType)) {
      throw new Error(`Invalid item_type: ${itemType}. Expected SERVICE or PRODUCT`);
    }
    if (!Number.isInteger(priceCents) || priceCents < 0) {
      throw new Error(`price_cents must be a non-negative integer, got: ${priceCents}`);
    }
    if (!Number.isInteger(durationMinutes) || durationMinutes <= 0) {
      throw new Error(`duration_minutes must be a positive integer, got: ${durationMinutes}`);
    }

    const versionHash = computeVersionHash({
      id,
      itemType,
      name,
      description,
      priceCents,
      durationMinutes,
      promoPriceCents,
    });

    return DatabaseManager.runInTransaction(this.dbOrManager, (db) => {
      if (categoryId) {
        const ownedCat = db
          .prepare('SELECT id FROM storefront_categories WHERE id = ? AND partner_id = ?')
          .get(categoryId, partnerId);
        if (!ownedCat) {
          const err = new Error(`Category "${categoryId}" not found for partner "${partnerId}"`);
          err.code = 'CATEGORY_NOT_FOUND';
          err.statusCode = 404;
          throw err;
        }
      }

      const shortCode = explicitShortCode
        ? explicitShortCode.toUpperCase()
        : this._nextShortCode(db, partnerId, itemType);

      db.prepare(
        `INSERT INTO catalog_items (
          id, partner_id, item_type, name, description,
          price_cents, duration_minutes, category, active, version_hash,
          track_stock, stock_quantity, short_code, sku, brand,
          category_id, photo_url, promo_price_cents, manual_sold_out
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id,
        partnerId,
        itemType,
        name,
        description,
        priceCents,
        durationMinutes,
        category,
        active,
        versionHash,
        trackStock,
        stockQuantity,
        shortCode,
        sku,
        brand,
        categoryId,
        photoUrl,
        promoPriceCents,
        manualSoldOut
      );

      return hydrateItem(
        db
          .prepare(
            `SELECT ci.*, sc.name AS category_name
             FROM catalog_items ci
             LEFT JOIN storefront_categories sc
               ON sc.id = ci.category_id AND sc.partner_id = ci.partner_id
             WHERE ci.id = ?`
          )
          .get(id)
      );
    });
  }

  /**
   * Finds a catalog item by id (includes inactive items by default).
   * Optionally scopes lookup by `partnerId`.
   * @param {string} id
   * @param {string | { includeInactive?: boolean, partnerId?: string }} [options]
   */
  findById(id, options = {}) {
    const partnerId = DatabaseManager.extractPartnerId(options);
    const includeInactive =
      typeof options === 'object' && options !== null
        ? options.includeInactive !== false
        : true;
    const clauses = ['ci.id = ?'];
    const params = [id];
    if (!includeInactive) {
      clauses.push('ci.active = 1');
    }
    if (partnerId) {
      clauses.push('ci.partner_id = ?');
      params.push(partnerId);
    }
    const row = this._db()
      .prepare(
        `SELECT ci.*, sc.name AS category_name
         FROM catalog_items ci
         LEFT JOIN storefront_categories sc
           ON sc.id = ci.category_id AND sc.partner_id = ci.partner_id
         WHERE ${clauses.join(' AND ')}`
      )
      .get(...params);
    return hydrateItem(row);
  }

  /**
   * Finds a catalog item by short_code scoped by partnerId (uses idx_catalog_partner_short_code).
   * @param {string} partnerId
   * @param {string} shortCode
   */
  findByShortCode(partnerId, shortCode) {
    if (!partnerId || !shortCode) return null;
    const normalized = String(shortCode).trim().replace(/^#/, '').toUpperCase();
    if (!normalized) return null;
    const row = this._db()
      .prepare(
        `SELECT ci.*, sc.name AS category_name
         FROM catalog_items ci
         LEFT JOIN storefront_categories sc
           ON sc.id = ci.category_id AND sc.partner_id = ci.partner_id
         WHERE ci.partner_id = ? AND ci.short_code = ?
         LIMIT 1`
      )
      .get(partnerId, normalized);
    return hydrateItem(row);
  }

  /**
   * Finds an active catalog item by id.
   * @param {string} id
   * @param {string | { partnerId?: string }} [options]
   */
  findActiveById(id, options = {}) {
    const partnerId = DatabaseManager.extractPartnerId(options);
    return this.findById(id, { includeInactive: false, partnerId });
  }

  /**
   * Lists catalog items for a partner. Defaults to active items only.
   * @param {string} partnerId
   * @param {{ includeInactive?: boolean, itemType?: string, category?: string, categoryId?: string }} [options]
   */
  listByPartner(partnerId, options = {}) {
    const clauses = ['ci.partner_id = ?'];
    const params = [partnerId];

    if (!options.includeInactive) {
      clauses.push('ci.active = 1');
    }
    if (options.itemType) {
      clauses.push('ci.item_type = ?');
      params.push(String(options.itemType).toUpperCase());
    }
    if (options.category) {
      clauses.push('ci.category = ?');
      params.push(String(options.category));
    }
    if (options.categoryId || options.category_id) {
      clauses.push('ci.category_id = ?');
      params.push(String(options.categoryId ?? options.category_id));
    }

    const sql = `SELECT ci.*, sc.name AS category_name
                 FROM catalog_items ci
                 LEFT JOIN storefront_categories sc
                   ON sc.id = ci.category_id AND sc.partner_id = ci.partner_id
                 WHERE ${clauses.join(' AND ')}
                 ORDER BY ci.name ASC, ci.id ASC`;
    return this._db()
      .prepare(sql)
      .all(...params)
      .map(hydrateItem);
  }

  /**
   * Updates a catalog item and recomputes its canonical version_hash.
   * Does not alter historical appointment/order snapshots.
   * @param {string} id
   * @param {Record<string, unknown>} patch
   * @param {string | { partnerId?: string }} [options]
   */
  update(id, patch = {}, options = {}) {
    const partnerId = DatabaseManager.extractPartnerId(options);
    return DatabaseManager.runInTransaction(this.dbOrManager, (db) => {
      const existing = DatabaseManager.toPlain(
        partnerId
          ? db
              .prepare('SELECT * FROM catalog_items WHERE id = ? AND partner_id = ?')
              .get(id, partnerId)
          : db.prepare('SELECT * FROM catalog_items WHERE id = ?').get(id)
      );
      if (!existing) {
        return null;
      }

      const itemType = String(
        patch.itemType ?? patch.item_type ?? existing.item_type
      ).toUpperCase();
      const name = String(patch.name ?? existing.name).trim();
      const description = String(patch.description ?? existing.description ?? '');
      const priceCents = Number(
        patch.priceCents ?? patch.price_cents ?? existing.price_cents
      );
      const durationMinutes = Number(
        patch.durationMinutes ?? patch.duration_minutes ?? existing.duration_minutes
      );
      const category = String(patch.category ?? existing.category);
      const active =
        patch.active !== undefined ? Number(Boolean(patch.active)) : existing.active;

      const hasPromoPatch =
        patch.promoPriceCents !== undefined || patch.promo_price_cents !== undefined;
      const promoPriceCents = hasPromoPatch
        ? normalizePromoPriceCents(patch.promoPriceCents ?? patch.promo_price_cents)
        : existing.promo_price_cents !== null && existing.promo_price_cents !== undefined
          ? Number(existing.promo_price_cents)
          : null;

      if (!VALID_ITEM_TYPES.has(itemType)) {
        throw new Error(`Invalid item_type: ${itemType}`);
      }
      if (!name) {
        throw new Error('Catalog item name cannot be empty');
      }
      if (!Number.isInteger(priceCents) || priceCents < 0) {
        throw new Error(`price_cents must be a non-negative integer, got: ${priceCents}`);
      }
      if (!Number.isInteger(durationMinutes) || durationMinutes <= 0) {
        throw new Error(
          `duration_minutes must be a positive integer, got: ${durationMinutes}`
        );
      }

      const versionHash = computeVersionHash({
        id,
        itemType,
        name,
        description,
        priceCents,
        durationMinutes,
        promoPriceCents,
      });

      const trackStock =
        patch.trackStock !== undefined || patch.track_stock !== undefined
          ? Number(Boolean(patch.trackStock ?? patch.track_stock))
          : Number(existing.track_stock ?? 0);
      const rawStockQty =
        patch.stockQuantity !== undefined || patch.stock_quantity !== undefined
          ? patch.stockQuantity ?? patch.stock_quantity
          : existing.stock_quantity;
      const stockQuantity =
        trackStock === 1 && rawStockQty !== null && rawStockQty !== undefined && rawStockQty !== ''
          ? Math.max(0, Math.floor(Number(rawStockQty) || 0))
          : trackStock === 1
            ? 0
            : null;

      const sku =
        patch.sku !== undefined ? normalizeOptionalString(patch.sku) : existing.sku;
      const brand =
        patch.brand !== undefined ? normalizeOptionalString(patch.brand) : existing.brand;
      const categoryId =
        patch.categoryId !== undefined || patch.category_id !== undefined
          ? normalizeOptionalString(patch.categoryId ?? patch.category_id)
          : existing.category_id;
      if (categoryId && categoryId !== existing.category_id) {
        const ownedCat = db
          .prepare('SELECT id FROM storefront_categories WHERE id = ? AND partner_id = ?')
          .get(categoryId, existing.partner_id);
        if (!ownedCat) {
          const err = new Error(
            `Category "${categoryId}" not found for partner "${existing.partner_id}"`
          );
          err.code = 'CATEGORY_NOT_FOUND';
          err.statusCode = 404;
          throw err;
        }
      }
      const photoUrl =
        patch.photoUrl !== undefined || patch.photo_url !== undefined
          ? normalizeOptionalString(patch.photoUrl ?? patch.photo_url)
          : existing.photo_url;
      const manualSoldOut =
        patch.manualSoldOut !== undefined || patch.manual_sold_out !== undefined
          ? Number(Boolean(patch.manualSoldOut ?? patch.manual_sold_out))
          : Number(existing.manual_sold_out ?? 0);
      const shortCode =
        patch.shortCode !== undefined || patch.short_code !== undefined
          ? (normalizeOptionalString(patch.shortCode ?? patch.short_code) || existing.short_code)
          : existing.short_code;

      const updateSql = partnerId
        ? `UPDATE catalog_items
           SET item_type = ?, name = ?, description = ?, price_cents = ?,
               duration_minutes = ?, category = ?, active = ?, version_hash = ?,
               track_stock = ?, stock_quantity = ?, short_code = ?, sku = ?,
               brand = ?, category_id = ?, photo_url = ?, promo_price_cents = ?,
               manual_sold_out = ?, updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND partner_id = ?`
        : `UPDATE catalog_items
           SET item_type = ?, name = ?, description = ?, price_cents = ?,
               duration_minutes = ?, category = ?, active = ?, version_hash = ?,
               track_stock = ?, stock_quantity = ?, short_code = ?, sku = ?,
               brand = ?, category_id = ?, photo_url = ?, promo_price_cents = ?,
               manual_sold_out = ?, updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`;
      const updateParams = [
        itemType,
        name,
        description,
        priceCents,
        durationMinutes,
        category,
        active,
        versionHash,
        trackStock,
        stockQuantity,
        shortCode ? String(shortCode).toUpperCase() : null,
        sku,
        brand,
        categoryId,
        photoUrl,
        promoPriceCents,
        manualSoldOut,
        id,
      ];
      if (partnerId) updateParams.push(partnerId);

      db.prepare(updateSql).run(...updateParams);

      return hydrateItem(
        partnerId
          ? db
              .prepare(
                `SELECT ci.*, sc.name AS category_name
                 FROM catalog_items ci
                 LEFT JOIN storefront_categories sc
                   ON sc.id = ci.category_id AND sc.partner_id = ci.partner_id
                 WHERE ci.id = ? AND ci.partner_id = ?`
              )
              .get(id, partnerId)
          : db
              .prepare(
                `SELECT ci.*, sc.name AS category_name
                 FROM catalog_items ci
                 LEFT JOIN storefront_categories sc
                   ON sc.id = ci.category_id AND sc.partner_id = ci.partner_id
                 WHERE ci.id = ?`
              )
              .get(id)
      );
    });
  }

  /**
   * Toggles `manual_sold_out` for a catalog item without altering numeric stock.
   * @param {string} id
   * @param {string} partnerId
   * @param {boolean} soldOut
   */
  setManualSoldOut(id, partnerId, soldOut) {
    if (!id || !partnerId) {
      throw new Error('CatalogRepository.setManualSoldOut requires id and partnerId');
    }
    const flag = Number(Boolean(soldOut));
    const info = this._db()
      .prepare(
        `UPDATE catalog_items
         SET manual_sold_out = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND partner_id = ?`
      )
      .run(flag, id, partnerId);

    if (info.changes === 0) return null;
    return this.findById(id, { partnerId });
  }

  /**
   * Soft-deletes (deactivates) a catalog item without breaking FK references
   * or historical appointment/order snapshots.
   * @param {string} id
   * @param {string | { partnerId?: string }} [options]
   */
  softDelete(id, options = {}) {
    return this.update(id, { active: false }, options);
  }

  /**
   * Alias for softDelete.
   * @param {string} id
   * @param {string | { partnerId?: string }} [options]
   */
  deactivate(id, options = {}) {
    return this.softDelete(id, options);
  }

  /**
   * Atomically decrements stock_quantity for a stock-tracked active catalog item
   * that is not manually marked sold out (`manual_sold_out = 0`).
   * Must be called inside a BEGIN IMMEDIATE transaction (or runs in its own).
   * Returns `{ ok: boolean, remaining: number | null, available: number | null, manualSoldOut?: boolean }`.
   * @param {string} id
   * @param {string} partnerId
   * @param {number} qty
   */
  decrementStockAtomic(id, partnerId, qty) {
    const amount = Number(qty);
    if (!Number.isInteger(amount) || amount <= 0) {
      throw new Error(`decrementStockAtomic requires positive integer qty, got: ${qty}`);
    }
    return DatabaseManager.runInTransaction(this.dbOrManager, (db) => {
      const info = db
        .prepare(
          `UPDATE catalog_items
           SET stock_quantity = stock_quantity - ?, updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND partner_id = ? AND active = 1
             AND manual_sold_out = 0
             AND track_stock = 1 AND stock_quantity >= ?`
        )
        .run(amount, id, partnerId, amount);

      const current = DatabaseManager.toPlain(
        db
          .prepare(
            'SELECT stock_quantity, track_stock, active, manual_sold_out FROM catalog_items WHERE id = ? AND partner_id = ?'
          )
          .get(id, partnerId)
      );

      if (info.changes > 0) {
        return {
          ok: true,
          remaining: current ? Number(current.stock_quantity) : null,
          available: current ? Number(current.stock_quantity) : null,
          manualSoldOut: false,
        };
      }
      return {
        ok: false,
        remaining: current && current.stock_quantity !== null ? Number(current.stock_quantity) : null,
        available: current && current.stock_quantity !== null ? Number(current.stock_quantity) : 0,
        manualSoldOut: Boolean(current && Number(current.manual_sold_out) === 1),
      };
    });
  }

  /**
   * Re-activates a soft-deleted catalog item.
   * @param {string} id
   * @param {string | { partnerId?: string }} [options]
   */
  activate(id, options = {}) {
    return this.update(id, { active: true }, options);
  }
}

module.exports = { CatalogRepository, computeVersionHash, hydrateItem };
