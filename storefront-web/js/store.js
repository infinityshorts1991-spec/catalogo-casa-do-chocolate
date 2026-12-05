(() => {
  'use strict';

  function resolveSlugFromLocation() {
    const bootSlug = window.__STOREFRONT_BOOT__?.slug;
    if (bootSlug) return String(bootSlug).trim().toLowerCase();
    const parts = String(window.location.pathname || '')
      .split('/')
      .filter(Boolean);
    const lojaIdx = parts.indexOf('loja');
    if (lojaIdx >= 0 && parts[lojaIdx + 1]) {
      return decodeURIComponent(parts[lojaIdx + 1]).trim().toLowerCase();
    }
    return 'default';
  }

  const slug = resolveSlugFromLocation();
  const CART_STORAGE_KEY = `autonmax_sf_cart_v1:${slug}`;
  const META_STORAGE_KEY = `autonmax_sf_meta_v1:${slug}`;

  const state = {
    slug,
    config: window.__STOREFRONT_BOOT__ || {},
    categories: [],
    items: [],
    hasProducts: false,
    hasServices: false,
    catalogEtag: null,
    selectedType: 'ALL',
    selectedCategoryId: '',
    cart: loadCart(),
    meta: loadMeta(),
  };

  const $ = (sel) => document.querySelector(sel);

  function esc(str) {
    return String(str ?? '').replace(/[&<>"']/g, (m) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[m]));
  }

  function safeAssetUrl(raw) {
    if (!raw || typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!trimmed || /[\x00-\x1F\x7F"'`()<>\\]/.test(trimmed)) return '';
    if (trimmed.startsWith('//')) return '';
    if (/^(?:\/media\/|\/storefront\/|\/assets\/|\.\/)[A-Za-z0-9_./-]+$/i.test(trimmed)) {
      if (trimmed.includes('..')) return '';
      return trimmed;
    }
    if (/^https?:\/\//i.test(trimmed)) {
      try {
        const parsed = new URL(trimmed);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          return parsed.href;
        }
      } catch {
        return '';
      }
    }
    return '';
  }

  function safeHexColor(raw) {
    const val = String(raw || '').trim();
    return /^#[0-9a-fA-F]{6}$/.test(val) ? val : '';
  }

  function moneyCents(cents) {
    const val = Number(cents || 0) / 100;
    return new Intl.NumberFormat('pt-BR', {
      style: 'currency',
      currency: 'BRL',
    }).format(Number.isFinite(val) ? val : 0);
  }

  function unitPriceCents(item) {
    const base = Number(item?.priceCents || 0);
    const promo = Number(item?.promoPriceCents || 0);
    if (Number.isFinite(promo) && promo > 0 && promo < base) return promo;
    const eff = Number(item?.effectivePriceCents);
    if (Number.isFinite(eff) && eff >= 0) return eff;
    return base;
  }

  function loadCart() {
    try {
      const raw = JSON.parse(localStorage.getItem(CART_STORAGE_KEY) || '{}');
      return raw && typeof raw === 'object' ? raw : {};
    } catch {
      return {};
    }
  }

  function saveCart() {
    try {
      localStorage.setItem(CART_STORAGE_KEY, JSON.stringify(state.cart));
    } catch {
      // Ignore storage quota errors
    }
  }

  function loadMeta() {
    try {
      const raw = JSON.parse(localStorage.getItem(META_STORAGE_KEY) || '{}');
      return {
        nome: String(raw?.nome || ''),
        observacao: String(raw?.observacao || ''),
      };
    } catch {
      return { nome: '', observacao: '' };
    }
  }

  function saveMeta() {
    try {
      localStorage.setItem(META_STORAGE_KEY, JSON.stringify(state.meta));
    } catch {
      // Ignore storage quota errors
    }
  }

  let toastTimer = null;
  function showToast(msg, isError = false) {
    const el = $('#toast');
    if (!el) return;
    clearTimeout(toastTimer);
    el.textContent = msg;
    el.className = isError ? 'toast error' : 'toast';
    el.style.display = 'block';
    toastTimer = setTimeout(() => {
      el.style.display = 'none';
    }, 2800);
  }

  function cleanWhatsappDigits(raw) {
    const digits = String(raw || '').replace(/\D/g, '');
    if (!digits) return '';
    return digits.startsWith('55') && digits.length >= 12 ? digits : `55${digits}`;
  }

  function renderStoreHoursStatus() {
    const hours = state.config?.storeHours;
    const pill = $('#storeStatusPill');
    const banner = $('#afterHoursBanner');

    if (!hours) {
      if (pill) pill.hidden = true;
      if (banner) banner.hidden = true;
      return;
    }

    if (pill) {
      pill.hidden = false;
      if (hours.isOpen) {
        pill.className = 'store-status-pill is-open';
        pill.textContent = hours.closesAt ? `Aberta até ${hours.closesAt}` : 'Aberta agora';
      } else {
        pill.className = 'store-status-pill is-closed';
        pill.textContent = 'Fechada no momento';
      }
    }

    if (banner) {
      if (hours.isOpen) {
        banner.hidden = true;
        banner.innerHTML = '';
      } else {
        banner.hidden = false;
        const reasonPrefix = hours.manualReason ? ` (${esc(hours.manualReason)})` : '';
        const warningMsg =
          hours.warningText ||
          `Nossa loja física está fechada no momento. Você pode montar e enviar seu pedido normalmente 24h pelo WhatsApp!`;
        banner.innerHTML = `<strong>Atendimento 24h via WhatsApp${reasonPrefix}:</strong> ${esc(warningMsg)}`;
      }
    }
  }

  const NOTICE_STYLE_CLASSES = Object.freeze({
    INFO: 'is-info',
    HIGHLIGHT: 'is-highlight',
    WARNING: 'is-warning',
  });

  function renderCustomNotice() {
    const banner = $('#customNoticeBanner');
    if (!banner) return;

    const cfg = state.config || {};
    const enabled = Boolean(cfg.noticeEnabled);
    const title = String(cfg.noticeTitle || '').trim();
    const message = String(cfg.noticeMessage || '').trim();

    if (!enabled || (!title && !message)) {
      banner.hidden = true;
      banner.className = 'custom-notice-banner';
      banner.innerHTML = '';
      return;
    }

    const rawStyle = String(cfg.noticeStyle || 'INFO').trim().toUpperCase();
    const styleClass = NOTICE_STYLE_CLASSES[rawStyle] || 'is-info';
    const parts = [];
    if (title) {
      parts.push(`<span class="custom-notice-title">${esc(title)}</span>`);
    }
    if (message) {
      parts.push(`<span class="custom-notice-message">${esc(message)}</span>`);
    }

    banner.hidden = false;
    banner.className = `custom-notice-banner ${styleClass}`;
    banner.innerHTML = parts.join('');
  }

  function applyBranding() {
    const cfg = state.config || {};
    const primaryHex = safeHexColor(cfg.colorPrimary);
    if (primaryHex) {
      document.documentElement.style.setProperty('--brand-primary', primaryHex);
    }
    const accentHex = safeHexColor(cfg.colorAccent);
    if (accentHex) {
      document.documentElement.style.setProperty('--brand-accent', accentHex);
    }

    const title = cfg.title || 'Vitrine Digital';
    document.title = `${title} — Catálogo Digital`;

    const safeLogo = safeAssetUrl(cfg.logoUrl);
    const brandHost = $('#storeBrand');
    if (brandHost) {
      if (safeLogo) {
        brandHost.innerHTML = `<img src="${esc(safeLogo)}" alt="${esc(title)}"><span class="store-brand-name">${esc(title)}</span>`;
      } else {
        brandHost.innerHTML = `<span class="store-brand-name">${esc(title)}</span>`;
      }
    }

    const safeCover = safeAssetUrl(cfg.coverUrl);
    const heroClass = safeCover ? 'store-cover-hero has-cover' : 'store-cover-hero';
    const heroHost = $('#storeHero');
    if (heroHost) {
      heroHost.innerHTML = `
        <section class="${heroClass}">
          <div class="store-cover-content">
            <h1>${esc(title)}</h1>
            ${cfg.subtitle ? `<h2>${esc(cfg.subtitle)}</h2>` : ''}
            ${cfg.heroText ? `<p>${esc(cfg.heroText)}</p>` : ''}
          </div>
        </section>
      `;
      if (safeCover) {
        const heroSection = heroHost.querySelector('.store-cover-hero');
        if (heroSection) {
          heroSection.style.backgroundImage = `url("${safeCover}")`;
        }
      }
    }

    const footerBrand = $('#footerBrand');
    if (footerBrand) footerBrand.textContent = title;
    const footerText = $('#footerText');
    if (footerText) {
      footerText.textContent =
        cfg.footerText || 'Catálogo Digital com atendimento direto via WhatsApp.';
    }

    const cartBtn = $('#openCartBtn');
    if (cartBtn && !state.hasProducts && state.hasServices) {
      cartBtn.hidden = true;
    } else if (cartBtn) {
      cartBtn.hidden = false;
    }

    renderStoreHoursStatus();
    renderCustomNotice();
  }

  function renderTypeFilterBar() {
    const host = $('#typeFilterBar');
    if (!host) return;
    if (!(state.hasProducts && state.hasServices)) {
      host.hidden = true;
      host.innerHTML = '';
      return;
    }

    const prodCount = state.items.filter((i) => i.itemType === 'PRODUCT').length;
    const svcCount = state.items.filter((i) => i.itemType === 'SERVICE').length;
    host.hidden = false;
    host.innerHTML = [
      `<button type="button" class="type-filter-chip ${state.selectedType === 'ALL' ? 'active' : ''}" data-type-filter="ALL">Todos (${state.items.length})</button>`,
      `<button type="button" class="type-filter-chip ${state.selectedType === 'PRODUCT' ? 'active' : ''}" data-type-filter="PRODUCT">Produtos (${prodCount})</button>`,
      `<button type="button" class="type-filter-chip ${state.selectedType === 'SERVICE' ? 'active' : ''}" data-type-filter="SERVICE">Serviços (${svcCount})</button>`,
    ].join('');

    host.querySelectorAll('[data-type-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.selectedType = btn.dataset.typeFilter || 'ALL';
        renderTypeFilterBar();
        renderCategories();
        renderItems();
      });
    });
  }

  function renderCategories() {
    const host = $('#categoryChips');
    if (!host) return;
    const baseItems = state.items.filter(
      (it) => state.selectedType === 'ALL' || it.itemType === state.selectedType
    );

    const chips = [
      `<button type="button" class="category-chip ${state.selectedCategoryId === '' ? 'active' : ''}" data-cat="">Todos (${baseItems.length})</button>`,
      ...state.categories.map((c) => {
        const count = baseItems.filter((p) => p.categoryId === c.id).length;
        return `<button type="button" class="category-chip ${state.selectedCategoryId === c.id ? 'active' : ''}" data-cat="${esc(c.id)}">${esc(c.name)} (${count})</button>`;
      }),
    ];
    host.innerHTML = chips.join('');
    host.querySelectorAll('.category-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.selectedCategoryId = btn.dataset.cat || '';
        renderCategories();
        renderItems();
      });
    });
  }

  function getFilteredItems() {
    const q = ($('#searchInput')?.value || '').trim().toLowerCase();
    const minRaw = $('#minPriceInput')?.value;
    const maxRaw = $('#maxPriceInput')?.value;
    const minCents =
      minRaw !== '' && minRaw != null ? Math.round(Number(minRaw) * 100) : 0;
    const maxCents =
      maxRaw !== '' && maxRaw != null ? Math.round(Number(maxRaw) * 100) : Infinity;

    return state.items.filter((item) => {
      if (state.selectedType !== 'ALL' && item.itemType !== state.selectedType) return false;
      if (state.selectedCategoryId && item.categoryId !== state.selectedCategoryId) return false;
      const cents = unitPriceCents(item);
      if (cents < minCents || cents > maxCents) return false;
      if (q) {
        const codeTag = item.shortCode ? `#${item.shortCode}` : '';
        const hay = `${item.name || ''} ${item.description || ''} ${item.brand || ''} ${item.sku || ''} ${item.shortCode || ''} ${codeTag} ${item.categoryName || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function buildServiceWhatsAppMessage(item) {
    const storeName = state.config?.title || 'Vitrine Digital';
    const emoji = state.config?.storeEmoji || '🛍️';
    const codeSuffix = item.shortCode ? ` [#${item.shortCode}]` : '';
    const dur = Number(item.durationMinutes || 30);
    return `${emoji} Olá! Vi o serviço *${item.name}*${codeSuffix} (${dur} min) na vitrine da *${storeName}* e gostaria de verificar horários disponíveis para agendar.`;
  }

  function bookServiceOnWhatsApp(itemId) {
    const item = state.items.find((p) => p.id === itemId && p.itemType === 'SERVICE');
    if (!item || item.isSoldOut) return;
    const msg = buildServiceWhatsAppMessage(item);
    const wppDigits = cleanWhatsappDigits(state.config?.whatsapp || state.config?.phone);
    if (!wppDigits) {
      if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(msg).catch(() => {});
      }
      showToast('WhatsApp da loja não configurado. Mensagem copiada!', true);
      return;
    }
    const url = `https://wa.me/${wppDigits}?text=${encodeURIComponent(msg)}`;
    window.open(url, '_blank', 'noopener,noreferrer');
  }

  function renderItems() {
    const items = getFilteredItems();
    const grid = $('#productGrid');
    const selectedCat = state.categories.find((c) => c.id === state.selectedCategoryId);
    const defaultHeading =
      state.selectedType === 'SERVICE'
        ? 'Catálogo de Serviços'
        : !state.hasProducts && state.hasServices
          ? 'Catálogo de Serviços'
          : state.hasProducts && state.hasServices
            ? 'Catálogo da Loja'
            : 'Catálogo de Produtos';
    $('#catalogHeading').textContent = selectedCat ? selectedCat.name : defaultHeading;
    $('#catalogCounter').textContent = `${items.length} ${items.length === 1 ? 'item' : 'itens'}`;

    if (!items.length) {
      grid.innerHTML =
        '<div class="empty-state" style="grid-column:1/-1">Nenhum item encontrado com os filtros atuais.</div>';
      return;
    }

    grid.innerHTML = items
      .map((p) => {
        const baseCents = Number(p.priceCents || 0);
        const promoCents = Number(p.promoPriceCents || 0);
        const hasPromo = promoCents > 0 && promoCents < baseCents;
        const finalCents = hasPromo ? promoCents : unitPriceCents(p);
        const isSoldOut = Boolean(p.isSoldOut);
        const isService = p.itemType === 'SERVICE';
        const durMin = Number(p.durationMinutes || 30);

        const safePhoto = safeAssetUrl(p.photoUrl);
        const thumbHtml = safePhoto
          ? `<div class="product-thumb" data-zoom="${esc(safePhoto)}" data-title="${esc(p.name)}"><img src="${esc(safePhoto)}" alt="${esc(p.name)}" loading="lazy"></div>`
          : `<div class="product-thumb"><span>${esc(p.brand || (isService ? 'Serviço' : 'Catálogo'))}</span></div>`;

        const metaRowHtml =
          p.categoryName || p.shortCode
            ? `<div class="product-meta-row">
                 ${p.categoryName ? `<span class="product-cat">${esc(p.categoryName)}</span>` : '<span></span>'}
                 ${p.shortCode ? `<span class="short-code-badge">#${esc(p.shortCode)}</span>` : ''}
               </div>`
            : '';

        const actionHtml = isSoldOut
          ? '<div class="quantity-line"><button type="button" class="btn" disabled style="width:100%">Indisponível</button></div>'
          : isService
            ? `<button type="button" class="btn whatsapp service-cta-btn" data-book-service="${esc(p.id)}">💬 Agendar pelo WhatsApp</button>`
            : `<div class="quantity-line">
                 <input type="number" min="1" max="999" value="1" class="quantity-input" id="qty-${esc(p.id)}" aria-label="Quantidade">
                 <button type="button" class="btn primary" data-add="${esc(p.id)}">Adicionar</button>
               </div>`;

        return `
          <article class="product-card">
            ${thumbHtml}
            ${metaRowHtml}
            <h4>${esc(p.name)}</h4>
            ${isService ? `<span class="duration-badge">⏱️ ${durMin} min</span>` : ''}
            <div class="product-desc">${esc(p.description || '')}</div>
            ${hasPromo ? '<span class="promo-badge">OFERTA</span>' : ''}
            <div class="price-block">
              ${hasPromo ? `<span class="price-old">${moneyCents(baseCents)}</span>` : ''}
              <span class="product-price">${moneyCents(finalCents)}</span>
            </div>
            ${actionHtml}
          </article>
        `;
      })
      .join('');

    grid.querySelectorAll('[data-add]').forEach((btn) => {
      btn.addEventListener('click', () => addToCart(btn.dataset.add));
    });

    grid.querySelectorAll('[data-book-service]').forEach((btn) => {
      btn.addEventListener('click', () => bookServiceOnWhatsApp(btn.dataset.bookService));
    });

    grid.querySelectorAll('[data-zoom]').forEach((el) => {
      el.addEventListener('click', () => openLightbox(el.dataset.zoom, el.dataset.title));
    });
  }

  function updateCartBadge() {
    const count = Object.values(state.cart).reduce((acc, q) => acc + Number(q || 0), 0);
    const badge = $('#cartCount');
    if (badge) badge.textContent = String(count);
  }

  function pruneUnavailableCartItems() {
    const validIds = new Set(
      state.items
        .filter((p) => p.itemType !== 'SERVICE' && !p.isSoldOut)
        .map((p) => p.id)
    );
    let changed = false;
    for (const id of Object.keys(state.cart)) {
      if (!validIds.has(id) || Number(state.cart[id]) <= 0) {
        delete state.cart[id];
        changed = true;
      }
    }
    if (changed) saveCart();
    updateCartBadge();
  }

  function addToCart(productId) {
    const product = state.items.find((p) => p.id === productId);
    if (!product || product.isSoldOut || product.itemType === 'SERVICE') return;
    const input = $(`#qty-${CSS.escape(productId)}`);
    const qty = Math.max(1, Math.min(999, Math.floor(Number(input?.value || 1) || 1)));
    state.cart[productId] = Math.min(999, Number(state.cart[productId] || 0) + qty);
    saveCart();
    updateCartBadge();
    showToast(`${qty}x ${product.name} adicionado ao carrinho!`);
  }

  function changeCartQty(productId, delta) {
    const current = Number(state.cart[productId] || 0);
    if (!current) return;
    const next = current + delta;
    if (next <= 0) {
      delete state.cart[productId];
    } else {
      state.cart[productId] = Math.min(999, next);
    }
    saveCart();
    updateCartBadge();
    renderCartDrawer();
  }

  function removeFromCart(productId) {
    delete state.cart[productId];
    saveCart();
    updateCartBadge();
    renderCartDrawer();
  }

  function clearCart() {
    state.cart = {};
    saveCart();
    updateCartBadge();
    renderCartDrawer();
  }

  function getCartEntries() {
    return Object.entries(state.cart)
      .filter(([, q]) => Number(q) > 0)
      .map(([id, q]) => {
        const product = state.items.find((p) => p.id === id && p.itemType !== 'SERVICE');
        if (!product) return null;
        const qty = Number(q);
        const unitCents = unitPriceCents(product);
        return {
          product,
          qty,
          unitCents,
          subtotalCents: unitCents * qty,
        };
      })
      .filter(Boolean);
  }

  function buildWhatsAppMessage(entries) {
    const storeName = state.config?.title || 'Vitrine Digital';
    const emoji = state.config?.storeEmoji || '🛍️';
    const totalCents = entries.reduce((sum, item) => sum + item.subtotalCents, 0);
    const lines = [`${emoji} *Novo Pedido — ${storeName}*`, ''];

    if (state.meta.nome.trim()) {
      lines.push(`👤 *Cliente:* ${state.meta.nome.trim()}`);
      lines.push('');
    }

    lines.push('🛒 *Itens do Pedido:*');
    for (const item of entries) {
      const codeTag = item.product.shortCode ? ` [#${item.product.shortCode}]` : '';
      lines.push(
        `• ${item.qty}x ${item.product.name}${codeTag} — ${moneyCents(item.unitCents)}/un (Subtotal: ${moneyCents(item.subtotalCents)})`
      );
    }

    lines.push('');
    lines.push(`💰 *Total do Pedido: ${moneyCents(totalCents)}*`);

    if (state.meta.observacao.trim()) {
      lines.push('');
      lines.push(`📝 *Observação:* ${state.meta.observacao.trim()}`);
    }

    lines.push('');
    lines.push('Olá! Gostaria de confirmar a disponibilidade e combinar o pagamento/entrega.');
    return lines.join('\n');
  }

  function sendToWhatsApp() {
    const entries = getCartEntries();
    if (!entries.length) {
      showToast('Seu carrinho está vazio.', true);
      return;
    }

    const wppDigits = cleanWhatsappDigits(state.config?.whatsapp || state.config?.phone);
    if (!wppDigits) {
      showToast('WhatsApp da loja ainda não configurado. Use "Copiar resumo" ou avise o lojista.', true);
      return;
    }

    const msg = buildWhatsAppMessage(entries);
    const url = `https://wa.me/${wppDigits}?text=${encodeURIComponent(msg)}`;
    window.open(url, '_blank', 'noopener,noreferrer');
  }

  async function copyOrderSummary() {
    const entries = getCartEntries();
    if (!entries.length) {
      showToast('Seu carrinho está vazio.', true);
      return;
    }
    const msg = buildWhatsAppMessage(entries);
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(msg);
        showToast('Resumo do pedido copiado!');
        return;
      }
    } catch {
      // fallback below
    }
    window.prompt('Copie o resumo do seu pedido:', msg);
  }

  function closeCartDrawer() {
    const host = $('#cartDrawerHost');
    if (host) host.innerHTML = '';
  }

  function renderCartDrawer() {
    const entries = getCartEntries();
    const totalCents = entries.reduce((sum, item) => sum + item.subtotalCents, 0);
    const hours = state.config?.storeHours;

    const rowsHtml = entries.length
      ? entries
          .map(
            ({ product, qty, unitCents, subtotalCents }) => `
            <div class="cart-row">
              <div class="cart-product-info">
                <strong>${esc(product.name)}${product.shortCode ? ` <small>[#${esc(product.shortCode)}]</small>` : ''}</strong>
                <small>${moneyCents(unitCents)} por unidade</small>
                <div class="cart-qty-controls">
                  <button type="button" data-dec="${esc(product.id)}" aria-label="Diminuir">−</button>
                  <span>${qty}</span>
                  <button type="button" data-inc="${esc(product.id)}" aria-label="Aumentar">+</button>
                </div>
              </div>
              <div class="cart-line-total">
                <strong>${moneyCents(subtotalCents)}</strong>
                <button type="button" class="cart-remove" data-rem="${esc(product.id)}">Remover</button>
              </div>
            </div>
          `
          )
          .join('')
      : '<div class="empty-state">Seu carrinho está vazio. Adicione produtos do catálogo!</div>';

    const metaFieldsHtml = entries.length
      ? `
        <div style="margin-top:16px;display:flex;flex-direction:column;gap:10px">
          <div class="field">
            <label for="guestNameInput">Seu nome (opcional)</label>
            <input id="guestNameInput" type="text" maxlength="80" placeholder="Como podemos te chamar?" value="${esc(state.meta.nome)}">
          </div>
          <div class="field">
            <label for="guestObsInput">Observação (opcional)</label>
            <textarea id="guestObsInput" rows="2" maxlength="300" placeholder="Ex: embalagem para presente, retirada na loja...">${esc(state.meta.observacao)}</textarea>
          </div>
        </div>
      `
      : '';

    const closedWarningHtml =
      hours && !hours.isOpen
        ? `<div class="after-hours-banner" style="margin-bottom:4px;font-size:12.5px">
             ${esc(hours.warningText || 'Loja física fechada no momento. Seu pedido será recebido normalmente 24h pelo WhatsApp.')}
           </div>`
        : '';

    $('#cartDrawerHost').innerHTML = `
      <div class="cart-overlay" id="cartOverlay">
        <aside class="cart-drawer" role="dialog" aria-label="Carrinho de compras">
          <div class="cart-header">
            <h2>🛒 Seu Carrinho</h2>
            <button type="button" class="btn" id="closeCartBtn" aria-label="Fechar">✕</button>
          </div>
          <div class="cart-body">
            ${rowsHtml}
            ${metaFieldsHtml}
          </div>
          <div class="cart-footer">
            ${closedWarningHtml}
            <div class="cart-total">
              <span>Total Geral</span>
              <strong>${moneyCents(totalCents)}</strong>
            </div>
            <button type="button" class="btn whatsapp" id="btnSendWhatsApp" ${entries.length ? '' : 'disabled'}>
              💬 Enviar Pedido no WhatsApp
            </button>
            ${
              entries.length
                ? `
                  <div class="cart-secondary-actions">
                    <button type="button" class="btn subtle" id="btnCopySummary">📋 Copiar resumo do pedido</button>
                    <button type="button" class="btn subtle" id="btnClearCart" style="color:var(--danger)">Limpar</button>
                  </div>
                `
                : ''
            }
          </div>
        </aside>
      </div>
    `;

    $('#cartOverlay').addEventListener('click', (e) => {
      if (e.target.id === 'cartOverlay') closeCartDrawer();
    });
    $('#closeCartBtn').addEventListener('click', closeCartDrawer);
    $('#btnSendWhatsApp')?.addEventListener('click', sendToWhatsApp);
    $('#btnCopySummary')?.addEventListener('click', copyOrderSummary);
    $('#btnClearCart')?.addEventListener('click', clearCart);

    $('#guestNameInput')?.addEventListener('input', (e) => {
      state.meta.nome = e.target.value;
      saveMeta();
    });
    $('#guestObsInput')?.addEventListener('input', (e) => {
      state.meta.observacao = e.target.value;
      saveMeta();
    });

    $('#cartDrawerHost')
      .querySelectorAll('[data-dec]')
      .forEach((b) => {
        b.addEventListener('click', () => changeCartQty(b.dataset.dec, -1));
      });
    $('#cartDrawerHost')
      .querySelectorAll('[data-inc]')
      .forEach((b) => {
        b.addEventListener('click', () => changeCartQty(b.dataset.inc, 1));
      });
    $('#cartDrawerHost')
      .querySelectorAll('[data-rem]')
      .forEach((b) => {
        b.addEventListener('click', () => removeFromCart(b.dataset.rem));
      });
  }

  function openLightbox(src, title) {
    const safeSrc = safeAssetUrl(src);
    if (!safeSrc) return;
    $('#modalHost').innerHTML = `
      <div class="lightbox-modal" id="lightboxOverlay">
        <button type="button" class="lightbox-close" id="lightboxClose" aria-label="Fechar">✕</button>
        <img src="${esc(safeSrc)}" alt="${esc(title || 'Produto')}">
      </div>
    `;
    const close = () => {
      $('#modalHost').innerHTML = '';
    };
    $('#lightboxClose').addEventListener('click', close);
    $('#lightboxOverlay').addEventListener('click', (e) => {
      if (e.target.id === 'lightboxOverlay') close();
    });
  }

  function openContactModal() {
    const cfg = state.config || {};
    const wppRaw = cfg.whatsapp || '';
    const wppDigits = cleanWhatsappDigits(wppRaw);
    const phone = cfg.phone || '';
    const info = cfg.contactInfo || 'Atendimento comercial via WhatsApp.';
    const hours = cfg.storeHours;
    const paymentInfo = cfg.paymentInfo || {};
    const maxInstallments = Number(
      paymentInfo.maxCreditInstallments ?? cfg.maxCreditInstallments ?? 1
    );
    const hasPixConfigured = Boolean(
      paymentInfo.hasPixConfigured ?? cfg.hasPixConfigured
    );
    const paymentNotes = [
      hasPixConfigured ? 'Pix' : null,
      'Dinheiro',
      'Cartão de Débito',
      maxInstallments > 1 ? `Crédito em até ${maxInstallments}x` : 'Cartão de Crédito',
    ]
      .filter(Boolean)
      .join(' • ');

    $('#modalHost').innerHTML = `
      <div class="modal-overlay" id="contactOverlay">
        <div class="modal-card">
          <div class="modal-header">
            <h3>Fale Conosco</h3>
            <button type="button" class="btn" id="closeContactBtn">✕</button>
          </div>
          <div style="display:flex;flex-direction:column;gap:12px">
            ${
              hours
                ? `<div style="background:${hours.isOpen ? '#f0fdf4' : '#fffbeb'};border:1px solid ${hours.isOpen ? '#bbf7d0' : '#fde68a'};border-radius:12px;padding:12px 14px;font-size:13.5px;font-weight:700;color:${hours.isOpen ? '#15803d' : '#92400e'}">
                     ${hours.isOpen ? `🟢 Loja aberta agora${hours.closesAt ? ` (fecha às ${esc(hours.closesAt)})` : ''}` : `🔴 Loja física fechada no momento${hours.nextOpenLabel ? ` • Abre ${esc(hours.nextOpenLabel)}` : ''}`}
                   </div>`
                : ''
            }
            ${
              wppDigits
                ? `
              <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:12px;padding:14px">
                <div style="font-size:12px;font-weight:800;color:#15803d;text-transform:uppercase">WhatsApp</div>
                <div style="font-size:20px;font-weight:900;color:#14532d;margin:4px 0 10px">${esc(wppRaw)}</div>
                <a class="btn whatsapp" style="width:100%" href="https://wa.me/${wppDigits}?text=${encodeURIComponent(`Olá! Vim pela vitrine digital de ${cfg.title || 'sua loja'} e gostaria de mais informações.`)}" target="_blank" rel="noopener noreferrer">
                  💬 Conversar no WhatsApp
                </a>
              </div>
            `
                : ''
            }
            ${
              phone
                ? `
              <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:14px">
                <div style="font-size:12px;font-weight:800;color:#475569;text-transform:uppercase">Telefone</div>
                <div style="font-size:18px;font-weight:800;margin-top:4px">${esc(phone)}</div>
              </div>
            `
                : ''
            }
            <div style="background:#fffbeb;border:1px solid #fde68a;border-radius:12px;padding:14px">
              <div style="font-size:12px;font-weight:800;color:#b45309;text-transform:uppercase">Horários & Informações</div>
              <div style="margin-top:6px;font-size:14px;line-height:1.55;white-space:pre-wrap;color:#78350f">${esc(info)}</div>
              <div style="margin-top:8px;font-size:12.5px;font-weight:700;color:#92400e">Pagamentos: ${esc(paymentNotes)}</div>
            </div>
          </div>
        </div>
      </div>
    `;
    const close = () => {
      $('#modalHost').innerHTML = '';
    };
    $('#closeContactBtn').addEventListener('click', close);
    $('#contactOverlay').addEventListener('click', (e) => {
      if (e.target.id === 'contactOverlay') close();
    });
  }

  async function refreshStoreConfig() {
    try {
      const res = await fetch(
        `/api/v1/public/store/${encodeURIComponent(state.slug)}/config`,
        { cache: 'no-store' }
      );
      if (!res.ok) return;
      const json = await res.json();
      if (json?.data) {
        state.config = json.data;
        applyBranding();
      }
    } catch {
      // Ignore transient network errors
    }
  }

  async function fetchCatalogWithEtag() {
    const headers = {};
    if (state.catalogEtag) {
      headers['If-None-Match'] = state.catalogEtag;
    }
    const res = await fetch(
      `/api/v1/public/store/${encodeURIComponent(state.slug)}/catalog`,
      { headers }
    );
    if (res.status === 304) {
      return { notModified: true };
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const nextEtag = res.headers.get('etag');
    if (nextEtag) {
      state.catalogEtag = nextEtag;
    }
    const json = await res.json();
    const payload = json?.data || {};
    state.categories = Array.isArray(payload.categories) ? payload.categories : [];
    state.items = Array.isArray(payload.items) ? payload.items : [];
    state.hasProducts = Boolean(payload.hasProducts);
    state.hasServices = Boolean(payload.hasServices);
    return { notModified: false };
  }

  async function refreshCatalog() {
    try {
      const res = await fetchCatalogWithEtag();
      if (!res.notModified) {
        applyBranding();
        pruneUnavailableCartItems();
        renderTypeFilterBar();
        renderCategories();
        renderItems();
      }
    } catch {
      // Ignore transient network errors on background refresh
    }
  }

  async function init() {
    $('#openCartBtn').addEventListener('click', () => {
      refreshStoreConfig();
      refreshCatalog();
      renderCartDrawer();
    });
    $('#navContato').addEventListener('click', async () => {
      await refreshStoreConfig();
      openContactModal();
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        refreshStoreConfig();
        refreshCatalog();
      }
    });
    window.addEventListener('focus', () => {
      refreshStoreConfig();
      refreshCatalog();
    });
    $('#navCatalogo').addEventListener('click', () => {
      state.selectedType = 'ALL';
      state.selectedCategoryId = '';
      renderTypeFilterBar();
      renderCategories();
      renderItems();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });

    $('#searchInput').addEventListener('input', renderItems);
    $('#minPriceInput').addEventListener('input', renderItems);
    $('#maxPriceInput').addEventListener('input', renderItems);
    $('#clearFiltersBtn').addEventListener('click', () => {
      $('#searchInput').value = '';
      $('#minPriceInput').value = '';
      $('#maxPriceInput').value = '';
      state.selectedType = 'ALL';
      state.selectedCategoryId = '';
      renderTypeFilterBar();
      renderCategories();
      renderItems();
    });

    if (window.__STOREFRONT_BOOT__) {
      applyBranding();
    }

    try {
      await Promise.all([
        window.__STOREFRONT_BOOT__ ? Promise.resolve() : refreshStoreConfig(),
        fetchCatalogWithEtag(),
      ]);

      applyBranding();
      pruneUnavailableCartItems();
      renderTypeFilterBar();
      renderCategories();
      renderItems();
    } catch (err) {
      console.error('Erro ao carregar catálogo:', err);
      $('#productGrid').innerHTML =
        '<div class="empty-state" style="grid-column:1/-1">Não foi possível carregar o catálogo agora. Atualize a página.</div>';
    }
  }

  init();
})();
