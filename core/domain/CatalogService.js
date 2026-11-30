'use strict';

const { CatalogRepository } = require('../storage/repositories/CatalogRepository');
const { DomainError, formatPriceCents } = require('./RegionalNormalizer');
const { validateTenantMediaOrHttpUrl } = require('../gateway/MediaStorageService');

const VALID_TYPES = new Set(['SERVICE', 'PRODUCT']);

/**
 * Validates promotional price against base price (`promoPriceCents > 0 && promoPriceCents < priceCents`).
 * @param {unknown} rawPromo
 * @param {number} basePriceCents
 * @returns {number | null}
 */
function validatePromoPriceCents(rawPromo, basePriceCents) {
  if (rawPromo === undefined || rawPromo === null || rawPromo === '') {
    return null;
  }
  const promo = Number(rawPromo);
  if (!Number.isInteger(promo) || promo <= 0 || promo >= basePriceCents) {
    throw new DomainError(
      'INVALID_PROMO_PRICE',
      'O preço promocional deve ser um valor inteiro positivo menor que o preço base.',
      { promoPriceCents: rawPromo, priceCents: basePriceCents },
      400
    );
  }
  return promo;
}

/**
 * Formats a persisted catalog row into a canonical domain item representation.
 * @param {Record<string, unknown> | null} row
 */
function toDomainItem(row) {
  if (!row) return null;
  const priceCents = Number(row.price_cents);
  const promoPriceCents =
    row.promo_price_cents !== null && row.promo_price_cents !== undefined
      ? Number(row.promo_price_cents)
      : null;
  const effectivePriceCents =
    row.effective_price_cents !== undefined && row.effective_price_cents !== null
      ? Number(row.effective_price_cents)
      : promoPriceCents !== null && promoPriceCents > 0 && promoPriceCents < priceCents
        ? promoPriceCents
        : priceCents;
  const trackStock = Number(row.track_stock ?? 0);
  const stockQuantity =
    row.stock_quantity !== null && row.stock_quantity !== undefined
      ? Number(row.stock_quantity)
      : null;
  const manualSoldOut = Number(row.manual_sold_out ?? 0);
  const isSoldOut =
    row.is_sold_out !== undefined
      ? Boolean(row.is_sold_out)
      : Boolean(manualSoldOut === 1 || (trackStock === 1 && (stockQuantity ?? 0) <= 0));

  return {
    ...row,
    price_cents: priceCents,
    promo_price_cents: promoPriceCents,
    effective_price_cents: effectivePriceCents,
    duration_minutes: Number(row.duration_minutes),
    active: Number(row.active),
    track_stock: trackStock,
    stock_quantity: stockQuantity,
    manual_sold_out: manualSoldOut,
    is_sold_out: isSoldOut,
    short_code: row.short_code ?? null,
    sku: row.sku ?? null,
    brand: row.brand ?? null,
    category_id: row.category_id ?? null,
    category_name: row.category_name ?? null,
    photo_url: row.photo_url ?? null,
    price_label: formatPriceCents(priceCents),
    effective_price_label: formatPriceCents(effectivePriceCents),
  };
}

/**
 * Domain service for catalog items (`SERVICE` and `PRODUCT`) enforcing canonical
 * SHA-256 `version_hash`, non-negative integer pricing in cents, promotional pricing,
 * short codes, manual sold-out toggling, and soft-delete.
 */
class CatalogService {
  /**
   * @param {{
   *   dbManager?: import('../storage/DatabaseManager').DatabaseManager,
   *   catalogRepository?: CatalogRepository,
   *   onCatalogMutated?: ((partnerId: string) => void) | null
   * }} deps
   */
  constructor(deps = {}) {
    if (!deps.catalogRepository && !deps.dbManager) {
      throw new Error('CatalogService requires catalogRepository or dbManager');
    }
    this.dbManager = deps.dbManager || null;
    this.catalogRepository =
      deps.catalogRepository || new CatalogRepository(deps.dbManager);
    this.onCatalogMutated =
      typeof deps.onCatalogMutated === 'function' ? deps.onCatalogMutated : null;
  }

  /**
   * @private
   */
  _notifyMutated(partnerId) {
    if (this.onCatalogMutated && partnerId) {
      try {
        this.onCatalogMutated(partnerId);
      } catch {
        // Cache invalidation must never break committed mutations
      }
    }
  }

  /**
   * Creates a catalog item and computes its canonical SHA-256 `version_hash`.
   * @param {string} partnerId
   * @param {Record<string, unknown>} data
   */
  createItem(partnerId, data = {}) {
    if (!partnerId) {
      throw new DomainError('VALIDATION_ERROR', 'partnerId é obrigatório.');
    }

    const itemType = String(
      (data.itemType ?? data.item_type ?? data.type) || ''
    ).toUpperCase();
    const name = String(data.name || '').trim();
    const description = String(data.description ?? '');
    const priceCents = Number(data.priceCents ?? data.price_cents);
    const durationMinutes =
      data.durationMinutes !== undefined
        ? Number(data.durationMinutes)
        : data.duration_minutes !== undefined
          ? Number(data.duration_minutes)
          : 30;

    if (!name) {
      throw new DomainError('VALIDATION_ERROR', 'Nome do item é obrigatório.');
    }
    if (!VALID_TYPES.has(itemType)) {
      throw new DomainError(
        'INVALID_ITEM_TYPE',
        `Tipo de item inválido: "${itemType}". Esperado SERVICE ou PRODUCT.`,
        { itemType }
      );
    }
    if (!Number.isInteger(priceCents) || priceCents < 0) {
      throw new DomainError(
        'VALIDATION_ERROR',
        'priceCents deve ser um inteiro maior ou igual a zero.',
        { priceCents }
      );
    }
    if (!Number.isInteger(durationMinutes) || durationMinutes <= 0) {
      throw new DomainError(
        'VALIDATION_ERROR',
        'durationMinutes deve ser um inteiro positivo.',
        { durationMinutes }
      );
    }

    const rawPromo =
      data.promoPriceCents !== undefined ? data.promoPriceCents : data.promo_price_cents;
    const promoPriceCents = validatePromoPriceCents(rawPromo, priceCents);
    const rawPhotoUrl = data.photoUrl !== undefined ? data.photoUrl : data.photo_url;
    const safePhotoUrl = validateTenantMediaOrHttpUrl(rawPhotoUrl, partnerId);

    const created = this.catalogRepository.create({
      id: data.id,
      partnerId,
      itemType,
      name,
      description,
      priceCents,
      durationMinutes,
      category: data.category ?? 'geral',
      active: data.active !== undefined ? data.active : true,
      trackStock: data.trackStock ?? data.track_stock ?? false,
      stockQuantity: data.stockQuantity ?? data.stock_quantity ?? null,
      shortCode: data.shortCode ?? data.short_code ?? null,
      sku: data.sku ?? null,
      brand: data.brand ?? null,
      categoryId: data.categoryId ?? data.category_id ?? null,
      photoUrl: safePhotoUrl,
      promoPriceCents,
      manualSoldOut: data.manualSoldOut ?? data.manual_sold_out ?? false,
    });

    this._notifyMutated(partnerId);
    return toDomainItem(created);
  }

  /**
   * Retrieves the authoritative specification of a catalog item scoped by partnerId.
   * Supports lookup by canonical `itemId` or fallback by `short_code`.
   * @param {string} partnerId
   * @param {string} itemId
   * @param {{ includeInactive?: boolean }} [options]
   */
  getItemSpec(partnerId, itemId, options = {}) {
    let item = this.catalogRepository.findById(itemId, { partnerId });
    if (!item && itemId && typeof this.catalogRepository.findByShortCode === 'function') {
      item = this.catalogRepository.findByShortCode(partnerId, itemId);
    }
    if (!item) {
      throw new DomainError(
        'CATALOG_NOT_FOUND',
        `Item de catálogo "${itemId}" não encontrado para este parceiro.`,
        { partnerId, itemId },
        404
      );
    }
    if (!options.includeInactive && Number(item.active) !== 1) {
      throw new DomainError(
        'CATALOG_INACTIVE',
        `Item de catálogo "${item.name}" está desativado.`,
        { partnerId, itemId },
        409
      );
    }
    return toDomainItem(item);
  }

  /**
   * Finds an active catalog item by its short code (`P01`, `S01`, `#P01`, etc.).
   * @param {string} partnerId
   * @param {string} shortCode
   * @param {{ includeInactive?: boolean }} [options]
   */
  findByShortCode(partnerId, shortCode, options = {}) {
    const item = this.catalogRepository.findByShortCode(partnerId, shortCode);
    if (!item) return null;
    if (!options.includeInactive && Number(item.active) !== 1) return null;
    return toDomainItem(item);
  }

  /**
   * Lists catalog items for a partner.
   * @param {string} partnerId
   * @param {{ type?: string, itemType?: string, category?: string, categoryId?: string, includeInactive?: boolean }} [options]
   */
  listItems(partnerId, options = {}) {
    const itemType = options.itemType || options.type;
    return this.catalogRepository
      .listByPartner(partnerId, {
        includeInactive: Boolean(options.includeInactive),
        itemType,
        category: options.category,
        categoryId: options.categoryId ?? options.category_id,
      })
      .map(toDomainItem);
  }

  /**
   * Updates a catalog item scoped to `partnerId` and recalculates `version_hash`.
   * Validates promotional price constraints (`INVALID_PROMO_PRICE`).
   * @param {string} partnerId
   * @param {string} itemId
   * @param {Record<string, unknown>} patch
   */
  updateItem(partnerId, itemId, patch = {}) {
    const existing = this.catalogRepository.findById(itemId, { partnerId });
    if (!existing) {
      throw new DomainError(
        'CATALOG_NOT_FOUND',
        `Item de catálogo "${itemId}" não encontrado para este parceiro.`,
        { partnerId, itemId },
        404
      );
    }

    const normalizedPatch = { ...patch };
    if (patch.type !== undefined && patch.itemType === undefined && patch.item_type === undefined) {
      normalizedPatch.itemType = patch.type;
    }

    if (
      normalizedPatch.itemType !== undefined &&
      !VALID_TYPES.has(String(normalizedPatch.itemType).toUpperCase())
    ) {
      throw new DomainError(
        'INVALID_ITEM_TYPE',
        `Tipo de item inválido: "${normalizedPatch.itemType}".`,
        { itemType: normalizedPatch.itemType }
      );
    }

    const nextPriceCents =
      normalizedPatch.priceCents !== undefined || normalizedPatch.price_cents !== undefined
        ? Number(normalizedPatch.priceCents ?? normalizedPatch.price_cents)
        : Number(existing.price_cents);

    if (!Number.isInteger(nextPriceCents) || nextPriceCents < 0) {
      throw new DomainError(
        'VALIDATION_ERROR',
        'priceCents deve ser um inteiro maior ou igual a zero.',
        { priceCents: nextPriceCents }
      );
    }

    const hasPromoPatch =
      normalizedPatch.promoPriceCents !== undefined ||
      normalizedPatch.promo_price_cents !== undefined;

    if (hasPromoPatch) {
      const rawPromo =
        normalizedPatch.promoPriceCents !== undefined
          ? normalizedPatch.promoPriceCents
          : normalizedPatch.promo_price_cents;
      const validatedPromo = validatePromoPriceCents(rawPromo, nextPriceCents);
      normalizedPatch.promoPriceCents = validatedPromo;
      delete normalizedPatch.promo_price_cents;
    } else if (
      existing.promo_price_cents !== null &&
      existing.promo_price_cents !== undefined &&
      Number(existing.promo_price_cents) >= nextPriceCents
    ) {
      throw new DomainError(
        'INVALID_PROMO_PRICE',
        'O novo preço base não pode ser menor ou igual ao preço promocional atual. Remova ou ajuste a promoção.',
        {
          promoPriceCents: Number(existing.promo_price_cents),
          priceCents: nextPriceCents,
        },
        400
      );
    }

    if (
      normalizedPatch.photoUrl !== undefined ||
      normalizedPatch.photo_url !== undefined
    ) {
      const rawPhoto =
        normalizedPatch.photoUrl !== undefined
          ? normalizedPatch.photoUrl
          : normalizedPatch.photo_url;
      normalizedPatch.photoUrl = validateTenantMediaOrHttpUrl(rawPhoto, partnerId);
      delete normalizedPatch.photo_url;
    }

    const updated = this.catalogRepository.update(itemId, normalizedPatch, { partnerId });
    this._notifyMutated(partnerId);
    return toDomainItem(updated);
  }

  /**
   * Toggles `manual_sold_out` for a catalog item without changing numeric stock.
   * @param {string} partnerId
   * @param {string} itemId
   * @param {boolean} soldOut
   */
  setManualSoldOut(partnerId, itemId, soldOut) {
    const existing = this.catalogRepository.findById(itemId, { partnerId });
    if (!existing) {
      throw new DomainError(
        'CATALOG_NOT_FOUND',
        `Item de catálogo "${itemId}" não encontrado para este parceiro.`,
        { partnerId, itemId },
        404
      );
    }
    const updated = this.catalogRepository.setManualSoldOut(itemId, partnerId, soldOut);
    this._notifyMutated(partnerId);
    return toDomainItem(updated);
  }

  /**
   * Soft-deletes (deactivates) a catalog item without altering historical records.
   * @param {string} partnerId
   * @param {string} itemId
   */
  deactivateItem(partnerId, itemId) {
    return this.updateItem(partnerId, itemId, { active: false });
  }

  /**
   * Alias for deactivateItem.
   * @param {string} partnerId
   * @param {string} itemId
   */
  softDeleteItem(partnerId, itemId) {
    return this.deactivateItem(partnerId, itemId);
  }

  /**
   * Reactivates a soft-deleted catalog item.
   * @param {string} partnerId
   * @param {string} itemId
   */
  activateItem(partnerId, itemId) {
    return this.updateItem(partnerId, itemId, { active: true });
  }

  /**
   * Formats a catalog item line for ContextBuilder prompt injection (Doc 01 Elo 1):
   * `[id] Nome — R$ XX,XX (Tipo)`
   * Preserved literally for `layer2_domain.test.js` compatibility.
   * @param {Record<string, unknown>} item
   * @returns {string}
   */
  static formatContextLine(item) {
    return `[${item.id}] ${item.name} — ${formatPriceCents(item.price_cents)} (${item.item_type})`;
  }

  /**
   * Formats a rich catalog item line for AgentEngine prompt injection (Doc 02 Section 4.2):
   * Preserves `[id] Nome` prefix, adds `[#shortCode]`, active promo pricing, and `[ESGOTADO]`.
   * @param {Record<string, any>} item
   * @returns {string}
   */
  static formatAgentCatalogLine(item) {
    const baseCents = Number(item.price_cents);
    const promoCents =
      item.promo_price_cents !== null && item.promo_price_cents !== undefined
        ? Number(item.promo_price_cents)
        : null;
    const hasPromo = promoCents !== null && promoCents > 0 && promoCents < baseCents;
    const safeName = String(item.name || '').replace(/[\r\n\t]+/g, ' ').trim();
    const shortTag = item.short_code ? ` [#${String(item.short_code).replace(/[\r\n]/g, '')}]` : '';
    const priceText = hasPromo
      ? `OFERTA ${formatPriceCents(promoCents)} (de ${formatPriceCents(baseCents)})`
      : formatPriceCents(baseCents);
    const soldOutTag = item.is_sold_out ? ' [ESGOTADO]' : '';
    return `[${item.id}] ${safeName}${shortTag} — ${priceText} (${item.item_type})${soldOutTag}`;
  }
}

module.exports = { CatalogService, toDomainItem, validatePromoPriceCents };
