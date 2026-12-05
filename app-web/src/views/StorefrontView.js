'use strict';

const { icon } = require('../components/Icons');
const { CatalogView } = require('./CatalogView');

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
  if (/^data:image\/(?:png|jpeg|jpg|webp|svg\+xml);base64,[A-Za-z0-9+/=\s]+$/i.test(trimmed)) {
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

function safeHttpUrl(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || /[\x00-\x1F\x7F"'`()<>\\]/.test(trimmed)) return '';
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

const ORIGIN_LABELS = Object.freeze({
  STOREFRONT_DIRECT: 'Vitrine Direta',
  WHATSAPP_ASSISTED_STOREFRONT: 'WhatsApp + Vitrine',
  WHATSAPP_DIRECT: 'WhatsApp Direto',
  PANEL_MANUAL: 'Manual (Painel)',
});

const PAYMENT_LABELS = Object.freeze({
  PIX: 'Pix',
  CASH: 'Dinheiro',
  DEBIT_CARD: 'Débito',
  CREDIT_CARD: 'Crédito',
  UNSPECIFIED: 'Não informado',
});

/**
 * StorefrontView (Miolo): Painel completo da Vitrine Online & Checkout com 4 sub-abas:
 * 1. Visão Geral (KPIs, Link, QR Code, Modo Feriado, Publicar)
 * 2. Catálogo Unificado (reutiliza CatalogView)
 * 3. Categorias (CRUD completo)
 * 4. Aparência, WhatsApp (Automático + Override), Chave Pix & Parcelas Máximas
 */
class StorefrontView {
  constructor(ctx) {
    this.ctx = ctx;
    this.catalogView = new CatalogView(ctx);
  }

  getControls() {
    const controls = [
      'storefront_overview',
      'storefront_publish_toggle',
      'storefront_holiday_override',
      'storefront_catalog',
      'storefront_categories',
      'storefront_appearance_payment',
    ];
    if (this.ctx.uiMode === 'advanced') {
      controls.push('storefront_origin_breakdown', 'storefront_payment_audit');
    }
    return controls;
  }

  _renderOverviewTab(data) {
    const cfg = data.config || {};
    const dash = data.dashboard || {};
    const metrics = dash.metrics || {};
    const hours = dash.storeHours || cfg.storeHours || null;
    const summary = dash.catalogSummary || {};
    const publicUrl = safeHttpUrl(dash.publicUrl || cfg.publicUrl || '');
    const published = Boolean(dash.published ?? Number(cfg.published ?? 0) === 1);
    const manualClosed = Number(cfg.manual_closed_override ?? 0) === 1;
    const manualReason = cfg.manual_closed_reason || '';
    const rawQrDataUrl =
      data.qrDataUrl ||
      (publicUrl && typeof this.ctx.ports?.generateQrSvgDataUrl === 'function'
        ? this.ctx.ports.generateQrSvgDataUrl(publicUrl)
        : '');
    const qrDataUrl = safeMediaUrl(rawQrDataUrl);

    const byOrigin = metrics.byOrigin || {};
    const byPayment = metrics.byPaymentMethod || {};
    const topProducts = Array.isArray(metrics.topProducts) ? metrics.topProducts : [];
    const dateFrom = data.dateFrom || '';
    const dateTo = data.dateTo || '';

    const originChips = Object.entries(byOrigin)
      .map(([key, stat]) => {
        const label = ORIGIN_LABELS[key] || key;
        return `<span class="badge-origin">${escapeHtml(label)}: <strong>${Number(stat?.count || 0)}</strong> (${formatPriceBrl(stat?.revenueCents || 0)})</span>`;
      })
      .join('');

    const paymentChips = Object.entries(byPayment)
      .map(([key, stat]) => {
        const label = PAYMENT_LABELS[key] || key;
        return `<span class="badge-payment">${escapeHtml(label)}: <strong>${Number(stat?.count || 0)}x</strong> (${formatPriceBrl(stat?.amountCents || 0)})</span>`;
      })
      .join('');

    const topProductsHtml = topProducts.length
      ? topProducts
          .map(
            (p, idx) =>
              `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 10px;border-radius:10px;background:var(--surface-input);">
                 <span><strong>${idx + 1}.</strong> ${escapeHtml(p.name)}</span>
                 <span style="color:var(--color-primary);font-weight:700;">${Number(p.qty || 0)} un • ${formatPriceBrl(p.revenueCents || 0)}</span>
               </div>`
          )
          .join('')
      : `<div style="color:var(--color-text-muted);font-size:0.9rem;">Ainda sem vendas registradas neste período.</div>`;

    return [
      `<div class="autonmax-card">`,
      `  <div style="display:flex;justify-content:space-between;align-items:center;gap:14px;flex-wrap:wrap;margin-bottom:14px;">`,
      `    <div>`,
      `      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px;">`,
      `        <span class="sf-status-pill ${published ? 'is-ok' : 'is-warn'}" data-sf-publish-badge="true">${published ? 'Vitrine Publicada' : 'Rascunho (Oculta)'}</span>`,
      hours
        ? `        <span class="sf-status-pill ${hours.isOpen ? 'is-ok' : 'is-warn'}">${hours.isOpen ? `Loja Aberta${hours.closesAt ? ` até ${escapeHtml(hours.closesAt)}` : ''}` : `Loja Fechada${hours.nextOpenLabel ? ` • Abre ${escapeHtml(hours.nextOpenLabel)}` : ''}`}</span>`
        : '',
      `      </div>`,
      `      <h3 style="margin:0;font-family:var(--font-heading);">Link Público & QR Code da Loja</h3>`,
      `      <p style="margin:4px 0 0;color:var(--color-text-muted);font-size:0.9rem;">Clientes acessam sem cadastro, montam o carrinho e enviam direto para o seu WhatsApp.</p>`,
      `    </div>`,
      `    <label style="display:inline-flex;align-items:center;gap:10px;cursor:pointer;">`,
      `      <span class="toggle-switch-hero" aria-label="Publicar Vitrine">`,
      `        <input type="checkbox" data-sf-action="toggle-publish" ${published ? 'checked' : ''} />`,
      `        <span class="slider-hero"></span>`,
      `      </span>`,
      `      <span style="font-weight:700;font-size:0.9rem;">${published ? 'Publicada' : 'Oculta'}</span>`,
      `    </label>`,
      `  </div>`,
      `  <div style="display:flex;gap:16px;align-items:center;flex-wrap:wrap;">`,
      `    <div style="flex:1;min-width:240px;display:flex;flex-direction:column;gap:10px;">`,
      `      <div class="sf-link-box">`,
      `        <span class="sf-link-url" data-sf-public-url="true">${escapeHtml(publicUrl || 'Configure o slug na aba Aparência')}</span>`,
      `        <div style="display:flex;gap:8px;flex-wrap:wrap;">`,
      `          <button type="button" class="exec-action-btn" data-sf-action="copy-link">${icon('copy', { size: 15 })} <span>Copiar Link</span></button>`,
      publicUrl
        ? `          <a class="exec-action-btn primary" href="${escapeHtml(publicUrl)}" target="_blank" rel="noopener noreferrer">${icon('external-link', { size: 15 })} <span>Abrir Vitrine</span></a>`
        : '',
      `        </div>`,
      `      </div>`,
      `      <div class="knowledge-card" style="margin:0;">`,
      `        <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:8px;">`,
      `          <strong>Modo Feriado / Pausa Física Temporária</strong>`,
      `          <label style="display:inline-flex;align-items:center;gap:8px;cursor:pointer;">`,
      `            <input type="checkbox" data-sf-holiday-toggle="true" ${manualClosed ? 'checked' : ''} />`,
      `            <span style="font-size:0.88rem;font-weight:700;">Marcar loja física como fechada</span>`,
      `          </label>`,
      `        </div>`,
      `        <div style="display:flex;gap:8px;flex-wrap:wrap;">`,
      `          <input type="text" class="dark-input" style="flex:1;min-width:200px;" data-sf-holiday-reason="true" value="${escapeHtml(manualReason)}" placeholder="Motivo opcional (ex: Feriado Nacional, Inventário)" />`,
      `          <button type="button" class="exec-action-btn primary" data-sf-action="save-holiday">${icon('save', { size: 15 })} <span>Aplicar</span></button>`,
      `        </div>`,
      `      </div>`,
      `    </div>`,
      qrDataUrl
        ? `    <div class="sf-qr-box" data-sf-qr-box="true"><img src="${escapeHtml(qrDataUrl)}" alt="QR Code da Vitrine" /></div>`
        : '',
      `  </div>`,
      `</div>`,
      `<div class="autonmax-card" style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:16px;">`,
      `  <span style="font-weight:700;font-size:0.9rem;">Período dos KPIs:</span>`,
      `  <input type="date" class="wh-time-input" data-sf-date-from="true" value="${escapeHtml(dateFrom)}" aria-label="Data inicial" />`,
      `  <input type="date" class="wh-time-input" data-sf-date-to="true" value="${escapeHtml(dateTo)}" aria-label="Data final" />`,
      `  <button type="button" class="exec-action-btn" data-sf-action="refresh-dashboard">${icon('refresh-cw', { size: 15 })} <span>Filtrar</span></button>`,
      `</div>`,
      `<div class="sf-kpi-grid">`,
      `  <div class="sf-kpi-card">`,
      `    <span class="sf-kpi-label">Pedidos Confirmados</span>`,
      `    <span class="sf-kpi-value">${Number(metrics.totalOrders || 0)}</span>`,
      `    <span class="sf-kpi-sub">Ticket médio: ${formatPriceBrl(metrics.averageTicketCents || 0)}</span>`,
      `  </div>`,
      `  <div class="sf-kpi-card">`,
      `    <span class="sf-kpi-label">Faturamento Total</span>`,
      `    <span class="sf-kpi-value">${formatPriceBrl(metrics.totalRevenueCents || 0)}</span>`,
      `    <span class="sf-kpi-sub">Recente no período</span>`,
      `  </div>`,
      `  <div class="sf-kpi-card">`,
      `    <span class="sf-kpi-label">Fora do Expediente</span>`,
      `    <span class="sf-kpi-value">${Number(metrics.afterHoursCount || 0)}</span>`,
      `    <span class="sf-kpi-sub">${formatPriceBrl(metrics.afterHoursRevenueCents || 0)} capturados 24h</span>`,
      `  </div>`,
      `  <div class="sf-kpi-card">`,
      `    <span class="sf-kpi-label">Itens Publicados</span>`,
      `    <span class="sf-kpi-value">${Number(summary.totalItems || 0)}</span>`,
      `    <span class="sf-kpi-sub">${Number(summary.productsCount || 0)} prod • ${Number(summary.servicesCount || 0)} serv • ${Number(summary.soldOutCount || 0)} esgot.</span>`,
      `  </div>`,
      `</div>`,
      `<div class="pme-v2-grid">`,
      `  <div class="knowledge-card" style="margin:0;">`,
      `    <h4 style="margin:0 0 10px;font-family:var(--font-heading);">Canais de Origem & Pagamentos</h4>`,
      `    <div class="order-meta-badges" style="margin-bottom:10px;">${originChips || '<span style="color:var(--color-text-muted);">Sem dados de origem</span>'}</div>`,
      `    <div class="order-meta-badges">${paymentChips || '<span style="color:var(--color-text-muted);">Sem pagamentos registrados</span>'}</div>`,
      `  </div>`,
      `  <div class="knowledge-card" style="margin:0;">`,
      `    <h4 style="margin:0 0 10px;font-family:var(--font-heading);">Mais Vendidos</h4>`,
      `    <div style="display:flex;flex-direction:column;gap:8px;">${topProductsHtml}</div>`,
      `  </div>`,
      `</div>`,
    ]
      .filter(Boolean)
      .join('\n');
  }

  _renderCategoriesTab(data) {
    const categories = Array.isArray(data.categories) ? data.categories : [];
    const formOpen = Boolean(data.categoryFormOpen);
    const editingCat = data.editingCategory || null;
    const catError = data.categoryError || '';

    const formHtml = formOpen
      ? `<form class="autonmax-card" data-sf-category-form="true" style="display:flex;flex-direction:column;gap:12px;">
           <input type="hidden" name="categoryId" value="${escapeHtml(editingCat?.id || '')}" />
           <h3 style="margin:0;font-family:var(--font-heading);">${editingCat ? 'Editar Categoria' : 'Nova Categoria'}</h3>
           <input type="text" name="name" class="dark-input" placeholder="Nome da categoria *" value="${escapeHtml(editingCat?.name || '')}" required />
           <input type="text" name="description" class="dark-input" placeholder="Descrição (opcional)" value="${escapeHtml(editingCat?.description || '')}" />
           <div class="pme-v2-grid">
             <input type="number" name="sortOrder" class="dark-input" value="${Number(editingCat?.sort_order ?? editingCat?.sortOrder ?? 0)}" placeholder="Ordem de exibição" />
             <select name="active" class="dark-input">
               <option value="1" ${Number(editingCat?.active ?? 1) === 1 ? 'selected' : ''}>Ativa</option>
               <option value="0" ${Number(editingCat?.active ?? 1) === 0 ? 'selected' : ''}>Inativa</option>
             </select>
           </div>
           ${catError ? `<p class="auth-feedback error">${escapeHtml(catError)}</p>` : ''}
           <div style="display:flex;gap:10px;justify-content:flex-end;flex-wrap:wrap;">
             <button type="button" class="exec-action-btn" data-sf-cat-action="close-form">Cancelar</button>
             <button type="submit" class="exec-action-btn primary glow-neon">${icon('save', { size: 16 })} <span>Salvar Categoria</span></button>
           </div>
         </form>`
      : '';

    const rowsHtml = categories.length
      ? categories
          .map(
            (c) => `<tr>
              <td data-label="Nome"><strong>${escapeHtml(c.name)}</strong></td>
              <td data-label="Descrição">${escapeHtml(c.description || '—')}</td>
              <td data-label="Ordem">${Number(c.sort_order ?? c.sortOrder ?? 0)}</td>
              <td data-label="Status"><span class="sf-status-pill ${Number(c.active ?? 1) === 1 ? 'is-ok' : 'is-warn'}">${Number(c.active ?? 1) === 1 ? 'Ativa' : 'Inativa'}</span></td>
              <td data-label="Ações">
                <div style="display:flex;gap:8px;flex-wrap:wrap;">
                  <button type="button" class="exec-action-btn" data-sf-cat-edit="${escapeHtml(c.id)}">Editar</button>
                  <button type="button" class="logout-btn" data-sf-cat-delete="${escapeHtml(c.id)}">${icon('trash-2', { size: 15 })} <span>Excluir</span></button>
                </div>
              </td>
            </tr>`
          )
          .join('\n')
      : `<tr><td colspan="5" style="text-align:center;color:var(--color-text-muted);">Nenhuma categoria cadastrada.</td></tr>`;

    return [
      `<div class="subview-header">`,
      `  <div style="display:flex;align-items:center;gap:10px;">`,
      `    <h3 style="margin:0;font-family:var(--font-heading);">Categorias da Vitrine</h3>`,
      `    <span class="autonmax-status-badge">${categories.length} categoria(s)</span>`,
      `  </div>`,
      `  <button type="button" class="exec-action-btn primary glow-neon" data-sf-cat-action="open-form">${icon('plus-circle', { size: 16 })} <span>+ Nova Categoria</span></button>`,
      `</div>`,
      formHtml,
      `<div class="autonmax-card">`,
      `  <table class="autonmax-table">`,
      `    <thead><tr><th>Nome</th><th>Descrição</th><th>Ordem</th><th>Status</th><th>Ações</th></tr></thead>`,
      `    <tbody>${rowsHtml}</tbody>`,
      `  </table>`,
      `</div>`,
    ]
      .filter(Boolean)
      .join('\n');
  }

  _renderSettingsTab(data) {
    const cfg = data.config || {};
    const dash = data.dashboard || {};
    const effectiveWpp = cfg.effectiveWhatsapp || dash.whatsapp?.effectiveDigits || '';
    const wppSource = cfg.whatsappSource || dash.whatsapp?.source || 'none';
    const connectedSessionPhone =
      cfg.connectedSessionPhone || dash.whatsapp?.connectedSessionPhone || '';
    const maxInstallments = Number(cfg.max_credit_installments ?? 1);
    const pixKeyType = String(cfg.pix_key_type || '').toUpperCase();
    const pendingLogoPreview = data.pendingLogoPreview || null;
    const pendingCoverPreview = data.pendingCoverPreview || null;
    const logoPreviewSrc = safeMediaUrl(pendingLogoPreview || cfg.logo_url || null);
    const coverPreviewSrc = safeMediaUrl(pendingCoverPreview || cfg.cover_url || null);
    const primaryVal = cfg.color_primary || data.defaultColorPrimary || '';
    const accentVal = cfg.color_accent || data.defaultColorAccent || '';
    const noticeEnabled = Number(cfg.notice_enabled ?? 0) === 1;
    const noticeStyle = String(cfg.notice_style || 'INFO').toUpperCase();

    const wppSourceText =
      wppSource === 'override'
        ? `Usando número manual (Override): ${effectiveWpp}`
        : wppSource === 'baileys_session'
          ? `Detectado automaticamente da sessão WhatsApp conectada: ${effectiveWpp}`
          : wppSource === 'phone_fallback'
            ? `Usando telefone comercial de fallback: ${effectiveWpp}`
            : 'Nenhum número de WhatsApp configurado ainda.';

    return [
      `<form class="autonmax-card" data-sf-settings-form="true" style="display:flex;flex-direction:column;gap:14px;">`,
      `  <h3 style="margin:0;font-family:var(--font-heading);">Aparência, WhatsApp & Pagamentos da Vitrine</h3>`,
      `  <div class="pme-v2-grid">`,
      `    <label class="field">`,
      `      <span style="font-size:0.84rem;color:var(--color-text-muted);">Slug da Vitrine (/loja/...)</span>`,
      `      <input type="text" name="slug" class="dark-input" value="${escapeHtml(cfg.slug || '')}" required />`,
      `    </label>`,
      `    <label class="field">`,
      `      <span style="font-size:0.84rem;color:var(--color-text-muted);">Título Público da Loja *</span>`,
      `      <input type="text" name="title" class="dark-input" value="${escapeHtml(cfg.title || '')}" required />`,
      `    </label>`,
      `  </div>`,
      `  <div class="pme-v2-grid">`,
      `    <label class="field">`,
      `      <span style="font-size:0.84rem;color:var(--color-text-muted);">Emoji da Loja no Pedido WhatsApp</span>`,
      `      <input type="text" name="storeEmoji" class="dark-input" maxlength="8" value="${escapeHtml(cfg.store_emoji || '')}" placeholder="Ex: 🍫 ou 🛍️" />`,
      `    </label>`,
      `    <label class="field">`,
      `      <span style="font-size:0.84rem;color:var(--color-text-muted);">Subtítulo da Capa</span>`,
      `      <input type="text" name="subtitle" class="dark-input" value="${escapeHtml(cfg.subtitle || '')}" placeholder="Ex: Chocolates artesanais feitos na hora" />`,
      `    </label>`,
      `  </div>`,
      `  <label class="field">`,
      `    <span style="font-size:0.84rem;color:var(--color-text-muted);">Texto de Boas-vindas (Hero)</span>`,
      `    <textarea name="heroText" rows="2" class="dark-input">${escapeHtml(cfg.hero_text || '')}</textarea>`,
      `  </label>`,
      `  <div class="pme-v2-grid">`,
      `    <div style="display:flex;align-items:center;gap:12px;">`,
      `      <input type="color" name="colorPrimary" class="sf-swatch-input" ${primaryVal ? `value="${escapeHtml(primaryVal)}"` : ''} aria-label="Cor Primária" />`,
      `      <span style="font-size:0.88rem;color:var(--color-text-muted);">Cor Primária (Cabeçalho/Rodapé)</span>`,
      `    </div>`,
      `    <div style="display:flex;align-items:center;gap:12px;">`,
      `      <input type="color" name="colorAccent" class="sf-swatch-input" ${accentVal ? `value="${escapeHtml(accentVal)}"` : ''} aria-label="Cor de Destaque" />`,
      `      <span style="font-size:0.88rem;color:var(--color-text-muted);">Cor de Destaque (Botões)</span>`,
      `    </div>`,
      `  </div>`,
      `  <div class="knowledge-card" style="margin:0;">`,
      `    <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px;">`,
      `      ${icon('globe', { size: 18 })}`,
      `      <strong>Roteamento WhatsApp (Automático + Override)</strong>`,
      `    </div>`,
      `    <p style="margin:0 0 10px;font-size:0.86rem;color:var(--color-text-muted);">${escapeHtml(wppSourceText)}${connectedSessionPhone ? ` (Sessão ativa: ${escapeHtml(connectedSessionPhone)})` : ''}</p>`,
      `    <div class="pme-v2-grid">`,
      `      <label class="field">`,
      `        <span style="font-size:0.84rem;color:var(--color-text-muted);">WhatsApp Override (opcional — vazio usa sessão ativa)</span>`,
      `        <input type="text" name="whatsappOverride" class="dark-input" value="${escapeHtml(cfg.whatsapp_override || '')}" placeholder="Ex: 5511999990000" />`,
      `      </label>`,
      `      <label class="field">`,
      `        <span style="font-size:0.84rem;color:var(--color-text-muted);">Telefone Comercial</span>`,
      `        <input type="text" name="phone" class="dark-input" value="${escapeHtml(cfg.phone || '')}" placeholder="(11) 3333-4444" />`,
      `      </label>`,
      `    </div>`,
      `  </div>`,
      `  <div class="knowledge-card" style="margin:0;">`,
      `    <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px;">`,
      `      ${icon('credit-card', { size: 18 })}`,
      `      <strong>Chave Pix & Parcelamento no Crédito</strong>`,
      `    </div>`,
      `    <div class="pme-v2-grid">`,
      `      <select name="pixKeyType" class="dark-input" aria-label="Tipo de Chave Pix">`,
      `        <option value="">Tipo de Chave Pix (nenhum)</option>`,
      `        <option value="CPF" ${pixKeyType === 'CPF' ? 'selected' : ''}>CPF</option>`,
      `        <option value="CNPJ" ${pixKeyType === 'CNPJ' ? 'selected' : ''}>CNPJ</option>`,
      `        <option value="EMAIL" ${pixKeyType === 'EMAIL' ? 'selected' : ''}>E-mail</option>`,
      `        <option value="PHONE" ${pixKeyType === 'PHONE' ? 'selected' : ''}>Telefone</option>`,
      `        <option value="EVP" ${pixKeyType === 'EVP' ? 'selected' : ''}>Chave Aleatória (EVP)</option>`,
      `      </select>`,
      `      <input type="text" name="pixKey" class="dark-input" value="${escapeHtml(cfg.pix_key || '')}" placeholder="Chave Pix oficial (enviada nos recibos)" />`,
      `    </div>`,
      `    <div class="pme-v2-grid" style="margin-top:10px;">`,
      `      <label class="field">`,
      `        <span style="font-size:0.84rem;color:var(--color-text-muted);">Nome / Razão Social (Titular Pix — opcional)</span>`,
      `        <input type="text" name="pixHolderName" class="dark-input" value="${escapeHtml(cfg.pix_holder_name || '')}" placeholder="Nome ou Razão Social do favorecido" />`,
      `      </label>`,
      `      <label class="field">`,
      `        <span style="font-size:0.84rem;color:var(--color-text-muted);">Parcelas Máximas no Crédito sem Juros (1 a 24x)</span>`,
      `        <input type="number" name="maxCreditInstallments" class="dark-input" min="1" max="24" value="${maxInstallments}" />`,
      `      </label>`,
      `    </div>`,
      `  </div>`,
      `  <div class="pme-v2-grid">`,
      `    <div class="knowledge-card" style="margin:0;">`,
      `      <strong>Logo da Vitrine (WebP / PNG / SVG)</strong>`,
      `      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px;">`,
      `        <label class="exec-action-btn" style="cursor:pointer;">`,
      `          ${icon('upload', { size: 15 })} <span>Selecionar Logo</span>`,
      `          <input type="file" accept="image/png,image/jpeg,image/webp,image/svg+xml" style="display:none;" data-sf-media-file="logo" />`,
      `        </label>`,
      logoPreviewSrc
        ? `        <button type="button" class="logout-btn" data-sf-remove-media="logo">${icon('trash-2', { size: 15 })} <span>Remover Logo</span></button>`
        : '',
      `      </div>`,
      logoPreviewSrc
        ? `      <div class="sf-media-preview-box"><img src="${escapeHtml(logoPreviewSrc)}" alt="Logo da Vitrine" /><span style="font-size:0.82rem;color:var(--color-text-muted);">${pendingLogoPreview ? 'Pronta para envio ao salvar.' : 'Logo publicada.'}</span></div>`
        : '',
      `    </div>`,
      `    <div class="knowledge-card" style="margin:0;">`,
      `      <strong>Imagem de Capa / Banner (WebP)</strong>`,
      `      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px;">`,
      `        <label class="exec-action-btn" style="cursor:pointer;">`,
      `          ${icon('upload', { size: 15 })} <span>Selecionar Capa</span>`,
      `          <input type="file" accept="image/png,image/jpeg,image/webp" style="display:none;" data-sf-media-file="cover" />`,
      `        </label>`,
      coverPreviewSrc
        ? `        <button type="button" class="logout-btn" data-sf-remove-media="cover">${icon('trash-2', { size: 15 })} <span>Remover Capa</span></button>`
        : '',
      `      </div>`,
      coverPreviewSrc
        ? `      <div class="sf-media-preview-box"><img src="${escapeHtml(coverPreviewSrc)}" alt="Capa da Vitrine" /><span style="font-size:0.82rem;color:var(--color-text-muted);">${pendingCoverPreview ? 'Pronta para envio ao salvar.' : 'Capa publicada.'}</span></div>`
        : '',
      `    </div>`,
      `  </div>`,
      `  <div class="knowledge-card" style="margin:0;">`,
      `    <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px;">`,
      `      ${icon('file-text', { size: 18 })}`,
      `      <strong>Quadro de Aviso na Vitrine</strong>`,
      `    </div>`,
      `    <div class="pme-v2-grid">`,
      `      <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-size:0.9rem;">`,
      `        <input type="checkbox" name="noticeEnabled" ${noticeEnabled ? 'checked' : ''} />`,
      `        <span>Exibir quadro de aviso na vitrine</span>`,
      `      </label>`,
      `      <label class="field">`,
      `        <span style="font-size:0.84rem;color:var(--color-text-muted);">Estilo Visual</span>`,
      `        <select name="noticeStyle" class="dark-input" aria-label="Estilo do Quadro de Aviso">`,
      `          <option value="INFO" ${noticeStyle === 'INFO' ? 'selected' : ''}>Informativo</option>`,
      `          <option value="HIGHLIGHT" ${noticeStyle === 'HIGHLIGHT' ? 'selected' : ''}>Destaque</option>`,
      `          <option value="WARNING" ${noticeStyle === 'WARNING' ? 'selected' : ''}>Alerta</option>`,
      `        </select>`,
      `      </label>`,
      `    </div>`,
      `    <label class="field" style="margin-top:10px;">`,
      `      <span style="font-size:0.84rem;color:var(--color-text-muted);">Título do Aviso (opcional, máx. 120 caracteres)</span>`,
      `      <input type="text" name="noticeTitle" class="dark-input" maxlength="120" value="${escapeHtml(cfg.notice_title || '')}" placeholder="Ex.: Aviso de Natal" />`,
      `    </label>`,
      `    <label class="field" style="margin-top:10px;">`,
      `      <span style="font-size:0.84rem;color:var(--color-text-muted);">Mensagem do Aviso (máx. 600 caracteres)</span>`,
      `      <textarea name="noticeMessage" rows="3" maxlength="600" class="dark-input" placeholder="Ex.: Pedidos de Natal até 22/12!">${escapeHtml(cfg.notice_message || '')}</textarea>`,
      `    </label>`,
      `  </div>`,
      `  <label class="field">`,
      `    <span style="font-size:0.84rem;color:var(--color-text-muted);">Horários & Informações de Atendimento (Fale Conosco)</span>`,
      `    <textarea name="contactInfo" rows="2" class="dark-input">${escapeHtml(cfg.contact_info || '')}</textarea>`,
      `  </label>`,
      `  <label class="field">`,
      `    <span style="font-size:0.84rem;color:var(--color-text-muted);">Texto do Rodapé</span>`,
      `    <input type="text" name="footerText" class="dark-input" value="${escapeHtml(cfg.footer_text || '')}" />`,
      `  </label>`,
      `  <div style="display:flex;justify-content:flex-end;">`,
      `    <button type="submit" class="exec-action-btn primary glow-neon">${icon('save', { size: 16 })} <span>Salvar Configurações da Vitrine</span></button>`,
      `  </div>`,
      `</form>`,
    ]
      .filter(Boolean)
      .join('\n');
  }

  render(data = {}) {
    const mode = this.ctx.uiMode;
    const activeTab = data.activeTab || 'overview';
    const feedback = data.feedback || null;
    const categories = Array.isArray(data.categories) ? data.categories : [];
    const catalogData = data.catalog || { items: [], categories };

    const tabs = [
      { id: 'overview', label: 'Visão Geral & KPIs', iconName: 'globe' },
      { id: 'catalog', label: 'Catálogo Unificado', iconName: 'layers' },
      { id: 'categories', label: `Categorias (${categories.length})`, iconName: 'tag' },
      { id: 'settings', label: 'Aparência & Pagamentos', iconName: 'credit-card' },
    ];

    const subtabsHtml = tabs
      .map(
        (t) =>
          `<button type="button" class="sf-subtab-btn${activeTab === t.id ? ' active' : ''}" data-sf-tab="${t.id}">${icon(t.iconName, { size: 16 })} <span>${t.label}</span></button>`
      )
      .join('\n');

    let tabBody = '';
    if (activeTab === 'catalog') {
      tabBody = this.catalogView.renderCatalogContent(
        {
          ...(Array.isArray(catalogData) ? { items: catalogData } : catalogData),
          categories,
        },
        { embedded: true, showBackButton: false }
      );
    } else if (activeTab === 'categories') {
      tabBody = this._renderCategoriesTab(data);
    } else if (activeTab === 'settings') {
      tabBody = this._renderSettingsTab(data);
    } else {
      tabBody = this._renderOverviewTab(data);
    }

    return [
      `<section data-view="storefront" data-ui-mode="${mode}" data-sf-active-tab="${escapeHtml(activeTab)}">`,
      `  <div class="subview-header">`,
      `    <button type="button" class="exec-action-btn" data-nav-view="dashboard">${icon('arrow-left', { size: 16 })} <span>Voltar ao Painel PME</span></button>`,
      `    <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">`,
      `      <h2 style="margin:0;font-family:var(--font-heading);">Vitrine Online & Checkout</h2>`,
      `    </div>`,
      `  </div>`,
      `  <nav class="sf-subtabs" aria-label="Sub-abas da Vitrine">${subtabsHtml}</nav>`,
      feedback
        ? `  <p class="auth-feedback ${feedback.ok ? 'success' : 'error'}" data-sf-feedback="true" style="margin-bottom:14px;">${escapeHtml(feedback.message)}</p>`
        : '',
      tabBody,
      `</section>`,
    ]
      .filter(Boolean)
      .join('\n');
  }
}

module.exports = { StorefrontView };
