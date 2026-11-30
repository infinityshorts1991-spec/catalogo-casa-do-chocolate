'use strict';

const { icon } = require('../components/Icons');

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeMediaUrl(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || /[\x00-\x1F\x7F"'`()<>\\]/.test(trimmed)) return '';
  if (trimmed.startsWith('//')) return '';
  if (/^(?:\.\/|\/media\/|\/assets\/)[A-Za-z0-9_./-]+$/i.test(trimmed)) {
    return trimmed.includes('..') ? '' : trimmed;
  }
  if (/^data:image\/(?:png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=\s]+$/i.test(trimmed)) {
    return trimmed;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : '';
    } catch {
      return '';
    }
  }
  return '';
}

function formatPriceBrl(cents) {
  return `R$ ${(Number(cents || 0) / 100).toFixed(2).replace('.', ',')}`;
}

function formatCentsInput(cents) {
  if (cents === null || cents === undefined || cents === '') return '';
  const n = Number(cents);
  if (!Number.isFinite(n)) return '';
  return (n / 100).toFixed(2).replace('.', ',');
}

/**
 * CatalogView (Miolo): Catálogo Unificado de Serviços & Produtos (utilizado tanto na
 * aba Catálogo quanto embutido na aba Vitrine Online). Suporta foto WebP, #shortCode,
 * categoria estruturada, preço promocional, SKU, marca, estoque ilimitado vs. controlado,
 * toggle rápido Esgotar/Disponibilizar e suporte integral a SERVICE com durationMinutes.
 */
class CatalogView {
  constructor(ctx) {
    this.ctx = ctx;
  }

  getControls() {
    const controls = ['list_items', 'create_item', 'deactivate_item', 'toggle_sold_out'];
    if (this.ctx.uiMode === 'advanced') {
      controls.push('version_hash_inspector', 'export_catalog_data');
    }
    return controls;
  }

  async createItemOffline(partnerId, item) {
    const id = item.id || `itm_${Date.now()}`;
    const record = {
      id,
      partnerId,
      name: String(item.name || '').trim(),
      type: String(item.type || 'SERVICE').toUpperCase(),
      priceCents: Number(item.priceCents || 0),
      promoPriceCents:
        item.promoPriceCents !== undefined && item.promoPriceCents !== null
          ? Number(item.promoPriceCents)
          : null,
      durationMinutes: Number(item.durationMinutes || 30),
      category: item.category ? String(item.category).trim() : null,
      categoryId: item.categoryId || null,
      sku: item.sku || null,
      brand: item.brand || null,
      description: item.description ? String(item.description).trim() : null,
      active: 1,
      updatedAt: Date.now(),
    };
    await this.ctx.ports.storage.upsert('catalog_items', record);
    const syncEntry = await this.ctx.syncQueue.enqueue({
      type: 'catalog.create',
      payload: { partnerId, item: record },
      idempotencyKey: item.idempotencyKey,
    });
    return { record, syncEntry };
  }

  async exportCatalog(partnerId, items = [], format = 'json') {
    if (typeof this.ctx.outputActions?.exportCatalogData === 'function') {
      return this.ctx.outputActions.exportCatalogData({ partnerId, items, format });
    }
    const content = JSON.stringify(items, null, 2);
    await this.ctx.ports.filesystem.saveFile(`catalog_${partnerId}.${format}`, content);
    return { ok: true, local: true };
  }

  /**
   * Renders the unified catalog inner panel (reusable inside StorefrontView).
   * @param {Record<string, any> | Array<any>} data
   * @param {{ embedded?: boolean, showBackButton?: boolean, navTarget?: string }} [options]
   * @returns {string}
   */
  renderCatalogContent(data = {}, options = {}) {
    const mode = this.ctx.uiMode;
    const embedded = Boolean(options.embedded);
    const showBackButton = options.showBackButton !== false && !embedded;
    const isArray = Array.isArray(data);
    const rawItems = isArray ? data : Array.isArray(data.items) ? data.items : [];
    const categories = !isArray && Array.isArray(data.categories) ? data.categories : [];
    const filterType = !isArray && data.filterType ? String(data.filterType).toUpperCase() : 'ALL';
    const searchQuery = !isArray && data.searchQuery ? String(data.searchQuery).trim().toLowerCase() : '';
    const formOpen = !isArray && Boolean(data.formOpen);
    const editingItem = !isArray && data.editingItem ? data.editingItem : null;
    const formError = !isArray && data.formError ? String(data.formError) : '';
    const pendingPhotoPreview = !isArray ? data.pendingPhotoPreview || null : null;
    const photoRemoved = !isArray ? Boolean(data.photoRemoved) : false;

    const filtered = rawItems.filter((it) => {
      const t = String(it.type || it.item_type || '').toUpperCase();
      if (filterType !== 'ALL' && t !== filterType) return false;
      if (searchQuery) {
        const codeText = it.shortCode || it.short_code || '';
        const catName = it.categoryName || it.category_name || it.category || '';
        const hay = `${it.name || ''} ${catName} ${it.description || ''} ${it.sku || ''} ${it.brand || ''} ${codeText}`.toLowerCase();
        if (!hay.includes(searchQuery)) return false;
      }
      return true;
    });

    const isService = filterType === 'SERVICE';
    const isProduct = filterType === 'PRODUCT';
    const title = embedded
      ? 'Catálogo Unificado da Vitrine'
      : isService
        ? 'Painel de Serviços & Agendamentos'
        : isProduct
          ? 'Painel de Produtos & Pedidos de Compra'
          : 'Catálogo de Serviços & Produtos';
    const countLabel = isService
      ? `${filtered.length} Serviços`
      : isProduct
        ? `${filtered.length} Produtos`
        : `${filtered.length} Itens`;
    const addLabel = isService
      ? '+ Adicionar Novo Serviço'
      : isProduct
        ? '+ Adicionar Novo Produto'
        : '+ Adicionar Item';

    const ruleBanner = isProduct
      ? `<div class="catalog-rule-banner" data-product-rule-banner="true">
           <span>${icon('shopping-cart', { size: 20 })}</span>
           <div>
             <strong>REGRA INVIOLÁVEL DE PEDIDOS DE PRODUTO:</strong>
             <span> Todo item deste painel é uma mercadoria física para entrega ou retirada. O Max processa pedidos e nunca agenda horário na agenda para entrega.</span>
           </div>
         </div>`
      : '';

    const defaultFormType = editingItem
      ? String(editingItem.type || editingItem.item_type || 'SERVICE').toUpperCase()
      : isProduct
        ? 'PRODUCT'
        : isService
          ? 'SERVICE'
          : 'PRODUCT';
    const formPriceBrl = editingItem
      ? formatCentsInput(editingItem.priceCents ?? editingItem.price_cents ?? 0)
      : '';
    const formPromoBrl = editingItem
      ? formatCentsInput(editingItem.promoPriceCents ?? editingItem.promo_price_cents)
      : '';
    const formTrackStock = editingItem
      ? Number(editingItem.track_stock ?? (editingItem.trackStock ? 1 : 0)) === 1
      : false;
    const formStockQty =
      editingItem &&
      (editingItem.stockQuantity ?? editingItem.stock_quantity) !== null &&
      (editingItem.stockQuantity ?? editingItem.stock_quantity) !== undefined
        ? Number(editingItem.stockQuantity ?? editingItem.stock_quantity)
        : 0;
    const editingCategoryId = editingItem ? editingItem.categoryId ?? editingItem.category_id ?? '' : '';
    const existingPhotoUrl = editingItem && !photoRemoved ? editingItem.photoUrl ?? editingItem.photo_url ?? null : null;
    const previewPhotoSrc = pendingPhotoPreview || existingPhotoUrl;

    const categoryOptionsHtml = [
      `<option value="">Sem categoria estruturada</option>`,
      ...categories.map(
        (c) =>
          `<option value="${escapeHtml(c.id)}" ${String(editingCategoryId) === String(c.id) ? 'selected' : ''}>${escapeHtml(c.name)}</option>`
      ),
    ].join('');

    const formHtml = formOpen
      ? `<form class="autonmax-card" data-catalog-form="true" style="display:flex;flex-direction:column;gap:12px;">
           <input type="hidden" name="itemId" value="${escapeHtml(editingItem?.id || '')}" />
           <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
             <h3 style="margin:0;font-family:var(--font-heading);">${editingItem ? 'Editar Item' : addLabel}</h3>
             ${editingItem?.shortCode || editingItem?.short_code ? `<span class="sf-short-code">Código #${escapeHtml(editingItem.shortCode || editingItem.short_code)}</span>` : ''}
           </div>
           <input type="text" name="name" class="dark-input" placeholder="Nome *" value="${escapeHtml(editingItem?.name || '')}" required />
           <div class="pme-v2-grid">
             <select name="type" class="dark-input">
               <option value="SERVICE" ${defaultFormType === 'SERVICE' ? 'selected' : ''}>Serviço (Agendamento)</option>
               <option value="PRODUCT" ${defaultFormType === 'PRODUCT' ? 'selected' : ''}>Produto (Pedido)</option>
             </select>
             <input type="text" name="priceBrl" class="dark-input" placeholder="Preço R$ (ex: 50,00)" value="${escapeHtml(formPriceBrl)}" required />
           </div>
           <div class="pme-v2-grid">
             <input type="text" name="promoPriceBrl" class="dark-input" placeholder="Preço Promocional R$ (opcional)" value="${escapeHtml(formPromoBrl)}" />
             <select name="categoryId" class="dark-input" aria-label="Categoria da vitrine">
               ${categoryOptionsHtml}
             </select>
           </div>
           <div class="pme-v2-grid">
             <div data-catalog-duration-wrap="true" style="display:${defaultFormType === 'SERVICE' ? 'block' : 'none'};">
               <input type="number" name="durationMinutes" class="dark-input" min="10" max="480" value="${Number(editingItem?.durationMinutes ?? editingItem?.duration_minutes ?? 30)}" placeholder="Duração (min)" />
             </div>
             <input type="text" name="category" class="dark-input" placeholder="Rótulo / Categoria livre" value="${escapeHtml(editingItem?.category || '')}" />
           </div>
           <div class="pme-v2-grid">
             <input type="text" name="sku" class="dark-input" placeholder="SKU / Referência (opcional)" value="${escapeHtml(editingItem?.sku || '')}" />
             <input type="text" name="brand" class="dark-input" placeholder="Marca / Fabricante (opcional)" value="${escapeHtml(editingItem?.brand || '')}" />
           </div>
           <div style="display:${defaultFormType === 'PRODUCT' ? 'flex' : 'none'};align-items:center;gap:12px;flex-wrap:wrap;" data-catalog-stock-row="true">
             <input type="number" name="stockQuantity" class="dark-input" style="flex:1;min-width:140px;" min="0" value="${formStockQty}" placeholder="Quantidade em estoque" ${formTrackStock ? '' : 'disabled'} />
             <label style="display:inline-flex;align-items:center;gap:10px;cursor:pointer;">
               <span class="toggle-switch-hero" aria-label="Controlar estoque">
                 <input type="checkbox" name="trackStock" data-catalog-stock-toggle="true" ${formTrackStock ? 'checked' : ''} />
                 <span class="slider-hero"></span>
               </span>
               <span data-catalog-stock-label="true" style="font-size:0.9rem;color:var(--color-text-muted);">${formTrackStock ? 'Estoque controlado' : 'Estoque ilimitado (Software/Digital)'}</span>
             </label>
           </div>
           <div style="display:flex;flex-direction:column;gap:8px;">
             <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
               <label class="exec-action-btn" style="cursor:pointer;">
                 ${icon('image', { size: 16 })} <span>${previewPhotoSrc ? 'Trocar Foto (WebP)' : 'Adicionar Foto (WebP)'}</span>
                 <input type="file" accept="image/png,image/jpeg,image/webp" style="display:none;" data-catalog-photo-file="true" />
               </label>
               ${previewPhotoSrc ? `<button type="button" class="logout-btn" data-catalog-remove-photo="true">${icon('trash-2', { size: 15 })} <span>Remover Foto</span></button>` : ''}
             </div>
             ${safeMediaUrl(previewPhotoSrc) ? `<div class="sf-media-preview-box"><img src="${escapeHtml(safeMediaUrl(previewPhotoSrc))}" alt="Prévia da foto" /><span style="font-size:0.84rem;color:var(--color-text-muted);">${pendingPhotoPreview ? 'Nova imagem comprimida em WebP — será enviada ao salvar.' : 'Foto atual salva na vitrine.'}</span></div>` : ''}
           </div>
           <textarea name="description" class="dark-input" rows="3" placeholder="Descrição / Detalhes para o Max e Vitrine">${escapeHtml(editingItem?.description || '')}</textarea>
           ${formError ? `<p class="auth-feedback error" data-catalog-error="true">${escapeHtml(formError)}</p>` : ''}
           <div style="display:flex;gap:10px;justify-content:flex-end;flex-wrap:wrap;">
             <button type="button" class="exec-action-btn" data-catalog-action="close-form">Cancelar</button>
             <button type="submit" class="exec-action-btn primary glow-neon">${icon('save', { size: 16 })} <span>Salvar Item</span></button>
           </div>
         </form>`
      : '';

    const cardsHtml = filtered.length
      ? filtered
          .map((it) => {
            const itType = String(it.type || it.item_type || 'SERVICE').toUpperCase();
            const baseCents = Number(it.priceCents ?? it.price_cents ?? 0);
            const rawPromo = it.promoPriceCents ?? it.promo_price_cents;
            const promoCents =
              rawPromo !== null && rawPromo !== undefined ? Number(rawPromo) : null;
            const hasPromo =
              promoCents !== null && promoCents > 0 && promoCents < baseCents;
            const effectiveCents = hasPromo ? promoCents : baseCents;
            const dur = Number(it.durationMinutes ?? it.duration_minutes ?? 0);
            const trackStock = Number(it.track_stock ?? (it.trackStock ? 1 : 0)) === 1;
            const stockQty = it.stockQuantity ?? it.stock_quantity;
            const stockText =
              itType === 'PRODUCT'
                ? trackStock
                  ? `Estoque: ${Number(stockQty || 0)} un`
                  : 'Estoque: Ilimitado'
                : '';
            const shortCode = it.shortCode || it.short_code || null;
            const photoUrl = safeMediaUrl(it.photoUrl || it.photo_url || null);
            const categoryLabel =
              it.categoryName || it.category_name || it.category || itType;
            const isManualSoldOut = Boolean(
              it.manualSoldOut ?? Number(it.manual_sold_out ?? 0) === 1
            );
            const isSoldOut = Boolean(it.isSoldOut ?? it.is_sold_out ?? isManualSoldOut);
            const metaLine = [
              it.sku ? `SKU: ${escapeHtml(it.sku)}` : '',
              it.brand ? `Marca: ${escapeHtml(it.brand)}` : '',
            ]
              .filter(Boolean)
              .join(' • ');

            return `<div class="knowledge-card" style="display:flex;flex-direction:column;justify-content:space-between;margin-bottom:0;">
                      <div>
                        ${
                          photoUrl
                            ? `<div class="sf-catalog-thumb"><img src="${escapeHtml(photoUrl)}" alt="${escapeHtml(it.name)}" /></div>`
                            : ''
                        }
                        <div class="sf-card-badges">
                          ${shortCode ? `<span class="sf-short-code">#${escapeHtml(shortCode)}</span>` : ''}
                          <span class="autonmax-status-badge">${escapeHtml(categoryLabel)}</span>
                          ${hasPromo ? `<span class="sf-promo-pill">${icon('percent', { size: 12 })} OFERTA</span>` : ''}
                          ${isSoldOut ? `<span class="sf-soldout-pill">Esgotado</span>` : ''}
                        </div>
                        <h4 style="margin:0 0 6px;">${escapeHtml(it.name)}</h4>
                        ${metaLine ? `<div style="font-size:0.8rem;color:var(--color-text-muted);margin-bottom:6px;">${metaLine}</div>` : ''}
                        <div style="display:flex;gap:10px;align-items:baseline;margin-bottom:8px;color:var(--color-primary);font-weight:700;flex-wrap:wrap;">
                          ${hasPromo ? `<span class="sf-price-old">${formatPriceBrl(baseCents)}</span>` : ''}
                          <span>${formatPriceBrl(effectiveCents)}</span>
                          ${itType === 'SERVICE' && dur > 0 ? `<span style="color:var(--color-text-muted);font-weight:500;">${dur} min</span>` : ''}
                          ${stockText ? `<span class="autonmax-status-badge">${stockText}</span>` : ''}
                        </div>
                        <p style="margin:0 0 12px;color:var(--color-text-muted);font-size:0.9rem;">${escapeHtml(it.description || 'Sem descrição.')}</p>
                      </div>
                      <div style="display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;">
                        <button type="button" class="exec-action-btn" data-catalog-soldout="${escapeHtml(it.id)}" data-soldout-next="${isManualSoldOut ? '0' : '1'}">${isManualSoldOut ? 'Disponibilizar' : 'Esgotar'}</button>
                        <button type="button" class="exec-action-btn" data-catalog-edit="${escapeHtml(it.id)}">Editar</button>
                        <button type="button" class="logout-btn" data-catalog-delete="${escapeHtml(it.id)}">${icon('trash-2', { size: 15 })} <span>Excluir</span></button>
                      </div>
                    </div>`;
          })
          .join('\n')
      : `<div class="autonmax-card" style="grid-column:1 / -1;text-align:center;color:var(--color-text-muted);">Nenhum item encontrado.</div>`;

    const advancedTable =
      mode === 'advanced'
        ? `<div class="autonmax-card" data-advanced-panel="true" style="margin-top:16px;">
             <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;flex-wrap:wrap;gap:8px;">
               <strong>Auditoria de Version Hash</strong>
               <button type="button" class="autonmax-btn" data-action="export-catalog">Exportar Catálogo</button>
             </div>
             <table class="autonmax-table">
               <thead><tr><th>Código</th><th>Nome</th><th>Tipo</th><th>Valor</th><th>Hash</th></tr></thead>
               <tbody>
                 ${filtered
                   .map(
                     (it) => `<tr>
                       <td data-label="Código">${escapeHtml(it.shortCode || it.short_code || '-')}</td>
                       <td data-label="Nome">${escapeHtml(it.name)}</td>
                       <td data-label="Tipo">${escapeHtml(it.type || it.item_type)}</td>
                       <td data-label="Valor">${formatPriceBrl(it.effectivePriceCents ?? it.effective_price_cents ?? it.priceCents ?? it.price_cents ?? 0)}</td>
                       <td data-label="Hash">${escapeHtml(it.versionHash || it.version_hash || '-')}</td>
                     </tr>`
                   )
                   .join('\n')}
               </tbody>
             </table>
           </div>`
        : '';

    const navAttrName = embedded ? 'data-sf-catalog-filter' : 'data-nav-catalog';

    return [
      `  <div class="subview-header">`,
      showBackButton
        ? `    <button type="button" class="exec-action-btn" data-nav-view="dashboard">${icon('arrow-left', { size: 16 })} <span>Voltar ao Painel PME</span></button>`
        : '',
      `    <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">`,
      `      <h2 style="margin:0;font-family:var(--font-heading);">${title}</h2>`,
      `      <span class="autonmax-status-badge">${countLabel}</span>`,
      `    </div>`,
      `    <button type="button" class="exec-action-btn primary glow-neon" data-catalog-action="open-form">${icon('plus-circle', { size: 16 })} <span>${addLabel}</span></button>`,
      `  </div>`,
      ruleBanner,
      `  <div style="display:flex;gap:10px;margin-bottom:16px;flex-wrap:wrap;align-items:center;">`,
      `    <input type="text" class="dark-input" style="flex:1;min-width:220px;" data-catalog-search="true" value="${escapeHtml(searchQuery)}" placeholder="Buscar por nome, marca, SKU, #código ou categoria..." />`,
      `    <button type="button" class="exec-action-btn${filterType === 'SERVICE' ? ' primary' : ''}" ${navAttrName}="SERVICE">Serviços</button>`,
      `    <button type="button" class="exec-action-btn${filterType === 'PRODUCT' ? ' primary' : ''}" ${navAttrName}="PRODUCT">Produtos</button>`,
      `    <button type="button" class="exec-action-btn${filterType === 'ALL' ? ' primary' : ''}" ${navAttrName}="ALL">Todos</button>`,
      `  </div>`,
      formHtml,
      `  <div class="catalog-cards-grid">${cardsHtml}</div>`,
      advancedTable,
    ]
      .filter(Boolean)
      .join('\n');
  }

  render(data = []) {
    const mode = this.ctx.uiMode;
    const isArray = Array.isArray(data);
    const filterType = !isArray && data.filterType ? String(data.filterType).toUpperCase() : 'ALL';
    return [
      `<section data-view="catalog" data-ui-mode="${mode}" data-catalog-filter="${filterType}">`,
      this.renderCatalogContent(data, { embedded: false, showBackButton: true }),
      `</section>`,
    ].join('\n');
  }
}

module.exports = { CatalogView };
