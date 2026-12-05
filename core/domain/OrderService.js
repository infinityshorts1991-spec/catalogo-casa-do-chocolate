'use strict';

const { DatabaseManager } = require('../storage/DatabaseManager');
const { OrderRepository } = require('../storage/repositories/OrderRepository');
const { CatalogRepository } = require('../storage/repositories/CatalogRepository');
const { PartnerRepository } = require('../storage/repositories/PartnerRepository');
const { StorefrontRepository } = require('../storage/repositories/StorefrontRepository');
const { DomainError, formatPriceCents } = require('./RegionalNormalizer');
const { PaymentCalculator, normalizePaymentMethod } = require('./PaymentCalculator');
const { StoreHoursService } = require('./StoreHoursService');

const VALID_DELIVERY_TYPES = new Set(['DELIVERY', 'PICKUP']);

/**
 * Normalizes delivery type aliases into 'DELIVERY' | 'PICKUP' | null.
 * @param {unknown} raw
 * @returns {'DELIVERY' | 'PICKUP' | string | null}
 */
function normalizeDeliveryType(raw) {
  if (raw === null || raw === undefined) return null;
  const cleaned = String(raw)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toUpperCase();
  if (!cleaned) return null;
  if (cleaned === 'DELIVERY' || cleaned === 'ENTREGA' || cleaned === 'ENTREGAR') {
    return 'DELIVERY';
  }
  if (
    cleaned === 'PICKUP' ||
    cleaned === 'RETIRADA' ||
    cleaned === 'RETIRAR' ||
    cleaned === 'BALCAO' ||
    cleaned === 'LOJA'
  ) {
    return 'PICKUP';
  }
  return cleaned;
}

/**
 * Validates minimum street + number/reference requirement for DELIVERY addresses (Doc 02 Section 3.1).
 * @param {unknown} address
 * @returns {boolean}
 */
function isValidDeliveryAddress(address) {
  const clean = String(address || '').trim();
  if (clean.length < 8) return false;
  const hasNumberOrRef =
    /\d/.test(clean) ||
    /\b(?:s\/n|sem\s*n[uú]mero|km|bloco|lote|quadra|pr[oó]ximo|em\s+frente|esquina)\b/i.test(
      clean
    );
  return hasNumberOrRef;
}

/**
 * Transactional product-order domain engine implementing Elo 2 & Doc 02:
 * - Pure read `quoteOrder()` resolving `item_id` or `short_code` with authoritative `effective_price_cents`
 * - Deterministic `MISSING_CHECKOUT_FIELDS` gate when `strictCheckout === true` (default `false` for baseline compat)
 * - `manual_sold_out` blocking (`409 ITEM_SOLD_OUT`) and atomic stock depletion (`409 INSUFFICIENT_STOCK`)
 * - Deterministic integer-cents payment splits & hybrid payments via `PaymentCalculator`
 * - 24h non-blocking after-hours stamping via `StoreHoursService`
 * - Post-commit storefront cache invalidation callback (`onStockMutated`)
 */
class OrderService {
  /**
   * @param {{
   *   dbManager: DatabaseManager,
   *   orderRepository?: OrderRepository,
   *   catalogRepository?: CatalogRepository,
   *   partnerRepository?: PartnerRepository,
   *   storefrontRepository?: StorefrontRepository,
   *   paymentCalculator?: PaymentCalculator,
   *   storeHoursService?: StoreHoursService,
   *   onStockMutated?: ((partnerId: string) => void) | null
   * }} deps
   */
  constructor(deps = {}) {
    if (!deps.dbManager) {
      throw new Error('OrderService requires dbManager');
    }
    this.dbManager = deps.dbManager;
    this.orderRepository = deps.orderRepository || new OrderRepository(deps.dbManager);
    this.catalogRepository =
      deps.catalogRepository || new CatalogRepository(deps.dbManager);
    this.partnerRepository =
      deps.partnerRepository || new PartnerRepository(deps.dbManager);
    this.storefrontRepository =
      deps.storefrontRepository || new StorefrontRepository(deps.dbManager);
    this.paymentCalculator = deps.paymentCalculator || new PaymentCalculator();
    this.storeHoursService = deps.storeHoursService || new StoreHoursService();
    this.onStockMutated =
      typeof deps.onStockMutated === 'function' ? deps.onStockMutated : null;
  }

  /**
   * Resolves and validates a list of requested order items strictly from SQLite.
   * Accepts `itemId`/`item_id`/`catalogItemId`/`catalog_item_id` or `shortCode`/`short_code`.
   * Ignores any external pricing/totals and uses authoritative `effective_price_cents`.
   * @param {string} partnerId
   * @param {Array<Record<string, any>>} items
   * @private
   */
  _resolveOrderItems(partnerId, items) {
    if (!Array.isArray(items) || items.length === 0) {
      throw new DomainError(
        'VALIDATION_ERROR',
        'O pedido deve conter ao menos 1 item.'
      );
    }

    const resolvedSnapshots = [];
    let authoritativeTotalCents = 0;
    /** @type {Map<string, { item: Record<string, any>, qty: number }>} */
    const stockRequirements = new Map();
    const whitelist = new Set();

    for (const entry of items) {
      if (!entry || typeof entry !== 'object') {
        throw new DomainError('VALIDATION_ERROR', 'Item de pedido inválido.');
      }

      const itemId =
        entry.itemId ??
        entry.item_id ??
        entry.catalogItemId ??
        entry.catalog_item_id ??
        null;
      const shortCode = entry.shortCode ?? entry.short_code ?? null;
      const rawQty = entry.qty !== undefined ? entry.qty : entry.quantity;
      const qty =
        rawQty === undefined
          ? 1
          : typeof rawQty === 'boolean' || typeof rawQty === 'object' || rawQty === ''
            ? NaN
            : Number(rawQty);

      if (!itemId && !shortCode) {
        throw new DomainError(
          'VALIDATION_ERROR',
          'Cada item do pedido deve informar itemId ou shortCode.'
        );
      }
      if (!Number.isSafeInteger(qty) || qty <= 0 || qty > 100000) {
        throw new DomainError(
          'VALIDATION_ERROR',
          `Quantidade inválida para o item "${itemId || shortCode}": ${rawQty}.`,
          { itemId, shortCode, qty: rawQty }
        );
      }

      let catalogItem = null;
      if (itemId) {
        catalogItem = this.catalogRepository.findById(itemId, { partnerId });
        if (!catalogItem && typeof this.catalogRepository.findByShortCode === 'function') {
          catalogItem = this.catalogRepository.findByShortCode(partnerId, itemId);
        }
      }
      if (!catalogItem && shortCode && typeof this.catalogRepository.findByShortCode === 'function') {
        catalogItem = this.catalogRepository.findByShortCode(partnerId, shortCode);
      }

      if (!catalogItem) {
        throw new DomainError(
          'CATALOG_NOT_FOUND',
          `Produto "${itemId || shortCode}" não encontrado para este parceiro.`,
          { partnerId, itemId, shortCode },
          404
        );
      }
      if (Number(catalogItem.active) !== 1) {
        throw new DomainError(
          'CATALOG_INACTIVE',
          `O produto "${catalogItem.name}" está desativado.`,
          { partnerId, itemId: catalogItem.id },
          409
        );
      }
      if (catalogItem.item_type !== 'PRODUCT') {
        throw new DomainError(
          'INVALID_ITEM_TYPE',
          `Não é possível pedir "${catalogItem.name}" porque é do tipo ${catalogItem.item_type}, e não PRODUCT.`,
          { partnerId, itemId: catalogItem.id, itemType: catalogItem.item_type },
          400
        );
      }
      if (Number(catalogItem.manual_sold_out ?? 0) === 1) {
        throw new DomainError(
          'ITEM_SOLD_OUT',
          `O produto "${catalogItem.name}" está esgotado no momento.`,
          {
            partnerId,
            itemId: catalogItem.id,
            shortCode: catalogItem.short_code || null,
          },
          409
        );
      }
      if (
        entry.itemVersionHash &&
        entry.itemVersionHash !== catalogItem.version_hash
      ) {
        throw new DomainError(
          'VERSION_MISMATCH',
          `O produto "${catalogItem.name}" foi atualizado recentemente.`,
          {
            itemId: catalogItem.id,
            expectedVersionHash: entry.itemVersionHash,
            actualVersionHash: catalogItem.version_hash,
          },
          409
        );
      }

      if (Number(catalogItem.track_stock ?? 0) === 1) {
        const prev = stockRequirements.get(catalogItem.id);
        stockRequirements.set(catalogItem.id, {
          item: catalogItem,
          qty: (prev ? prev.qty : 0) + qty,
        });
      }

      // Authoritative SQLite effective price only — external prices/totals are strictly ignored.
      const basePriceCents = Number(catalogItem.price_cents);
      const promoPriceCents =
        catalogItem.promo_price_cents !== null &&
        catalogItem.promo_price_cents !== undefined
          ? Number(catalogItem.promo_price_cents)
          : null;
      const unitCents = Number(
        catalogItem.effective_price_cents ??
          (promoPriceCents !== null &&
          promoPriceCents > 0 &&
          promoPriceCents < basePriceCents
            ? promoPriceCents
            : basePriceCents)
      );
      const subtotalCents = unitCents * qty;
      if (!Number.isSafeInteger(subtotalCents) || !Number.isSafeInteger(authoritativeTotalCents + subtotalCents)) {
        throw new DomainError(
          'VALIDATION_ERROR',
          'Valor total do pedido excede o limite numérico seguro.',
          { itemId: catalogItem.id, qty },
          400
        );
      }
      authoritativeTotalCents += subtotalCents;

      whitelist.add(basePriceCents);
      whitelist.add(unitCents);
      whitelist.add(subtotalCents);
      if (promoPriceCents !== null && promoPriceCents > 0) {
        whitelist.add(promoPriceCents);
      }

      resolvedSnapshots.push({
        catalog_item_id: catalogItem.id,
        short_code: catalogItem.short_code ?? null,
        name: catalogItem.name,
        base_price_cents: basePriceCents,
        promo_price_cents: promoPriceCents,
        price_cents: unitCents,
        qty,
        subtotal_cents: subtotalCents,
        version_hash: catalogItem.version_hash,
      });
    }

    whitelist.add(authoritativeTotalCents);

    return {
      resolvedSnapshots,
      authoritativeTotalCents,
      stockRequirements,
      whitelist,
    };
  }

  /**
   * Pure read-only authoritative quote for product items and optional payment splits (Doc 02 Section 3.2).
   * Does not require `confirmed` and writes nothing to SQLite.
   * @param {{
   *   partnerId: string,
   *   items: Array<Record<string, any>>,
   *   paymentSplits?: Array<Record<string, any>> | null
   * }} params
   */
  quoteOrder(params = {}) {
    const { partnerId, items } = params;
    const rawSplits = params.paymentSplits ?? params.payment_splits ?? null;

    if (!partnerId) {
      throw new DomainError('VALIDATION_ERROR', 'partnerId é obrigatório.');
    }

    const {
      resolvedSnapshots,
      authoritativeTotalCents,
      stockRequirements,
      whitelist,
    } = this._resolveOrderItems(partnerId, items);

    const warnings = [];
    for (const [trackedItemId, req] of stockRequirements.entries()) {
      const available = Number(req.item.stock_quantity ?? 0);
      if (available < req.qty) {
        warnings.push({
          code: 'INSUFFICIENT_STOCK',
          itemId: trackedItemId,
          name: req.item.name,
          requested: req.qty,
          available,
          message: `Estoque insuficiente para "${req.item.name}" (disponível: ${available}, solicitado: ${req.qty}).`,
        });
      }
    }

    const storefrontConfig =
      this.storefrontRepository.findConfigByPartnerId(partnerId);
    const partner = this.partnerRepository.findById(partnerId);
    const storeHours = this.storeHoursService.evaluateNow(partner, storefrontConfig);

    let paymentPreview = null;
    if (Array.isArray(rawSplits) && rawSplits.length > 0) {
      paymentPreview = this.paymentCalculator.compute(
        authoritativeTotalCents,
        rawSplits,
        storefrontConfig || {}
      );
      for (const c of paymentPreview.allowedWhitelistCents) {
        whitelist.add(c);
      }
    }

    return {
      ok: true,
      partnerId,
      items: resolvedSnapshots,
      subtotal_cents: authoritativeTotalCents,
      delivery_fee_cents: 0,
      total_cents: authoritativeTotalCents,
      total_label: formatPriceCents(authoritativeTotalCents),
      max_credit_installments: Number(storefrontConfig?.max_credit_installments ?? 1),
      has_pix_key: Boolean(storefrontConfig?.pix_key),
      payment_preview: paymentPreview,
      store_hours: storeHours,
      warnings,
      allowedWhitelistCents: Array.from(whitelist),
    };
  }

  /**
   * Creates a confirmed product order inside a BEGIN IMMEDIATE transaction.
   * Any external price fields (`price`, `priceCents`, `unitPrice`, `totalCents`, `name`)
   * are strictly ignored in favor of authoritative SQLite `catalog_items` values.
   * Preserves `strictCheckout = false` default for full baseline compatibility;
   * when `strictCheckout === true`, enforces the deterministic `MISSING_CHECKOUT_FIELDS` gate.
   * @param {Record<string, any>} params
   */
  createOrder(params = {}) {
    const {
      partnerId,
      items,
      clientName: rawClientName,
      customerPhone = null,
      customerId = null,
      paymentMethod = null,
      deliveryType = null,
      address = null,
      notes = null,
      confirmed,
      idempotencyKey = null,
      origin = 'WHATSAPP_DIRECT',
      strictCheckout = false,
    } = params;

    const rawPaymentSplits = params.paymentSplits ?? params.payment_splits ?? null;
    const checkoutMetadataInput =
      params.checkoutMetadata ?? params.checkout_metadata ?? {};

    if (!partnerId) {
      throw new DomainError('VALIDATION_ERROR', 'partnerId é obrigatório.');
    }
    if (confirmed !== true) {
      throw new DomainError(
        'CONFIRMATION_REQUIRED',
        'Confirmação explícita (confirmed: true) é obrigatória para concluir o pedido.'
      );
    }
    const clientName = String(rawClientName || '').trim();
    if (!clientName) {
      throw new DomainError('VALIDATION_ERROR', 'clientName é obrigatório.');
    }
    if (!Array.isArray(items) || items.length === 0) {
      throw new DomainError(
        'VALIDATION_ERROR',
        'O pedido deve conter ao menos 1 item.'
      );
    }

    const result = this.dbManager.transaction(() => {
      if (idempotencyKey) {
        const existingByKey = this.orderRepository.findByIdempotencyKey(
          idempotencyKey,
          { partnerId }
        );
        if (existingByKey) {
          return {
            ok: true,
            idempotent: true,
            order: existingByKey,
          };
        }
      }

      const {
        resolvedSnapshots,
        authoritativeTotalCents,
        stockRequirements,
        whitelist,
      } = this._resolveOrderItems(partnerId, items);

      const storefrontConfig =
        this.storefrontRepository.findConfigByPartnerId(partnerId);
      const partner = this.partnerRepository.findById(partnerId);
      const maxCreditInstallments = Number(
        storefrontConfig?.max_credit_installments ?? 1
      );

      const normalizedDeliveryType = normalizeDeliveryType(deliveryType);

      // Prepare effective splits: explicit payment_splits OR synthesized from legacy paymentMethod
      let effectiveSplits =
        Array.isArray(rawPaymentSplits) && rawPaymentSplits.length > 0
          ? rawPaymentSplits
          : null;

      if (!effectiveSplits && paymentMethod) {
        const legacyMethod = normalizePaymentMethod(paymentMethod);
        if (legacyMethod) {
          if (legacyMethod === 'CREDIT_CARD') {
            effectiveSplits = [
              {
                method: 'CREDIT_CARD',
                amount_cents: authoritativeTotalCents,
                installments: maxCreditInstallments === 1 ? 1 : undefined,
              },
            ];
          } else if (legacyMethod === 'CASH') {
            effectiveSplits = [
              {
                method: 'CASH',
                amount_cents: authoritativeTotalCents,
              },
            ];
          } else {
            effectiveSplits = [
              {
                method: legacyMethod,
                amount_cents: authoritativeTotalCents,
              },
            ];
          }
        }
      }

      // Deterministic Gate: collect ALL missing checkout fields in a single pass
      if (strictCheckout === true) {
        const missing = [];
        const addMissing = (field) => {
          if (!missing.includes(field)) missing.push(field);
        };

        if (
          !normalizedDeliveryType ||
          !VALID_DELIVERY_TYPES.has(normalizedDeliveryType)
        ) {
          addMissing('delivery_type');
        }

        if (
          normalizedDeliveryType === 'DELIVERY' &&
          !isValidDeliveryAddress(address)
        ) {
          addMissing('address');
        }

        if (!effectiveSplits || effectiveSplits.length === 0) {
          addMissing('payment_method');
        } else {
          for (const split of effectiveSplits) {
            if (!split || typeof split !== 'object') continue;
            const method = normalizePaymentMethod(split.method);
            if (method === 'CASH') {
              const rawNeedsChange =
                split.needs_change !== undefined
                  ? split.needs_change
                  : split.needsChange;
              const rawCashTendered =
                split.cash_tendered_cents !== undefined
                  ? split.cash_tendered_cents
                  : split.cashTenderedCents;
              const hasTendered =
                rawCashTendered !== undefined &&
                rawCashTendered !== null &&
                rawCashTendered !== '';

              if (typeof rawNeedsChange !== 'boolean' && !hasTendered) {
                addMissing('cash_change');
              } else if (rawNeedsChange === true && !hasTendered) {
                addMissing('cash_tendered_amount');
              }
            }
            if (method === 'CREDIT_CARD' && maxCreditInstallments > 1) {
              if (split.installments === undefined || split.installments === null) {
                addMissing('credit_installments');
              }
            }
          }
        }

        if (missing.length > 0) {
          throw new DomainError(
            'MISSING_CHECKOUT_FIELDS',
            `Dados obrigatórios de checkout pendentes: ${missing.join(', ')}.`,
            {
              missing,
              maxCreditInstallments,
              totalCents: authoritativeTotalCents,
              totalLabel: formatPriceCents(authoritativeTotalCents),
              itemsSnapshot: resolvedSnapshots,
              allowedWhitelistCents: Array.from(whitelist),
            },
            400
          );
        }
      }

      // Compute & validate payment splits whenever provided (or always under strictCheckout)
      let paymentResult = null;
      if (
        (Array.isArray(rawPaymentSplits) && rawPaymentSplits.length > 0) ||
        (strictCheckout === true && effectiveSplits)
      ) {
        paymentResult = this.paymentCalculator.compute(
          authoritativeTotalCents,
          effectiveSplits,
          storefrontConfig || {}
        );
        for (const c of paymentResult.allowedWhitelistCents) {
          whitelist.add(c);
        }
      }

      // Atomic stock depletion check & decrement inside the same BEGIN IMMEDIATE transaction
      for (const [trackedItemId, req] of stockRequirements.entries()) {
        const dec = this.catalogRepository.decrementStockAtomic(
          trackedItemId,
          partnerId,
          req.qty
        );
        if (!dec.ok) {
          if (dec.manualSoldOut) {
            throw new DomainError(
              'ITEM_SOLD_OUT',
              `O produto "${req.item.name}" está esgotado no momento.`,
              {
                partnerId,
                itemId: trackedItemId,
                shortCode: req.item.short_code || null,
              },
              409
            );
          }
          throw new DomainError(
            'INSUFFICIENT_STOCK',
            `Estoque insuficiente para "${req.item.name}". Disponível: ${dec.available ?? 0}, solicitado: ${req.qty}.`,
            {
              partnerId,
              itemId: trackedItemId,
              requested: req.qty,
              available: dec.available ?? 0,
            },
            409
          );
        }
      }

      // Non-blocking 24h store hours evaluation
      const storeHours = this.storeHoursService.evaluateNow(
        partner,
        storefrontConfig
      );
      const afterHoursFlag = !storeHours.isOpen;
      const nextOpenLabel = afterHoursFlag ? storeHours.nextOpenLabel : null;

      const hasPixPayment =
        Boolean(paymentResult?.hasPix) ||
        normalizePaymentMethod(paymentMethod) === 'PIX';
      const checkoutMetadata = {
        ...(checkoutMetadataInput && typeof checkoutMetadataInput === 'object'
          ? checkoutMetadataInput
          : {}),
        paymentSummary: paymentResult?.paymentMethodSummary || null,
        pixKey:
          hasPixPayment && storefrontConfig?.pix_key
            ? storefrontConfig.pix_key
            : null,
        pixKeyType:
          hasPixPayment && storefrontConfig?.pix_key_type
            ? storefrontConfig.pix_key_type
            : null,
        pixHolderName:
          hasPixPayment && storefrontConfig?.pix_key && storefrontConfig?.pix_holder_name
            ? storefrontConfig.pix_holder_name
            : null,
        afterHoursWarning: afterHoursFlag ? storeHours.warningText : null,
      };

      const deliveryFeeCents = 0;
      const finalTotalCents = authoritativeTotalCents + deliveryFeeCents;
      whitelist.add(finalTotalCents);

      try {
        const order = this.orderRepository.create({
          partnerId,
          customerId,
          clientName,
          customerPhone,
          items: resolvedSnapshots,
          subtotalCents: authoritativeTotalCents,
          deliveryFeeCents,
          totalCents: finalTotalCents,
          paymentMethod: paymentResult
            ? paymentResult.paymentMethodCode
            : paymentMethod || null,
          paymentSplits: paymentResult ? paymentResult.splits : [],
          cashTenderedCents: paymentResult ? paymentResult.cashTenderedCents : null,
          changeDueCents: paymentResult ? paymentResult.changeDueCents : null,
          deliveryType: normalizedDeliveryType || null,
          address: address ? String(address).trim() : null,
          notes: notes ? String(notes).trim() : null,
          status: 'CONFIRMED',
          idempotencyKey,
          origin: String(origin || 'WHATSAPP_DIRECT'),
          afterHoursFlag,
          nextOpenLabel,
          checkoutMetadata,
        });

        return {
          ok: true,
          idempotent: false,
          order,
          allowedWhitelistCents: Array.from(whitelist),
          paymentSummary: paymentResult?.paymentMethodSummary || null,
          storeHours,
        };
      } catch (err) {
        if (
          idempotencyKey &&
          err &&
          err.code === 'ERR_SQLITE_ERROR' &&
          /UNIQUE constraint failed/i.test(err.message)
        ) {
          const existing = this.orderRepository.findByIdempotencyKey(
            idempotencyKey,
            { partnerId }
          );
          if (existing) {
            return {
              ok: true,
              idempotent: true,
              order: existing,
            };
          }
        }
        throw err;
      }
    });

    // Post-commit storefront cache invalidation (instant ETag refresh on stock mutation)
    if (result && result.ok && !result.idempotent && this.onStockMutated) {
      try {
        this.onStockMutated(partnerId);
      } catch {
        // Cache invalidation must never fail a committed order
      }
    }

    return result;
  }

  /**
   * Cancels an order belonging to `partnerId`.
   * @param {{ partnerId: string, orderId: string }} params
   */
  cancelOrder({ partnerId, orderId }) {
    if (!partnerId || !orderId) {
      throw new DomainError('VALIDATION_ERROR', 'partnerId e orderId são obrigatórios.');
    }

    return this.dbManager.transaction(() => {
      const existing = this.orderRepository.findById(orderId, { partnerId });
      if (!existing) {
        throw new DomainError(
          'ORDER_NOT_FOUND',
          `Pedido "${orderId}" não encontrado.`,
          { partnerId, orderId },
          404
        );
      }
      if (existing.status === 'CANCELLED') {
        return { ok: true, alreadyCancelled: true, order: existing };
      }
      const updated = this.orderRepository.cancel(orderId, { partnerId });
      return { ok: true, alreadyCancelled: false, order: updated };
    });
  }

  /**
   * Lists orders for a partner.
   * @param {string} partnerId
   * @param {{ status?: string, limit?: number, offset?: number }} [options]
   */
  listOrders(partnerId, options = {}) {
    return this.orderRepository.listByPartner(partnerId, options);
  }

  /**
   * Computes order summary for a partner (optionally filtered by YYYY-MM-DD prefix on created_at).
   * @param {string} partnerId
   * @param {string | null} [dateStr]
   */
  getSummary(partnerId, dateStr = null) {
    const all = this.orderRepository.listByPartner(partnerId, { limit: 1000 });
    const orders = dateStr
      ? all.filter((o) => String(o.created_at || '').startsWith(dateStr))
      : all;

    let confirmedCount = 0;
    let deliveredCount = 0;
    let cancelledCount = 0;
    let totalRevenueCents = 0;

    for (const ord of orders) {
      if (ord.status === 'CONFIRMED') {
        confirmedCount += 1;
        totalRevenueCents += Number(ord.total_cents || 0);
      } else if (ord.status === 'DELIVERED') {
        deliveredCount += 1;
        totalRevenueCents += Number(ord.total_cents || 0);
      } else if (ord.status === 'CANCELLED') {
        cancelledCount += 1;
      }
    }

    return {
      partnerId,
      dateStr,
      totalCount: orders.length,
      confirmedCount,
      deliveredCount,
      cancelledCount,
      totalRevenueCents,
      totalRevenueLabel: formatPriceCents(totalRevenueCents),
    };
  }
}

OrderService.normalizeDeliveryType = normalizeDeliveryType;
OrderService.isValidDeliveryAddress = isValidDeliveryAddress;

module.exports = { OrderService, normalizeDeliveryType, isValidDeliveryAddress };
