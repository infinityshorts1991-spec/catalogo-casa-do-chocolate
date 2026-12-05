'use strict';

const crypto = require('node:crypto');
const { DatabaseManager } = require('../DatabaseManager');

const RESERVED_SLUGS = new Set([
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

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const VALID_PIX_KEY_TYPES = new Set(['CPF', 'CNPJ', 'EMAIL', 'PHONE', 'EVP']);
const VALID_NOTICE_STYLES = new Set(['INFO', 'HIGHLIGHT', 'WARNING']);

function createRepoError(code, message, statusCode = 400, details = {}) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  err.details = details;
  return err;
}

/**
 * Sanitizes arbitrary text into an ASCII lowercase slug.
 * @param {string} text
 * @param {string} [fallback='']
 * @returns {string}
 */
function slugify(text, fallback = '') {
  const cleaned = String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || fallback;
}

function hydrateConfig(row) {
  const plain = DatabaseManager.toPlain(row);
  if (!plain) return null;
  return {
    ...plain,
    published: Number(plain.published ?? 0),
    max_credit_installments: Number(plain.max_credit_installments ?? 1),
    manual_closed_override: Number(plain.manual_closed_override ?? 0),
    notice_enabled: Number(plain.notice_enabled ?? 0),
    notice_title: plain.notice_title || null,
    notice_message: plain.notice_message || null,
    notice_style: VALID_NOTICE_STYLES.has(plain.notice_style) ? plain.notice_style : 'INFO',
  };
}

function hydrateCategory(row) {
  const plain = DatabaseManager.toPlain(row);
  if (!plain) return null;
  return {
    ...plain,
    sort_order: Number(plain.sort_order ?? 0),
    active: Number(plain.active ?? 1),
  };
}

/**
 * Repository for storefront configuration (`storefront_configs`),
 * structured catalog categories (`storefront_categories`), aggregated
 * storefront metrics over `orders`, and referenced media URL hygiene.
 */
class StorefrontRepository {
  /**
   * Accepts either `DatabaseManager` / `DatabaseSync` directly or `{ dbManager }`.
   * @param {DatabaseManager | import('node:sqlite').DatabaseSync | { dbManager: DatabaseManager }} dbOrManager
   */
  constructor(dbOrManager) {
    if (
      dbOrManager &&
      typeof dbOrManager === 'object' &&
      'dbManager' in dbOrManager &&
      typeof dbOrManager.getDb !== 'function'
    ) {
      this.dbOrManager = dbOrManager.dbManager;
    } else {
      this.dbOrManager = dbOrManager;
    }
  }

  /**
   * @private
   */
  _db() {
    return DatabaseManager.resolveDb(this.dbOrManager);
  }

  /**
   * Allocates a unique, non-reserved slug inside an active DB connection.
   * @param {import('node:sqlite').DatabaseSync} db
   * @param {string} desiredText
   * @param {string} partnerId
   * @returns {string}
   * @private
   */
  _allocateUniqueStoreSlug(db, desiredText, partnerId) {
    let base = slugify(desiredText).slice(0, 48).replace(/-+$/g, '');
    if (!base || base.length < 2 || RESERVED_SLUGS.has(base)) {
      const shortHash = crypto
        .createHash('sha256')
        .update(String(partnerId))
        .digest('hex')
        .slice(0, 6);
      base = base && !RESERVED_SLUGS.has(base) ? `${base}-${shortHash}` : `loja-${shortHash}`;
    }

    let candidate = base;
    let counter = 2;
    const checkStmt = db.prepare(
      'SELECT partner_id FROM storefront_configs WHERE LOWER(slug) = LOWER(?) LIMIT 1'
    );

    while (RESERVED_SLUGS.has(candidate) || checkStmt.get(candidate)) {
      const suffix = `-${counter}`;
      candidate = `${base.slice(0, 60 - suffix.length)}${suffix}`;
      counter += 1;
    }

    return candidate;
  }

  /**
   * Ensures a partner has a row in `storefront_configs` (idempotent).
   * @param {string} partnerId
   * @param {Record<string, unknown>} [defaults]
   */
  ensureConfig(partnerId, defaults = {}) {
    if (!partnerId) {
      throw new Error('StorefrontRepository.ensureConfig requires partnerId');
    }

    return DatabaseManager.runInTransaction(this.dbOrManager, (db) => {
      const existing = db
        .prepare('SELECT * FROM storefront_configs WHERE partner_id = ?')
        .get(partnerId);
      if (existing) {
        return hydrateConfig(existing);
      }

      const partnerRow = db
        .prepare('SELECT id, display_name FROM partners WHERE id = ?')
        .get(partnerId);
      const title =
        String(defaults.title ?? partnerRow?.display_name ?? 'Minha Loja').trim() ||
        'Minha Loja';
      const preferredSlug = defaults.slug ? String(defaults.slug).trim().toLowerCase() : title;
      const slug = this._allocateUniqueStoreSlug(db, preferredSlug, partnerId);
      const published = defaults.published !== undefined ? Number(Boolean(defaults.published)) : 0;

      const rawDefaultPixHolder =
        defaults.pix_holder_name ?? defaults.pixHolderName ?? null;
      const defaultPixHolder =
        rawDefaultPixHolder !== null &&
        rawDefaultPixHolder !== undefined &&
        String(rawDefaultPixHolder).trim() !== ''
          ? String(rawDefaultPixHolder).trim()
          : null;

      const defaultNoticeEnabled = Number(
        Boolean(defaults.notice_enabled ?? defaults.noticeEnabled ?? false)
      );
      const rawDefaultNoticeTitle =
        defaults.notice_title ?? defaults.noticeTitle ?? null;
      const cleanedDefaultNoticeTitle =
        rawDefaultNoticeTitle !== null && rawDefaultNoticeTitle !== undefined
          ? String(rawDefaultNoticeTitle).replace(/[\r\n]+/g, ' ').trim().slice(0, 120)
          : '';
      const defaultNoticeTitle = cleanedDefaultNoticeTitle !== '' ? cleanedDefaultNoticeTitle : null;

      const rawDefaultNoticeMessage =
        defaults.notice_message ?? defaults.noticeMessage ?? null;
      const cleanedDefaultNoticeMessage =
        rawDefaultNoticeMessage !== null && rawDefaultNoticeMessage !== undefined
          ? String(rawDefaultNoticeMessage).trim().slice(0, 600)
          : '';
      const defaultNoticeMessage =
        cleanedDefaultNoticeMessage !== '' ? cleanedDefaultNoticeMessage : null;

      const rawDefaultNoticeStyle =
        defaults.notice_style ?? defaults.noticeStyle ?? null;
      const normalizedDefaultNoticeStyle =
        rawDefaultNoticeStyle !== null && rawDefaultNoticeStyle !== undefined
          ? String(rawDefaultNoticeStyle).trim().toUpperCase()
          : 'INFO';
      const defaultNoticeStyle = VALID_NOTICE_STYLES.has(normalizedDefaultNoticeStyle)
        ? normalizedDefaultNoticeStyle
        : 'INFO';

      db.prepare(
        `INSERT INTO storefront_configs (
          partner_id, slug, published, title, subtitle, hero_text, footer_text,
          store_emoji, whatsapp_override, phone, contact_info, cover_url, logo_url,
          color_primary, color_accent, pix_key, pix_key_type, pix_holder_name,
          max_credit_installments, manual_closed_override, manual_closed_reason,
          notice_enabled, notice_title, notice_message, notice_style
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        partnerId,
        slug,
        published,
        title,
        String(defaults.subtitle ?? ''),
        String(defaults.hero_text ?? defaults.heroText ?? ''),
        String(defaults.footer_text ?? defaults.footerText ?? ''),
        String(defaults.store_emoji ?? defaults.storeEmoji ?? '🛍️'),
        defaults.whatsapp_override ?? defaults.whatsappOverride ?? null,
        String(defaults.phone ?? ''),
        String(defaults.contact_info ?? defaults.contactInfo ?? ''),
        defaults.cover_url ?? defaults.coverUrl ?? null,
        defaults.logo_url ?? defaults.logoUrl ?? null,
        String(defaults.color_primary ?? defaults.colorPrimary ?? '#4a2511'),
        String(defaults.color_accent ?? defaults.colorAccent ?? '#d97706'),
        defaults.pix_key ?? defaults.pixKey ?? null,
        defaults.pix_key_type ?? defaults.pixKeyType ?? null,
        defaultPixHolder,
        Number(defaults.max_credit_installments ?? defaults.maxCreditInstallments ?? 1),
        Number(Boolean(defaults.manual_closed_override ?? defaults.manualClosedOverride ?? false)),
        defaults.manual_closed_reason ?? defaults.manualClosedReason ?? null,
        defaultNoticeEnabled,
        defaultNoticeTitle,
        defaultNoticeMessage,
        defaultNoticeStyle
      );

      return hydrateConfig(
        db.prepare('SELECT * FROM storefront_configs WHERE partner_id = ?').get(partnerId)
      );
    });
  }

  /**
   * Finds storefront configuration by partnerId.
   * @param {string} partnerId
   */
  findConfigByPartnerId(partnerId) {
    if (!partnerId) return null;
    const row = this._db()
      .prepare('SELECT * FROM storefront_configs WHERE partner_id = ?')
      .get(partnerId);
    return hydrateConfig(row);
  }

  /**
   * Public lookup by normalized lowercase slug.
   * @param {string} slug
   */
  findConfigBySlug(slug) {
    const normalized = String(slug || '').trim().toLowerCase();
    if (!normalized) return null;
    const row = this._db()
      .prepare('SELECT * FROM storefront_configs WHERE LOWER(slug) = ?')
      .get(normalized);
    return hydrateConfig(row);
  }

  /**
   * Checks whether a slug is valid, not reserved, and available for use.
   * @param {string} slug
   * @param {string | null} [excludePartnerId=null]
   * @returns {boolean}
   */
  isSlugAvailable(slug, excludePartnerId = null) {
    const normalized = String(slug || '').trim().toLowerCase();
    if (!normalized || normalized.length < 2 || normalized.length > 64) {
      return false;
    }
    if (!SLUG_RE.test(normalized) || RESERVED_SLUGS.has(normalized)) {
      return false;
    }
    const row = excludePartnerId
      ? this._db()
          .prepare(
            'SELECT partner_id FROM storefront_configs WHERE LOWER(slug) = ? AND partner_id != ? LIMIT 1'
          )
          .get(normalized, excludePartnerId)
      : this._db()
          .prepare('SELECT partner_id FROM storefront_configs WHERE LOWER(slug) = ? LIMIT 1')
          .get(normalized);
    return !row;
  }

  /**
   * Updates (or inserts) storefront configuration for `partnerId`.
   * Validates slug format, reserved words (`400 INVALID_SLUG`), and uniqueness (`409 SLUG_ALREADY_TAKEN`).
   * @param {string} partnerId
   * @param {Record<string, unknown>} patch
   */
  upsertConfig(partnerId, patch = {}) {
    if (!partnerId) {
      throw new Error('StorefrontRepository.upsertConfig requires partnerId');
    }

    return DatabaseManager.runInTransaction(this.dbOrManager, (db) => {
      let existing = hydrateConfig(
        db.prepare('SELECT * FROM storefront_configs WHERE partner_id = ?').get(partnerId)
      );
      if (!existing) {
        existing = this.ensureConfig(partnerId, {
          title: patch.title,
        });
      }

      let nextSlug = existing.slug;
      if (patch.slug !== undefined) {
        const normalizedSlug = String(patch.slug || '').trim().toLowerCase();
        if (
          !normalizedSlug ||
          normalizedSlug.length < 2 ||
          normalizedSlug.length > 64 ||
          !SLUG_RE.test(normalizedSlug) ||
          RESERVED_SLUGS.has(normalizedSlug)
        ) {
          throw createRepoError(
            'INVALID_SLUG',
            `Slug inválido ou reservado: "${patch.slug}". Use apenas letras minúsculas, números e hífens (2–64 caracteres).`,
            400,
            { slug: patch.slug }
          );
        }

        const collision = db
          .prepare(
            'SELECT partner_id FROM storefront_configs WHERE LOWER(slug) = ? AND partner_id != ? LIMIT 1'
          )
          .get(normalizedSlug, partnerId);
        if (collision) {
          throw createRepoError(
            'SLUG_ALREADY_TAKEN',
            `O slug "${normalizedSlug}" já está em uso por outro estabelecimento.`,
            409,
            { slug: normalizedSlug }
          );
        }
        nextSlug = normalizedSlug;
      }

      const published =
        patch.published !== undefined ? Number(Boolean(patch.published)) : existing.published;
      const title =
        patch.title !== undefined
          ? String(patch.title ?? '').trim() || existing.title
          : existing.title;
      const subtitle =
        patch.subtitle !== undefined ? String(patch.subtitle ?? '') : existing.subtitle;
      const heroText =
        patch.hero_text !== undefined || patch.heroText !== undefined
          ? String(patch.hero_text ?? patch.heroText ?? '')
          : existing.hero_text;
      const footerText =
        patch.footer_text !== undefined || patch.footerText !== undefined
          ? String(patch.footer_text ?? patch.footerText ?? '')
          : existing.footer_text;
      const storeEmoji =
        patch.store_emoji !== undefined || patch.storeEmoji !== undefined
          ? String(patch.store_emoji ?? patch.storeEmoji ?? '🛍️').trim() || '🛍️'
          : existing.store_emoji;
      const whatsappOverride =
        patch.whatsapp_override !== undefined || patch.whatsappOverride !== undefined
          ? (patch.whatsapp_override ?? patch.whatsappOverride) || null
          : existing.whatsapp_override;
      const phone = patch.phone !== undefined ? String(patch.phone ?? '') : existing.phone;
      const contactInfo =
        patch.contact_info !== undefined || patch.contactInfo !== undefined
          ? String(patch.contact_info ?? patch.contactInfo ?? '')
          : existing.contact_info;
      const coverUrl =
        patch.cover_url !== undefined || patch.coverUrl !== undefined
          ? (patch.cover_url ?? patch.coverUrl) || null
          : existing.cover_url;
      const logoUrl =
        patch.logo_url !== undefined || patch.logoUrl !== undefined
          ? (patch.logo_url ?? patch.logoUrl) || null
          : existing.logo_url;
      const colorPrimary =
        patch.color_primary !== undefined || patch.colorPrimary !== undefined
          ? String(patch.color_primary ?? patch.colorPrimary ?? '#4a2511').trim() || '#4a2511'
          : existing.color_primary;
      const colorAccent =
        patch.color_accent !== undefined || patch.colorAccent !== undefined
          ? String(patch.color_accent ?? patch.colorAccent ?? '#d97706').trim() || '#d97706'
          : existing.color_accent;

      const rawPixKey =
        patch.pix_key !== undefined || patch.pixKey !== undefined
          ? patch.pix_key ?? patch.pixKey
          : existing.pix_key;
      const pixKey =
        rawPixKey !== null && rawPixKey !== undefined && String(rawPixKey).trim() !== ''
          ? String(rawPixKey).trim()
          : null;

      let pixKeyType =
        patch.pix_key_type !== undefined || patch.pixKeyType !== undefined
          ? patch.pix_key_type ?? patch.pixKeyType
          : existing.pix_key_type;
      if (pixKeyType !== null && pixKeyType !== undefined && String(pixKeyType).trim() !== '') {
        pixKeyType = String(pixKeyType).trim().toUpperCase();
        if (!VALID_PIX_KEY_TYPES.has(pixKeyType)) {
          throw createRepoError(
            'VALIDATION_ERROR',
            `pix_key_type inválido: "${pixKeyType}". Esperado CPF, CNPJ, EMAIL, PHONE ou EVP.`,
            400,
            { pixKeyType }
          );
        }
      } else {
        pixKeyType = null;
      }

      const rawPixHolderName =
        patch.pix_holder_name !== undefined || patch.pixHolderName !== undefined
          ? patch.pix_holder_name ?? patch.pixHolderName
          : existing.pix_holder_name;
      const pixHolderName =
        rawPixHolderName !== null &&
        rawPixHolderName !== undefined &&
        String(rawPixHolderName).trim() !== ''
          ? String(rawPixHolderName).trim()
          : null;

      const rawMaxInstallments =
        patch.max_credit_installments !== undefined || patch.maxCreditInstallments !== undefined
          ? patch.max_credit_installments ?? patch.maxCreditInstallments
          : existing.max_credit_installments;
      const maxCreditInstallments = Number(rawMaxInstallments);
      if (
        !Number.isInteger(maxCreditInstallments) ||
        maxCreditInstallments < 1 ||
        maxCreditInstallments > 24
      ) {
        throw createRepoError(
          'VALIDATION_ERROR',
          `max_credit_installments deve ser um inteiro entre 1 e 24, recebido: ${rawMaxInstallments}.`,
          400,
          { maxCreditInstallments: rawMaxInstallments }
        );
      }

      const manualClosedOverride =
        patch.manual_closed_override !== undefined || patch.manualClosedOverride !== undefined
          ? Number(Boolean(patch.manual_closed_override ?? patch.manualClosedOverride))
          : existing.manual_closed_override;
      const rawClosedReason =
        patch.manual_closed_reason !== undefined || patch.manualClosedReason !== undefined
          ? patch.manual_closed_reason ?? patch.manualClosedReason
          : existing.manual_closed_reason;
      const manualClosedReason =
        rawClosedReason !== null &&
        rawClosedReason !== undefined &&
        String(rawClosedReason).trim() !== ''
          ? String(rawClosedReason).trim()
          : null;

      const noticeEnabled =
        patch.notice_enabled !== undefined || patch.noticeEnabled !== undefined
          ? Number(
              Boolean(
                patch.notice_enabled !== undefined ? patch.notice_enabled : patch.noticeEnabled
              )
            )
          : existing.notice_enabled;

      let noticeTitle = existing.notice_title ?? null;
      if (patch.notice_title !== undefined || patch.noticeTitle !== undefined) {
        const rawNoticeTitle =
          patch.notice_title !== undefined ? patch.notice_title : patch.noticeTitle;
        const cleanedTitle =
          rawNoticeTitle !== null && rawNoticeTitle !== undefined
            ? String(rawNoticeTitle).replace(/[\r\n]+/g, ' ').trim().slice(0, 120)
            : '';
        noticeTitle = cleanedTitle !== '' ? cleanedTitle : null;
      }

      let noticeMessage = existing.notice_message ?? null;
      if (patch.notice_message !== undefined || patch.noticeMessage !== undefined) {
        const rawNoticeMessage =
          patch.notice_message !== undefined ? patch.notice_message : patch.noticeMessage;
        const cleanedMessage =
          rawNoticeMessage !== null && rawNoticeMessage !== undefined
            ? String(rawNoticeMessage).trim().slice(0, 600)
            : '';
        noticeMessage = cleanedMessage !== '' ? cleanedMessage : null;
      }

      let noticeStyle = existing.notice_style || 'INFO';
      if (patch.notice_style !== undefined || patch.noticeStyle !== undefined) {
        const rawNoticeStyle =
          patch.notice_style !== undefined ? patch.notice_style : patch.noticeStyle;
        if (
          rawNoticeStyle === null ||
          rawNoticeStyle === undefined ||
          String(rawNoticeStyle).trim() === ''
        ) {
          noticeStyle = 'INFO';
        } else {
          const normalizedStyle = String(rawNoticeStyle).trim().toUpperCase();
          if (!VALID_NOTICE_STYLES.has(normalizedStyle)) {
            throw createRepoError(
              'VALIDATION_ERROR',
              `notice_style inválido: "${rawNoticeStyle}". Esperado INFO, HIGHLIGHT ou WARNING.`,
              400,
              { noticeStyle: rawNoticeStyle }
            );
          }
          noticeStyle = normalizedStyle;
        }
      }

      try {
        db.prepare(
          `UPDATE storefront_configs SET
            slug = ?,
            published = ?,
            title = ?,
            subtitle = ?,
            hero_text = ?,
            footer_text = ?,
            store_emoji = ?,
            whatsapp_override = ?,
            phone = ?,
            contact_info = ?,
            cover_url = ?,
            logo_url = ?,
            color_primary = ?,
            color_accent = ?,
            pix_key = ?,
            pix_key_type = ?,
            pix_holder_name = ?,
            max_credit_installments = ?,
            manual_closed_override = ?,
            manual_closed_reason = ?,
            notice_enabled = ?,
            notice_title = ?,
            notice_message = ?,
            notice_style = ?,
            updated_at = CURRENT_TIMESTAMP
          WHERE partner_id = ?`
        ).run(
          nextSlug,
          published,
          title,
          subtitle,
          heroText,
          footerText,
          storeEmoji,
          whatsappOverride,
          phone,
          contactInfo,
          coverUrl,
          logoUrl,
          colorPrimary,
          colorAccent,
          pixKey,
          pixKeyType,
          pixHolderName,
          maxCreditInstallments,
          manualClosedOverride,
          manualClosedReason,
          noticeEnabled,
          noticeTitle,
          noticeMessage,
          noticeStyle,
          partnerId
        );
      } catch (err) {
        if (err && err.code === 'ERR_SQLITE_ERROR' && /UNIQUE constraint failed/i.test(err.message)) {
          throw createRepoError(
            'SLUG_ALREADY_TAKEN',
            `O slug "${nextSlug}" já está em uso por outro estabelecimento.`,
            409,
            { slug: nextSlug }
          );
        }
        throw err;
      }

      return hydrateConfig(
        db.prepare('SELECT * FROM storefront_configs WHERE partner_id = ?').get(partnerId)
      );
    });
  }

  /**
   * Lists storefront categories for a partner ordered by sort_order ASC, name ASC.
   * @param {string} partnerId
   * @param {{ activeOnly?: boolean }} [options]
   */
  listCategories(partnerId, options = {}) {
    if (!partnerId) return [];
    const sql = options.activeOnly
      ? `SELECT * FROM storefront_categories
         WHERE partner_id = ? AND active = 1
         ORDER BY sort_order ASC, name ASC, id ASC`
      : `SELECT * FROM storefront_categories
         WHERE partner_id = ?
         ORDER BY sort_order ASC, name ASC, id ASC`;
    return this._db().prepare(sql).all(partnerId).map(hydrateCategory);
  }

  /**
   * Finds a category by id scoped by `partnerId`.
   * @param {string} id
   * @param {string | { partnerId?: string }} [options]
   */
  findCategoryById(id, options = {}) {
    const partnerId = DatabaseManager.extractPartnerId(options);
    const row = partnerId
      ? this._db()
          .prepare('SELECT * FROM storefront_categories WHERE id = ? AND partner_id = ?')
          .get(id, partnerId)
      : this._db().prepare('SELECT * FROM storefront_categories WHERE id = ?').get(id);
    return hydrateCategory(row);
  }

  /**
   * Creates a structured category scoped to `partnerId` with unique per-partner slug.
   * Preserves the Casa do Chocolate collision suffix `-${Date.now().toString(36)}`.
   * @param {string} partnerId
   * @param {Record<string, unknown>} data
   */
  createCategory(partnerId, data = {}) {
    if (!partnerId) {
      throw new Error('StorefrontRepository.createCategory requires partnerId');
    }
    const name = String(data.name ?? data.nome ?? '').trim();
    if (!name) {
      throw createRepoError('VALIDATION_ERROR', 'Nome da categoria é obrigatório.', 400);
    }

    const id = data.id || crypto.randomUUID();
    const description = String(data.description ?? data.descricao ?? '');
    const sortOrder = Math.floor(
      Number(data.sortOrder ?? data.sort_order ?? data.ordem ?? 0) || 0
    );
    const active =
      data.active !== undefined
        ? Number(Boolean(data.active))
        : data.ativo !== undefined
          ? Number(Boolean(data.ativo))
          : 1;

    return DatabaseManager.runInTransaction(this.dbOrManager, (db) => {
      const baseSlug = slugify(data.slug || name, 'item');
      let candidate = baseSlug;

      const existsStmt = db.prepare(
        'SELECT id FROM storefront_categories WHERE partner_id = ? AND slug = ? LIMIT 1'
      );
      if (existsStmt.get(partnerId, candidate)) {
        candidate = `${baseSlug}-${Date.now().toString(36)}`;
        let bump = 1;
        while (existsStmt.get(partnerId, candidate)) {
          candidate = `${baseSlug}-${Date.now().toString(36)}-${bump}`;
          bump += 1;
        }
      }

      db.prepare(
        `INSERT INTO storefront_categories (
          id, partner_id, name, slug, description, sort_order, active
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(id, partnerId, name, candidate, description, sortOrder, active);

      return hydrateCategory(
        db
          .prepare('SELECT * FROM storefront_categories WHERE id = ? AND partner_id = ?')
          .get(id, partnerId)
      );
    });
  }

  /**
   * Updates a category scoped by `partnerId`.
   * @param {string} id
   * @param {string | { partnerId?: string }} partnerIdOrOptions
   * @param {Record<string, unknown>} [patch]
   */
  updateCategory(id, partnerIdOrOptions, patch = {}) {
    const partnerId = DatabaseManager.extractPartnerId(partnerIdOrOptions);
    if (!partnerId) {
      throw new Error('StorefrontRepository.updateCategory requires partnerId');
    }

    return DatabaseManager.runInTransaction(this.dbOrManager, (db) => {
      const existing = hydrateCategory(
        db
          .prepare('SELECT * FROM storefront_categories WHERE id = ? AND partner_id = ?')
          .get(id, partnerId)
      );
      if (!existing) return null;

      const name =
        patch.name !== undefined || patch.nome !== undefined
          ? String(patch.name ?? patch.nome ?? '').trim()
          : existing.name;
      if (!name) {
        throw createRepoError('VALIDATION_ERROR', 'Nome da categoria não pode ser vazio.', 400);
      }

      const description =
        patch.description !== undefined || patch.descricao !== undefined
          ? String(patch.description ?? patch.descricao ?? '')
          : existing.description;
      const sortOrder =
        patch.sortOrder !== undefined ||
        patch.sort_order !== undefined ||
        patch.ordem !== undefined
          ? Math.floor(Number(patch.sortOrder ?? patch.sort_order ?? patch.ordem ?? 0) || 0)
          : existing.sort_order;
      const active =
        patch.active !== undefined
          ? Number(Boolean(patch.active))
          : patch.ativo !== undefined
            ? Number(Boolean(patch.ativo))
            : existing.active;

      let nextSlug = existing.slug;
      if (patch.slug !== undefined) {
        nextSlug = slugify(patch.slug, 'item');
      } else if (name !== existing.name) {
        nextSlug = slugify(name, 'item');
      }

      if (nextSlug !== existing.slug) {
        const collision = db
          .prepare(
            'SELECT id FROM storefront_categories WHERE partner_id = ? AND slug = ? AND id != ? LIMIT 1'
          )
          .get(partnerId, nextSlug, id);
        if (collision) {
          nextSlug = `${nextSlug}-${Date.now().toString(36)}`;
        }
      }

      db.prepare(
        `UPDATE storefront_categories
         SET name = ?, slug = ?, description = ?, sort_order = ?, active = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND partner_id = ?`
      ).run(name, nextSlug, description, sortOrder, active, id, partnerId);

      return hydrateCategory(
        db
          .prepare('SELECT * FROM storefront_categories WHERE id = ? AND partner_id = ?')
          .get(id, partnerId)
      );
    });
  }

  /**
   * Atomically nullifies `catalog_items.category_id` and deletes the category scoped to `partnerId`.
   * @param {string} id
   * @param {string | { partnerId?: string }} partnerIdOrOptions
   * @returns {boolean}
   */
  deleteCategory(id, partnerIdOrOptions) {
    const partnerId = DatabaseManager.extractPartnerId(partnerIdOrOptions);
    if (!partnerId) {
      throw new Error('StorefrontRepository.deleteCategory requires partnerId');
    }

    return DatabaseManager.runInTransaction(this.dbOrManager, (db) => {
      const existing = db
        .prepare('SELECT id FROM storefront_categories WHERE id = ? AND partner_id = ?')
        .get(id, partnerId);
      if (!existing) return false;

      db.prepare(
        'UPDATE catalog_items SET category_id = NULL, updated_at = CURRENT_TIMESTAMP WHERE partner_id = ? AND category_id = ?'
      ).run(partnerId, id);

      const info = db
        .prepare('DELETE FROM storefront_categories WHERE id = ? AND partner_id = ?')
        .run(id, partnerId);

      return info.changes > 0;
    });
  }

  /**
   * Computes aggregated storefront dashboard metrics purely from `orders`
   * (excluding CANCELLED orders) for a partner and optional date range.
   * @param {string} partnerId
   * @param {{ dateFrom?: string | null, dateTo?: string | null }} [options]
   */
  getStorefrontMetrics(partnerId, options = {}) {
    if (!partnerId) {
      throw new Error('StorefrontRepository.getStorefrontMetrics requires partnerId');
    }

    const clauses = ["partner_id = ?", "status != 'CANCELLED'"];
    const params = [partnerId];

    if (options.dateFrom) {
      const df = String(options.dateFrom).trim();
      if (df) {
        if (df.length === 10) {
          clauses.push('substr(created_at, 1, 10) >= ?');
        } else {
          clauses.push('created_at >= ?');
        }
        params.push(df);
      }
    }
    if (options.dateTo) {
      const dt = String(options.dateTo).trim();
      if (dt) {
        if (dt.length === 10) {
          clauses.push('substr(created_at, 1, 10) <= ?');
        } else {
          clauses.push('created_at <= ?');
        }
        params.push(dt);
      }
    }

    const rows = this._db()
      .prepare(
        `SELECT origin, total_cents, after_hours_flag, items_json, payment_splits_json, payment_method
         FROM orders
         WHERE ${clauses.join(' AND ')}`
      )
      .all(...params);

    const byOrigin = {
      STOREFRONT_DIRECT: { count: 0, revenueCents: 0 },
      WHATSAPP_ASSISTED_STOREFRONT: { count: 0, revenueCents: 0 },
      WHATSAPP_DIRECT: { count: 0, revenueCents: 0 },
      PANEL_MANUAL: { count: 0, revenueCents: 0 },
    };

    let totalOrders = 0;
    let totalRevenueCents = 0;
    let afterHoursCount = 0;
    let afterHoursRevenueCents = 0;

    /** @type {Map<string, { catalogItemId: string | null, name: string, qty: number, revenueCents: number }>} */
    const productStats = new Map();
    /** @type {Record<string, { count: number, amountCents: number }>} */
    const byPaymentMethod = {};

    for (const row of rows) {
      const origin = String(row.origin || 'WHATSAPP_DIRECT');
      const totalCents = Number(row.total_cents || 0);
      const afterHours = Number(row.after_hours_flag || 0) === 1;

      totalOrders += 1;
      totalRevenueCents += totalCents;

      if (!byOrigin[origin]) {
        byOrigin[origin] = { count: 0, revenueCents: 0 };
      }
      byOrigin[origin].count += 1;
      byOrigin[origin].revenueCents += totalCents;

      if (afterHours) {
        afterHoursCount += 1;
        afterHoursRevenueCents += totalCents;
      }

      const items = DatabaseManager.parseJson(row.items_json, []);
      if (Array.isArray(items)) {
        for (const item of items) {
          if (!item || typeof item !== 'object') continue;
          const itemId = item.catalog_item_id || null;
          const itemName = String(item.name || 'Item').trim() || 'Item';
          const key = itemId || `name:${itemName}`;
          const qty = Number(item.qty ?? 1) || 0;
          const sub = Number(item.subtotal_cents ?? 0) || 0;

          let stat = productStats.get(key);
          if (!stat) {
            stat = {
              catalogItemId: itemId,
              name: itemName,
              qty: 0,
              revenueCents: 0,
            };
            productStats.set(key, stat);
          }
          stat.qty += qty;
          stat.revenueCents += sub;
        }
      }

      const splits = DatabaseManager.parseJson(row.payment_splits_json, []);
      if (Array.isArray(splits) && splits.length > 0) {
        const seenMethods = new Set();
        for (const split of splits) {
          if (!split || typeof split !== 'object') continue;
          const method = String(split.method || 'OTHER').toUpperCase();
          const amount = Number(split.amount_cents || 0);
          if (!byPaymentMethod[method]) {
            byPaymentMethod[method] = { count: 0, amountCents: 0 };
          }
          if (!seenMethods.has(method)) {
            byPaymentMethod[method].count += 1;
            seenMethods.add(method);
          }
          byPaymentMethod[method].amountCents += amount;
        }
      } else {
        const method = String(row.payment_method || 'UNSPECIFIED').toUpperCase();
        if (!byPaymentMethod[method]) {
          byPaymentMethod[method] = { count: 0, amountCents: 0 };
        }
        byPaymentMethod[method].count += 1;
        byPaymentMethod[method].amountCents += totalCents;
      }
    }

    const topProducts = Array.from(productStats.values())
      .sort((a, b) => b.qty - a.qty || b.revenueCents - a.revenueCents)
      .slice(0, 5);

    const averageTicketCents =
      totalOrders > 0 ? Math.round(totalRevenueCents / totalOrders) : 0;

    return {
      partnerId,
      dateFrom: options.dateFrom || null,
      dateTo: options.dateTo || null,
      totalOrders,
      totalRevenueCents,
      averageTicketCents,
      afterHoursCount,
      afterHoursRevenueCents,
      byOrigin,
      byPaymentMethod,
      topProducts,
    };
  }

  /**
   * Returns a Set of all media URLs currently referenced by a partner
   * (`storefront_configs.{cover_url,logo_url}` and `catalog_items.photo_url`).
   * @param {string} partnerId
   * @returns {Set<string>}
   */
  listReferencedMediaUrls(partnerId) {
    const urls = new Set();
    if (!partnerId) return urls;

    const db = this._db();
    const cfg = db
      .prepare('SELECT cover_url, logo_url FROM storefront_configs WHERE partner_id = ?')
      .get(partnerId);
    if (cfg) {
      if (cfg.cover_url) urls.add(String(cfg.cover_url));
      if (cfg.logo_url) urls.add(String(cfg.logo_url));
    }

    const items = db
      .prepare(
        'SELECT photo_url FROM catalog_items WHERE partner_id = ? AND photo_url IS NOT NULL'
      )
      .all(partnerId);
    for (const row of items) {
      if (row.photo_url) urls.add(String(row.photo_url));
    }

    return urls;
  }
}

module.exports = {
  StorefrontRepository,
  RESERVED_SLUGS,
  slugify,
};
