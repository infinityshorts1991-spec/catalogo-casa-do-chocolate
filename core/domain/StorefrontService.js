'use strict';

const crypto = require('node:crypto');
const {
  StorefrontRepository,
  RESERVED_SLUGS,
  slugify,
} = require('../storage/repositories/StorefrontRepository');
const { CatalogRepository } = require('../storage/repositories/CatalogRepository');
const { PartnerRepository } = require('../storage/repositories/PartnerRepository');
const { DomainError } = require('./RegionalNormalizer');
const { StoreHoursService } = require('./StoreHoursService');
const { validateTenantMediaOrHttpUrl } = require('../gateway/MediaStorageService');

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const DEFAULT_MAX_CACHE_ENTRIES = 100;
const DEFAULT_MAX_SNAPSHOT_BYTES = 512 * 1024; // 512 KB cap per snapshot (Doc 01 Section 2.3)

/**
 * Normalizes a Brazilian WhatsApp number for `wa.me` links (aligned with donor `cleanWhatsappDigits`).
 * Strips non-digits and prepends country code `55` when absent.
 * @param {string | null | undefined} raw
 * @returns {string}
 */
function cleanWhatsappDigits(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  return digits.startsWith('55') && digits.length >= 12 ? digits : `55${digits}`;
}

/**
 * Computes a short quoted SHA-256 ETag for HTTP `If-None-Match` / `304 Not Modified`.
 * @param {string} payloadJson
 * @returns {string}
 */
function computeShortEtag(payloadJson) {
  const hash = crypto
    .createHash('sha256')
    .update(String(payloadJson || ''), 'utf8')
    .digest('hex')
    .slice(0, 16);
  return `"${hash}"`;
}

/**
 * Domain orchestrator for the public storefront & PME storefront settings:
 * - Validates slugs against `RESERVED_SLUGS` and regex
 * - Orchestrates storefront config and categories CRUD
 * - Maintains a bounded LRU RAM cache (max 100 stores, 512 KB cap) with short SHA-256 ETag
 * - Resolves effective WhatsApp destination (`whatsapp_override` -> connected Baileys session -> `phone`)
 * - Computes aggregated storefront dashboard metrics
 */
class StorefrontService {
  /**
   * @param {{
   *   dbManager?: import('../storage/DatabaseManager').DatabaseManager,
   *   storefrontRepository?: StorefrontRepository,
   *   catalogRepository?: CatalogRepository,
   *   partnerRepository?: PartnerRepository,
   *   storeHoursService?: StoreHoursService,
   *   mediaStorageService?: Record<string, any> | null,
   *   sessionManager?: { getConnectedPhoneForPartner?: (partnerId: string) => Promise<string | null> | string | null } | null,
   *   whatsappPhoneResolver?: ((partnerId: string) => Promise<string | null> | string | null) | null,
   *   publicBaseUrl?: string | null,
   *   maxCacheEntries?: number,
   *   maxSnapshotBytes?: number
   * }} deps
   */
  constructor(deps = {}) {
    if (!deps.storefrontRepository && !deps.dbManager) {
      throw new Error('StorefrontService requires storefrontRepository or dbManager');
    }

    this.dbManager = deps.dbManager || null;
    this.storefrontRepository =
      deps.storefrontRepository || new StorefrontRepository(deps.dbManager);
    this.catalogRepository =
      deps.catalogRepository || new CatalogRepository(deps.dbManager);
    this.partnerRepository =
      deps.partnerRepository || new PartnerRepository(deps.dbManager);
    this.storeHoursService = deps.storeHoursService || new StoreHoursService();
    this.mediaStorageService = deps.mediaStorageService || null;
    this.sessionManager = deps.sessionManager || null;
    this.whatsappPhoneResolver =
      typeof deps.whatsappPhoneResolver === 'function'
        ? deps.whatsappPhoneResolver
        : null;
    this.publicBaseUrl = deps.publicBaseUrl || null;

    this.maxCacheEntries =
      Number.isInteger(deps.maxCacheEntries) && deps.maxCacheEntries > 0
        ? deps.maxCacheEntries
        : DEFAULT_MAX_CACHE_ENTRIES;
    this.maxSnapshotBytes =
      Number.isInteger(deps.maxSnapshotBytes) && deps.maxSnapshotBytes > 0
        ? deps.maxSnapshotBytes
        : DEFAULT_MAX_SNAPSHOT_BYTES;

    /** @type {Map<string, { partnerId: string, slug: string, etag: string, payloadJson: string, payload: Record<string, any>, builtAt: number }>} */
    this._catalogCache = new Map();
  }

  /**
   * Resolves the canonical public base URL for storefront links.
   * @param {string} slug
   * @returns {string}
   */
  buildPublicUrl(slug) {
    const cleanSlug = String(slug || '').trim().toLowerCase();
    const base = String(
      this.publicBaseUrl ||
        process.env.PUBLIC_BASE_URL ||
        process.env.RENDER_EXTERNAL_URL ||
        `http://localhost:${process.env.PORT || 3000}`
    ).replace(/\/+$/, '');
    return `${base}/loja/${cleanSlug}`;
  }

  /**
   * Validates a storefront slug against regex and `RESERVED_SLUGS`.
   * @param {string} rawSlug
   * @returns {string}
   */
  validateSlug(rawSlug) {
    const normalized = String(rawSlug || '').trim().toLowerCase();
    if (
      !normalized ||
      normalized.length < 2 ||
      normalized.length > 64 ||
      !SLUG_RE.test(normalized) ||
      RESERVED_SLUGS.has(normalized)
    ) {
      throw new DomainError(
        'INVALID_SLUG',
        `Slug inválido ou reservado: "${rawSlug}". Use apenas letras minúsculas, números e hífens (2–64 caracteres).`,
        { slug: rawSlug },
        400
      );
    }
    return normalized;
  }

  /**
   * Resolves effective WhatsApp number for a storefront:
   * 1. `whatsapp_override` (manual override)
   * 2. Connected Baileys session (`sessionManager.getConnectedPhoneForPartner`)
   * 3. `phone` (fallback)
   * @param {string} partnerId
   * @param {Record<string, any> | null} [config]
   * @returns {Promise<{ whatsappDigits: string, source: 'override' | 'baileys_session' | 'phone_fallback' | 'none', connectedSessionPhone: string | null }>}
   */
  async resolveEffectiveWhatsapp(partnerId, config = null) {
    const cfg = config || this.storefrontRepository.findConfigByPartnerId(partnerId);
    let connectedSessionPhone = null;

    try {
      if (this.whatsappPhoneResolver) {
        const resolved = await Promise.resolve(this.whatsappPhoneResolver(partnerId));
        connectedSessionPhone = resolved ? cleanWhatsappDigits(resolved) : null;
      } else if (
        this.sessionManager &&
        typeof this.sessionManager.getConnectedPhoneForPartner === 'function'
      ) {
        const resolved = await Promise.resolve(
          this.sessionManager.getConnectedPhoneForPartner(partnerId)
        );
        connectedSessionPhone = resolved ? cleanWhatsappDigits(resolved) : null;
      }
    } catch {
      connectedSessionPhone = null;
    }

    const overrideDigits = cleanWhatsappDigits(cfg?.whatsapp_override);
    if (overrideDigits) {
      return {
        whatsappDigits: overrideDigits,
        source: 'override',
        connectedSessionPhone,
      };
    }

    if (connectedSessionPhone) {
      return {
        whatsappDigits: connectedSessionPhone,
        source: 'baileys_session',
        connectedSessionPhone,
      };
    }

    const phoneDigits = cleanWhatsappDigits(cfg?.phone);
    if (phoneDigits) {
      return {
        whatsappDigits: phoneDigits,
        source: 'phone_fallback',
        connectedSessionPhone,
      };
    }

    return {
      whatsappDigits: '',
      source: 'none',
      connectedSessionPhone,
    };
  }

  /**
   * Returns hydrated private storefront configuration for PME admin panel.
   * Ensures a config row exists idempotently.
   * @param {string} partnerId
   */
  async getConfig(partnerId) {
    if (!partnerId) {
      throw new DomainError('VALIDATION_ERROR', 'partnerId é obrigatório.');
    }
    const partner = this.partnerRepository.findById(partnerId);
    if (!partner) {
      throw new DomainError(
        'PARTNER_NOT_FOUND',
        `Parceiro "${partnerId}" não encontrado.`,
        { partnerId },
        404
      );
    }

    const config = this.storefrontRepository.ensureConfig(partnerId, {
      title: partner.display_name,
    });
    const storeHours = this.storeHoursService.evaluateNow(partner, config);
    const whatsapp = await this.resolveEffectiveWhatsapp(partnerId, config);

    return {
      ...config,
      publicUrl: this.buildPublicUrl(config.slug),
      storeHours,
      effectiveWhatsapp: whatsapp.whatsappDigits || null,
      whatsappSource: whatsapp.source,
      connectedSessionPhone: whatsapp.connectedSessionPhone,
    };
  }

  /**
   * Updates storefront configuration for a partner and invalidates RAM cache immediately.
   * @param {string} partnerId
   * @param {Record<string, any>} patch
   */
  async updateConfig(partnerId, patch = {}) {
    if (!partnerId) {
      throw new DomainError('VALIDATION_ERROR', 'partnerId é obrigatório.');
    }

    const normalizedPatch = { ...patch };

    if (normalizedPatch.slug !== undefined) {
      normalizedPatch.slug = this.validateSlug(normalizedPatch.slug);
    }

    for (const colorKey of ['colorPrimary', 'color_primary', 'colorAccent', 'color_accent']) {
      if (normalizedPatch[colorKey] !== undefined && normalizedPatch[colorKey] !== null) {
        const val = String(normalizedPatch[colorKey]).trim();
        if (val && !HEX_COLOR_RE.test(val)) {
          throw new DomainError(
            'VALIDATION_ERROR',
            `Cor inválida para ${colorKey}: "${val}". Use formato hexadecimal #RRGGBB.`,
            { field: colorKey, value: val },
            400
          );
        }
      }
    }

    if (normalizedPatch.coverUrl !== undefined || normalizedPatch.cover_url !== undefined) {
      const rawCover =
        normalizedPatch.coverUrl !== undefined
          ? normalizedPatch.coverUrl
          : normalizedPatch.cover_url;
      normalizedPatch.coverUrl = validateTenantMediaOrHttpUrl(
        rawCover,
        partnerId,
        this.partnerRepository
      );
      delete normalizedPatch.cover_url;
    }

    if (normalizedPatch.logoUrl !== undefined || normalizedPatch.logo_url !== undefined) {
      const rawLogo =
        normalizedPatch.logoUrl !== undefined
          ? normalizedPatch.logoUrl
          : normalizedPatch.logo_url;
      normalizedPatch.logoUrl = validateTenantMediaOrHttpUrl(
        rawLogo,
        partnerId,
        this.partnerRepository
      );
      delete normalizedPatch.logo_url;
    }

    const rawMaxInst =
      normalizedPatch.max_credit_installments ?? normalizedPatch.maxCreditInstallments;
    if (rawMaxInst !== undefined) {
      const parsed = Number(rawMaxInst);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 24) {
        throw new DomainError(
          'VALIDATION_ERROR',
          `max_credit_installments deve ser um inteiro entre 1 e 24, recebido: ${rawMaxInst}.`,
          { maxCreditInstallments: rawMaxInst },
          400
        );
      }
    }

    if (normalizedPatch.noticeEnabled !== undefined || normalizedPatch.notice_enabled !== undefined) {
      normalizedPatch.noticeEnabled =
        normalizedPatch.noticeEnabled !== undefined
          ? normalizedPatch.noticeEnabled
          : normalizedPatch.notice_enabled;
      delete normalizedPatch.notice_enabled;
    }
    if (normalizedPatch.noticeTitle !== undefined || normalizedPatch.notice_title !== undefined) {
      normalizedPatch.noticeTitle =
        normalizedPatch.noticeTitle !== undefined
          ? normalizedPatch.noticeTitle
          : normalizedPatch.notice_title;
      delete normalizedPatch.notice_title;
    }
    if (normalizedPatch.noticeMessage !== undefined || normalizedPatch.notice_message !== undefined) {
      normalizedPatch.noticeMessage =
        normalizedPatch.noticeMessage !== undefined
          ? normalizedPatch.noticeMessage
          : normalizedPatch.notice_message;
      delete normalizedPatch.notice_message;
    }
    if (normalizedPatch.noticeStyle !== undefined || normalizedPatch.notice_style !== undefined) {
      normalizedPatch.noticeStyle =
        normalizedPatch.noticeStyle !== undefined
          ? normalizedPatch.noticeStyle
          : normalizedPatch.notice_style;
      delete normalizedPatch.notice_style;
    }

    try {
      this.storefrontRepository.upsertConfig(partnerId, normalizedPatch);
    } catch (err) {
      if (err instanceof DomainError) throw err;
      if (err && (err.code === 'INVALID_SLUG' || err.code === 'SLUG_ALREADY_TAKEN' || err.code === 'VALIDATION_ERROR')) {
        throw new DomainError(
          err.code,
          err.message,
          err.details || {},
          err.statusCode || 400
        );
      }
      throw err;
    }

    this.invalidatePartnerCache(partnerId);
    return this.getConfig(partnerId);
  }

  /**
   * Lists structured categories for a partner.
   * @param {string} partnerId
   * @param {{ activeOnly?: boolean }} [options]
   */
  listCategories(partnerId, options = {}) {
    if (!partnerId) {
      throw new DomainError('VALIDATION_ERROR', 'partnerId é obrigatório.');
    }
    return this.storefrontRepository.listCategories(partnerId, options);
  }

  /**
   * Creates a category for `partnerId` and invalidates storefront cache.
   * @param {string} partnerId
   * @param {Record<string, any>} data
   */
  createCategory(partnerId, data = {}) {
    if (!partnerId) {
      throw new DomainError('VALIDATION_ERROR', 'partnerId é obrigatório.');
    }
    try {
      const created = this.storefrontRepository.createCategory(partnerId, data);
      this.invalidatePartnerCache(partnerId);
      return created;
    } catch (err) {
      if (err instanceof DomainError) throw err;
      if (err && err.code === 'VALIDATION_ERROR') {
        throw new DomainError(err.code, err.message, err.details || {}, err.statusCode || 400);
      }
      throw err;
    }
  }

  /**
   * Updates a category scoped to `partnerId` and invalidates storefront cache.
   * @param {string} partnerId
   * @param {string} categoryId
   * @param {Record<string, any>} patch
   */
  updateCategory(partnerId, categoryId, patch = {}) {
    if (!partnerId || !categoryId) {
      throw new DomainError('VALIDATION_ERROR', 'partnerId e categoryId são obrigatórios.');
    }
    try {
      const updated = this.storefrontRepository.updateCategory(
        categoryId,
        partnerId,
        patch
      );
      if (!updated) {
        throw new DomainError(
          'CATEGORY_NOT_FOUND',
          `Categoria "${categoryId}" não encontrada para este parceiro.`,
          { partnerId, categoryId },
          404
        );
      }
      this.invalidatePartnerCache(partnerId);
      return updated;
    } catch (err) {
      if (err instanceof DomainError) throw err;
      if (err && err.code === 'VALIDATION_ERROR') {
        throw new DomainError(err.code, err.message, err.details || {}, err.statusCode || 400);
      }
      throw err;
    }
  }

  /**
   * Deletes a category scoped to `partnerId` (nullifying catalog_items.category_id atomically)
   * and invalidates storefront cache.
   * @param {string} partnerId
   * @param {string} categoryId
   */
  deleteCategory(partnerId, categoryId) {
    if (!partnerId || !categoryId) {
      throw new DomainError('VALIDATION_ERROR', 'partnerId e categoryId são obrigatórios.');
    }
    const deleted = this.storefrontRepository.deleteCategory(categoryId, partnerId);
    if (!deleted) {
      throw new DomainError(
        'CATEGORY_NOT_FOUND',
        `Categoria "${categoryId}" não encontrada para este parceiro.`,
        { partnerId, categoryId },
        404
      );
    }
    this.invalidatePartnerCache(partnerId);
    return { ok: true, deleted: true, categoryId };
  }

  /**
   * Returns sanitized public storefront config by slug (NEVER exposes private fields:
   * `pix_key`, `owner_jid`, `email`, `password_hash`, `stock_quantity`).
   * Returns `null` when storefront does not exist or is unpublished (`published !== 1`).
   * @param {string} slug
   */
  async getPublicConfigBySlug(slug) {
    const config = this.storefrontRepository.findConfigBySlug(slug);
    if (!config || Number(config.published) !== 1) {
      return null;
    }

    const partner = this.partnerRepository.findById(config.partner_id);
    const storeHours = this.storeHoursService.evaluateNow(partner, config);
    const whatsapp = await this.resolveEffectiveWhatsapp(config.partner_id, config);

    const maxCreditInstallments = Number(config.max_credit_installments ?? 1);
    const hasPixConfigured = Boolean(config.pix_key);

    return {
      slug: config.slug,
      title: config.title || partner?.display_name || 'Loja',
      subtitle: config.subtitle || '',
      heroText: config.hero_text || '',
      footerText: config.footer_text || '',
      storeEmoji: config.store_emoji || '🛍️',
      whatsapp: whatsapp.whatsappDigits,
      phone: config.phone || '',
      contactInfo: config.contact_info || '',
      coverUrl: config.cover_url || null,
      logoUrl: config.logo_url || null,
      colorPrimary: config.color_primary || '#4a2511',
      colorAccent: config.color_accent || '#d97706',
      maxCreditInstallments,
      hasPixConfigured,
      paymentInfo: {
        hasPixConfigured,
        maxCreditInstallments,
        acceptsCash: true,
        acceptsDebitCard: true,
        acceptsCreditCard: true,
        acceptsHybrid: true,
      },
      publicUrl: this.buildPublicUrl(config.slug),
      storeHours,
      noticeEnabled: Number(config.notice_enabled) === 1,
      noticeTitle: config.notice_title || null,
      noticeMessage: config.notice_message || null,
      noticeStyle: config.notice_style || 'INFO',
    };
  }

  /**
   * Returns cached public catalog snapshot with short SHA-256 ETag (LRU cap 100 stores).
   * Returns `null` when storefront does not exist or is unpublished (`published !== 1`).
   * Strictly excludes internal/private fields (`stock_quantity`, `track_stock`, `pix_key`, etc.).
   * @param {string} slug
   */
  getPublicCatalogBySlug(slug) {
    const config = this.storefrontRepository.findConfigBySlug(slug);
    if (!config || Number(config.published) !== 1) {
      return null;
    }

    const partnerId = config.partner_id;
    const cached = this._catalogCache.get(partnerId);
    if (cached && cached.slug === config.slug) {
      // LRU refresh: move to most-recently-used position
      this._catalogCache.delete(partnerId);
      this._catalogCache.set(partnerId, cached);
      return { ...cached, cacheHit: true };
    }

    const categories = this.storefrontRepository
      .listCategories(partnerId, { activeOnly: true })
      .map((c) => ({
        id: c.id,
        name: c.name,
        slug: c.slug,
        description: c.description || '',
        sortOrder: Number(c.sort_order ?? 0),
      }));

    const rawItems = this.catalogRepository.listByPartner(partnerId, {
      includeInactive: false,
    });

    let hasProducts = false;
    let hasServices = false;

    const items = rawItems.map((it) => {
      const itemType = String(it.item_type || 'PRODUCT').toUpperCase();
      if (itemType === 'PRODUCT') hasProducts = true;
      else if (itemType === 'SERVICE') hasServices = true;

      return {
        id: it.id,
        shortCode: it.short_code || null,
        itemType,
        name: it.name,
        description: it.description || '',
        sku: it.sku || null,
        brand: it.brand || null,
        categoryId: it.category_id || null,
        categoryName: it.category_name || null,
        photoUrl: it.photo_url || null,
        priceCents: Number(it.price_cents),
        promoPriceCents:
          it.promo_price_cents !== null && it.promo_price_cents !== undefined
            ? Number(it.promo_price_cents)
            : null,
        effectivePriceCents: Number(it.effective_price_cents ?? it.price_cents),
        durationMinutes: Number(it.duration_minutes ?? 30),
        isSoldOut: Boolean(it.is_sold_out),
      };
    });

    const payload = {
      slug: config.slug,
      categories,
      items,
      hasProducts,
      hasServices,
      totalItems: items.length,
    };

    const payloadJson = JSON.stringify(payload);
    const etag = computeShortEtag(payloadJson);
    const entry = {
      partnerId,
      slug: config.slug,
      etag,
      payloadJson,
      payload,
      builtAt: Date.now(),
    };

    if (Buffer.byteLength(payloadJson, 'utf8') <= this.maxSnapshotBytes) {
      if (this._catalogCache.has(partnerId)) {
        this._catalogCache.delete(partnerId);
      }
      while (this._catalogCache.size >= this.maxCacheEntries) {
        const oldestKey = this._catalogCache.keys().next().value;
        this._catalogCache.delete(oldestKey);
      }
      this._catalogCache.set(partnerId, entry);
    }

    return { ...entry, cacheHit: false };
  }

  /**
   * Immediately invalidates the RAM catalog cache for `partnerId`.
   * @param {string} partnerId
   */
  invalidatePartnerCache(partnerId) {
    if (!partnerId) return false;
    return this._catalogCache.delete(partnerId);
  }

  /**
   * Clears the entire RAM catalog cache (safe for LifecycleManager shutdown).
   */
  clearCache() {
    this._catalogCache.clear();
  }

  /**
   * Returns cache occupancy diagnostics.
   */
  getCacheStats() {
    return {
      size: this._catalogCache.size,
      maxEntries: this.maxCacheEntries,
      maxSnapshotBytes: this.maxSnapshotBytes,
    };
  }

  /**
   * Returns aggregated storefront dashboard metrics and live store status for `partnerId`.
   * @param {string} partnerId
   * @param {{ dateFrom?: string | null, dateTo?: string | null }} [options]
   */
  async getDashboard(partnerId, options = {}) {
    if (!partnerId) {
      throw new DomainError('VALIDATION_ERROR', 'partnerId é obrigatório.');
    }

    const partner = this.partnerRepository.findById(partnerId);
    if (!partner) {
      throw new DomainError(
        'PARTNER_NOT_FOUND',
        `Parceiro "${partnerId}" não encontrado.`,
        { partnerId },
        404
      );
    }

    const config = this.storefrontRepository.ensureConfig(partnerId, {
      title: partner.display_name,
    });
    const storeHours = this.storeHoursService.evaluateNow(partner, config);
    const whatsapp = await this.resolveEffectiveWhatsapp(partnerId, config);
    const metrics = this.storefrontRepository.getStorefrontMetrics(partnerId, options);
    const categories = this.storefrontRepository.listCategories(partnerId);
    const activeItems = this.catalogRepository.listByPartner(partnerId, {
      includeInactive: false,
    });

    let productsCount = 0;
    let servicesCount = 0;
    let soldOutCount = 0;
    for (const item of activeItems) {
      if (item.item_type === 'SERVICE') servicesCount += 1;
      else productsCount += 1;
      if (item.is_sold_out) soldOutCount += 1;
    }

    return {
      partnerId,
      slug: config.slug,
      published: Number(config.published) === 1,
      publicUrl: this.buildPublicUrl(config.slug),
      storeHours,
      whatsapp: {
        effectiveDigits: whatsapp.whatsappDigits || null,
        source: whatsapp.source,
        connectedSessionPhone: whatsapp.connectedSessionPhone,
        override: config.whatsapp_override || null,
      },
      catalogSummary: {
        totalItems: activeItems.length,
        productsCount,
        servicesCount,
        soldOutCount,
        categoriesCount: categories.length,
      },
      metrics,
    };
  }
}

StorefrontService.RESERVED_SLUGS = RESERVED_SLUGS;
StorefrontService.SLUG_RE = SLUG_RE;
StorefrontService.cleanWhatsappDigits = cleanWhatsappDigits;
StorefrontService.computeShortEtag = computeShortEtag;
StorefrontService.slugify = slugify;

module.exports = {
  StorefrontService,
  RESERVED_SLUGS,
  SLUG_RE,
  cleanWhatsappDigits,
  computeShortEtag,
  slugify,
};
