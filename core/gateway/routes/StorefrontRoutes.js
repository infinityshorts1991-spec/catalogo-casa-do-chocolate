'use strict';

const UPLOAD_JSON_LIMIT_4MB = 4 * 1024 * 1024; // 4 MiB JSON limit for base64 image uploads

/**
 * Registers authenticated PME Storefront management routes (`/api/v1/partners/:partnerId/storefront/*`).
 * Tenant access (`canAccessPartner`) is enforced centrally by `GatewayServer`.
 *
 * @param {{
 *   storefrontService: import('../../domain/StorefrontService').StorefrontService,
 *   storefrontRepository: import('../../storage/repositories/StorefrontRepository').StorefrontRepository,
 *   partnerRepository: import('../../storage/repositories/PartnerRepository').PartnerRepository,
 *   mediaStorageService: import('../MediaStorageService').MediaStorageService,
 *   sseManager?: import('../events/SseManager').SseManager
 * }} deps
 */
function createStorefrontRoutes(deps) {
  const {
    storefrontService,
    storefrontRepository,
    partnerRepository,
    mediaStorageService,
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
      path: '/api/v1/partners/:partnerId/storefront/config',
      handler: async ({ params, sendOk }) => {
        const config = await storefrontService.getConfig(params.partnerId);
        return sendOk(config);
      },
    },
    {
      method: 'PUT',
      path: '/api/v1/partners/:partnerId/storefront/config',
      handler: async ({ params, body, sendOk, sendError }) => {
        const partner = partnerRepository.findById(params.partnerId);
        if (!partner) {
          return sendError(404, 'PARTNER_NOT_FOUND', 'Parceiro não encontrado.');
        }

        const prevConfig = storefrontRepository.findConfigByPartnerId(params.partnerId);
        const updated = await storefrontService.updateConfig(params.partnerId, body || {});

        // Post-commit cleanup of replaced/cleared cover or logo files
        if (mediaStorageService && prevConfig) {
          if (prevConfig.cover_url && prevConfig.cover_url !== updated.cover_url) {
            mediaStorageService.deleteByUrl(prevConfig.cover_url, params.partnerId);
          }
          if (prevConfig.logo_url && prevConfig.logo_url !== updated.logo_url) {
            mediaStorageService.deleteByUrl(prevConfig.logo_url, params.partnerId);
          }
        }

        emitSse('storefront.updated', params.partnerId, {
          action: 'config_updated',
        });

        return sendOk(updated);
      },
    },
    {
      method: 'GET',
      path: '/api/v1/partners/:partnerId/storefront/dashboard',
      handler: async ({ params, query, sendOk }) => {
        const dateFrom = query.get('dateFrom') || query.get('date_from') || null;
        const dateTo = query.get('dateTo') || query.get('date_to') || null;
        const dashboard = await storefrontService.getDashboard(params.partnerId, {
          dateFrom,
          dateTo,
        });
        return sendOk(dashboard);
      },
    },
    {
      method: 'GET',
      path: '/api/v1/partners/:partnerId/storefront/categories',
      handler: async ({ params, query, sendOk, sendError }) => {
        const partner = partnerRepository.findById(params.partnerId);
        if (!partner) {
          return sendError(404, 'PARTNER_NOT_FOUND', 'Parceiro não encontrado.');
        }
        const activeOnly = query.get('activeOnly') === 'true';
        const items = storefrontService.listCategories(params.partnerId, { activeOnly });
        return sendOk(items);
      },
    },
    {
      method: 'POST',
      path: '/api/v1/partners/:partnerId/storefront/categories',
      handler: async ({ params, body, sendOk, sendError }) => {
        const partner = partnerRepository.findById(params.partnerId);
        if (!partner) {
          return sendError(404, 'PARTNER_NOT_FOUND', 'Parceiro não encontrado.');
        }
        const created = storefrontService.createCategory(params.partnerId, body || {});
        emitSse('storefront.updated', params.partnerId, {
          action: 'category_created',
          categoryId: created.id,
        });
        return sendOk(created, 201);
      },
    },
    {
      method: 'PUT',
      path: '/api/v1/partners/:partnerId/storefront/categories/:categoryId',
      handler: async ({ params, body, sendOk }) => {
        const categoryId = decodeURIComponent(params.categoryId);
        const updated = storefrontService.updateCategory(
          params.partnerId,
          categoryId,
          body || {}
        );
        emitSse('storefront.updated', params.partnerId, {
          action: 'category_updated',
          categoryId: updated.id,
        });
        return sendOk(updated);
      },
    },
    {
      method: 'DELETE',
      path: '/api/v1/partners/:partnerId/storefront/categories/:categoryId',
      handler: async ({ params, sendOk }) => {
        const categoryId = decodeURIComponent(params.categoryId);
        const result = storefrontService.deleteCategory(params.partnerId, categoryId);
        emitSse('storefront.updated', params.partnerId, {
          action: 'category_deleted',
          categoryId,
        });
        return sendOk(result);
      },
    },
    {
      method: 'POST',
      path: '/api/v1/partners/:partnerId/storefront/media/upload',
      isUpload: true,
      maxBodyBytes: UPLOAD_JSON_LIMIT_4MB,
      handler: async ({ params, body, sendOk, sendError }) => {
        const partner = partnerRepository.findById(params.partnerId);
        if (!partner) {
          return sendError(404, 'PARTNER_NOT_FOUND', 'Parceiro não encontrado.');
        }

        const kind = String(body.type ?? body.kind ?? body.subdir ?? 'products')
          .trim()
          .toLowerCase();
        const dataUrl = body.dataUrl ?? body.data_url;

        const saved = mediaStorageService.saveDataUrlImage(
          params.partnerId,
          kind,
          dataUrl
        );

        if (kind === 'cover' || kind === 'logo') {
          const prevConfig = storefrontRepository.findConfigByPartnerId(params.partnerId);
          const prevUrl = kind === 'cover' ? prevConfig?.cover_url : prevConfig?.logo_url;
          try {
            await storefrontService.updateConfig(
              params.partnerId,
              kind === 'cover' ? { coverUrl: saved.url } : { logoUrl: saved.url }
            );
          } catch (err) {
            // Rollback uploaded file if DB commit fails
            mediaStorageService.deleteByUrl(saved.url, params.partnerId);
            throw err;
          }

          if (prevUrl && prevUrl !== saved.url) {
            mediaStorageService.deleteByUrl(prevUrl, params.partnerId);
          }
        }

        emitSse('storefront.updated', params.partnerId, {
          action: 'media_uploaded',
          kind,
        });

        return sendOk(
          {
            url: saved.url,
            mimeType: saved.mimeType,
            bytes: saved.bytes,
            subdir: saved.subdir,
          },
          201
        );
      },
    },
    {
      method: 'DELETE',
      path: '/api/v1/partners/:partnerId/storefront/media/:kind',
      handler: async ({ params, sendOk, sendError }) => {
        const kind = String(params.kind || '').trim().toLowerCase();
        if (kind !== 'cover' && kind !== 'logo') {
          return sendError(
            400,
            'VALIDATION_ERROR',
            `Tipo de mídia inválido para remoção: "${params.kind}". Use "cover" ou "logo".`
          );
        }

        const partner = partnerRepository.findById(params.partnerId);
        if (!partner) {
          return sendError(404, 'PARTNER_NOT_FOUND', 'Parceiro não encontrado.');
        }

        const prevConfig = storefrontRepository.findConfigByPartnerId(params.partnerId);
        const prevUrl = kind === 'cover' ? prevConfig?.cover_url : prevConfig?.logo_url;

        await storefrontService.updateConfig(
          params.partnerId,
          kind === 'cover' ? { coverUrl: null } : { logoUrl: null }
        );

        if (prevUrl && mediaStorageService) {
          mediaStorageService.deleteByUrl(prevUrl, params.partnerId);
        }

        emitSse('storefront.updated', params.partnerId, {
          action: 'media_deleted',
          kind,
        });

        return sendOk({
          ok: true,
          kind,
          removedUrl: prevUrl || null,
        });
      },
    },
  ];
}

module.exports = { createStorefrontRoutes, UPLOAD_JSON_LIMIT_4MB };
