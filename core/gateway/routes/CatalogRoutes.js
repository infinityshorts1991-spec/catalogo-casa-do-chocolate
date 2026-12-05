'use strict';

/**
 * Formats a catalog item into Doc 02 REST payload DTO.
 * @param {Record<string, any>} item
 */
function toCatalogDto(item) {
  const promoPriceCents =
    item.promo_price_cents !== null && item.promo_price_cents !== undefined
      ? Number(item.promo_price_cents)
      : null;
  const effectivePriceCents =
    item.effective_price_cents !== undefined && item.effective_price_cents !== null
      ? Number(item.effective_price_cents)
      : promoPriceCents !== null && promoPriceCents > 0 && promoPriceCents < Number(item.price_cents)
        ? promoPriceCents
        : Number(item.price_cents);
  const manualSoldOutNum = Number(item.manual_sold_out ?? 0);
  const isSoldOut =
    item.is_sold_out !== undefined
      ? Boolean(item.is_sold_out)
      : Boolean(
          manualSoldOutNum === 1 ||
            (Number(item.track_stock ?? 0) === 1 && Number(item.stock_quantity ?? 0) <= 0)
        );

  return {
    itemId: item.id,
    id: item.id,
    partnerId: item.partner_id,
    shortCode: item.short_code ?? null,
    short_code: item.short_code ?? null,
    sku: item.sku ?? null,
    brand: item.brand ?? null,
    name: item.name,
    type: item.item_type,
    itemType: item.item_type,
    description: item.description,
    priceCents: Number(item.price_cents),
    price_cents: Number(item.price_cents),
    promoPriceCents,
    promo_price_cents: promoPriceCents,
    effectivePriceCents,
    effective_price_cents: effectivePriceCents,
    durationMinutes: Number(item.duration_minutes),
    duration_minutes: Number(item.duration_minutes),
    category: item.category,
    categoryId: item.category_id ?? null,
    category_id: item.category_id ?? null,
    categoryName: item.category_name ?? null,
    category_name: item.category_name ?? null,
    photoUrl: item.photo_url ?? null,
    photo_url: item.photo_url ?? null,
    versionHash: item.version_hash,
    version_hash: item.version_hash,
    active: Number(item.active),
    trackStock: Number(item.track_stock ?? 0) === 1,
    track_stock: Number(item.track_stock ?? 0),
    stockQuantity:
      item.stock_quantity !== null && item.stock_quantity !== undefined
        ? Number(item.stock_quantity)
        : null,
    stock_quantity:
      item.stock_quantity !== null && item.stock_quantity !== undefined
        ? Number(item.stock_quantity)
        : null,
    manualSoldOut: manualSoldOutNum === 1,
    manual_sold_out: manualSoldOutNum,
    isSoldOut,
    is_sold_out: isSoldOut,
    updatedAt: item.updated_at,
  };
}

function parseSoldOutFlag(body) {
  if (!body || typeof body !== 'object') return null;
  const keys = ['soldOut', 'manualSoldOut', 'manual_sold_out', 'esgotado'];
  for (const k of keys) {
    if (body[k] !== undefined) {
      const raw = body[k];
      if (typeof raw === 'boolean') return raw;
      if (typeof raw === 'number') return raw !== 0;
      const s = String(raw).trim().toLowerCase();
      if (s === 'true' || s === '1') return true;
      if (s === 'false' || s === '0') return false;
      return Boolean(raw);
    }
  }
  return null;
}

/**
 * Registers canonical Catalog routes (`/api/v1/partners/:partnerId/catalog`).
 * Supports `X-Idempotency-Key` for offline sync replay, `PATCH .../sold-out`,
 * post-commit old photo removal, and storefront cache invalidation.
 * @param {{
 *   catalogService: import('../../domain/CatalogService').CatalogService,
 *   queueRepository?: import('../../storage/repositories/QueueRepository').QueueRepository,
 *   mediaStorageService?: import('../MediaStorageService').MediaStorageService | null,
 *   storefrontService?: import('../../domain/StorefrontService').StorefrontService | null,
 *   sseManager?: import('../events/SseManager').SseManager
 * }} deps
 */
function createCatalogRoutes(deps) {
  const {
    catalogService,
    queueRepository,
    mediaStorageService,
    storefrontService,
    sseManager,
  } = deps;

  const emitSse = (eventType, partnerId, payload) => {
    try {
      sseManager?.broadcast({ eventType, partnerId, payload });
    } catch {
      // Ignore realtime broadcast errors
    }
  };

  return [
    {
      method: 'GET',
      path: '/api/v1/partners/:partnerId/catalog',
      handler: async ({ params, query, sendOk }) => {
        const items = catalogService.listItems(params.partnerId, {
          type: query.get('type') || undefined,
          includeInactive: query.get('includeInactive') === 'true',
          category: query.get('category') || undefined,
          categoryId: query.get('categoryId') || query.get('category_id') || undefined,
        });
        return sendOk(items.map(toCatalogDto));
      },
    },
    {
      method: 'POST',
      path: '/api/v1/partners/:partnerId/catalog',
      handler: async ({ params, body, headers, sendOk }) => {
        const idempotencyKey = headers['x-idempotency-key']
          ? String(headers['x-idempotency-key'])
          : null;

        if (idempotencyKey && queueRepository) {
          const eventKey = `cat:${params.partnerId}:${idempotencyKey}`;
          if (queueRepository.isEventProcessed(eventKey)) {
            const existing = body.id
              ? catalogService.getItemSpec(params.partnerId, body.id, {
                  includeInactive: true,
                })
              : catalogService
                  .listItems(params.partnerId, { includeInactive: true })
                  .find((i) => i.name === String(body.name || '').trim());
            if (existing) {
              return sendOk(toCatalogDto(existing), 200);
            }
          }
        }

        const created = catalogService.createItem(params.partnerId, body);
        if (idempotencyKey && queueRepository) {
          queueRepository.markEventProcessed(
            `cat:${params.partnerId}:${idempotencyKey}`,
            `api:${params.partnerId}`
          );
        }
        if (storefrontService) {
          storefrontService.invalidatePartnerCache(params.partnerId);
        }
        emitSse('catalog.updated', params.partnerId, {
          action: 'created',
          itemId: created.id,
        });

        return sendOk(toCatalogDto(created), 201);
      },
    },
    {
      method: 'PATCH',
      path: '/api/v1/partners/:partnerId/catalog/:itemId/sold-out',
      handler: async ({ params, body, sendOk, sendError }) => {
        const flag = parseSoldOutFlag(body);
        if (flag === null) {
          return sendError(
            400,
            'VALIDATION_ERROR',
            'Informe soldOut (boolean) para atualizar o status de esgotado.'
          );
        }
        const updated = catalogService.setManualSoldOut(
          params.partnerId,
          params.itemId,
          flag
        );
        if (storefrontService) {
          storefrontService.invalidatePartnerCache(params.partnerId);
        }
        emitSse('catalog.updated', params.partnerId, {
          action: 'sold_out_updated',
          itemId: updated.id,
          isSoldOut: Boolean(updated.is_sold_out),
        });
        return sendOk(toCatalogDto(updated));
      },
    },
    {
      method: 'PUT',
      path: '/api/v1/partners/:partnerId/catalog/:itemId',
      handler: async ({ params, body, sendOk }) => {
        const prev = catalogService.getItemSpec(params.partnerId, params.itemId, {
          includeInactive: true,
        });
        const updated = catalogService.updateItem(
          params.partnerId,
          params.itemId,
          body
        );

        // Post-commit safe removal of old product photo if replaced or cleared
        if (
          mediaStorageService &&
          prev?.photo_url &&
          prev.photo_url !== updated.photo_url
        ) {
          mediaStorageService.deleteByUrl(prev.photo_url, params.partnerId);
        }
        if (storefrontService) {
          storefrontService.invalidatePartnerCache(params.partnerId);
        }
        emitSse('catalog.updated', params.partnerId, {
          action: 'updated',
          itemId: updated.id,
        });

        return sendOk(toCatalogDto(updated));
      },
    },
    {
      method: 'DELETE',
      path: '/api/v1/partners/:partnerId/catalog/:itemId',
      handler: async ({ params, sendOk }) => {
        const deactivated = catalogService.softDeleteItem(
          params.partnerId,
          params.itemId
        );
        if (storefrontService) {
          storefrontService.invalidatePartnerCache(params.partnerId);
        }
        emitSse('catalog.updated', params.partnerId, {
          action: 'deleted',
          itemId: deactivated.id,
        });
        return sendOk(toCatalogDto(deactivated));
      },
    },
  ];
}

module.exports = { createCatalogRoutes, toCatalogDto };
