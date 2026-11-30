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

function safeImageUrl(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || /[\x00-\x1F\x7F"'`()<>\\]/.test(trimmed)) return '';
  if (trimmed.startsWith('//')) return '';
  if (/^(?:\.\/|\/media\/|\/assets\/)[A-Za-z0-9_./-]+$/i.test(trimmed)) {
    return trimmed.includes('..') ? '' : trimmed;
  }
  if (/^data:image\/(?:png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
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

const PRIMARY_TABS = Object.freeze([
  { id: 'dashboard', label: 'Painel de Configurações', iconName: 'settings', flag: null },
  { id: 'storefront', label: 'Vitrine Online', iconName: 'globe', flag: null },
  { id: 'conversations', label: 'Atendimentos Ativos', iconName: 'message-square', flag: null },
]);

const ADVANCED_TABS = Object.freeze([
  { id: 'catalog', label: 'Catálogo', iconName: 'layers', flag: null },
  { id: 'appointments', label: 'Agenda', iconName: 'calendar-check', flag: 'bookings' },
  { id: 'orders', label: 'Pedidos', iconName: 'shopping-cart', flag: 'orders' },
  { id: 'channel', label: 'WhatsApp QR', iconName: 'qr-code', flag: null },
]);

const NAV_ITEMS = Object.freeze([...PRIMARY_TABS, ...ADVANCED_TABS]);

/**
 * AppShell (Invariant 1):
 * Executive Dark Cyber Neon header & navigation shell, completely omitted when
 * `shell_enabled: false` so the host architecture room can embed views directly.
 */
class AppShell {
  /**
   * @param {{
   *   brandName?: string,
   *   brandLogoUrl?: string,
   *   activeView?: string,
   *   featureFlags?: Record<string, boolean>,
   *   uiMode?: 'guided' | 'advanced',
   *   partnerName?: string,
   *   partnerLogoUrl?: string
   * }} [options]
   */
  constructor(options = {}) {
    this.brandName = options.brandName || 'AUTON.MAX';
    this.brandLogoUrl = options.brandLogoUrl || './assets/img/logo-autonmax.jpg';
    this.activeView = options.activeView || 'dashboard';
    this.featureFlags = options.featureFlags || {};
    this.uiMode = options.uiMode === 'advanced' ? 'advanced' : 'guided';
    this.partnerName = options.partnerName || 'Meu Negócio';
    this.partnerLogoUrl = options.partnerLogoUrl || this.brandLogoUrl;
  }

  getVisibleNavItems() {
    const base = this.uiMode === 'advanced' ? NAV_ITEMS : PRIMARY_TABS;
    return base.filter((item) => {
      if (!item.flag) return true;
      return this.featureFlags[item.flag] !== false;
    });
  }

  _renderBrandTitle() {
    if (this.brandName === 'AUTON.MAX') {
      return `AUTON<span class="cyber-accent">.MAX</span>`;
    }
    return this.brandName;
  }

  /**
   * Wraps inner view HTML inside the executive shell header/navigation.
   * @param {string} innerHtml
   * @returns {string}
   */
  render(innerHtml) {
    const navButtons = this.getVisibleNavItems()
      .map((item) => {
        const isActive = item.id === this.activeView;
        const activeClass = isActive ? ' active' : '';
        const activeAttr = isActive ? 'data-active="true"' : '';
        return `<button type="button" class="nav-tab-btn${activeClass}" data-nav-view="${item.id}" ${activeAttr}>${icon(item.iconName, { size: 16 })} <span>${item.label}</span></button>`;
      })
      .join('\n');

    const modeLabel = this.uiMode === 'advanced' ? 'Avançado' : 'Guiado';

    return [
      `<div class="autonmax-shell" data-autonmax-shell="true">`,
      `  <header class="home-header">`,
      `    <div class="brand-cluster">`,
      `      <span class="brand-name">${this._renderBrandTitle()}</span>`,
      `    </div>`,
      `    <nav class="top-nav-tabs" aria-label="Navegação principal">`,
      navButtons,
      `    </nav>`,
      `    <div class="user-cluster">`,
      `      <button type="button" class="autonmax-btn autonmax-btn-secondary" data-shell-action="toggle-mode" title="Alternar modo de interface">Modo: ${escapeHtml(modeLabel)}</button>`,
      `      <div class="user-profile-chip" data-partner-chip="true">`,
      `        <img src="${escapeHtml(safeImageUrl(this.partnerLogoUrl))}" alt="${escapeHtml(this.partnerName)}" class="user-avatar" onerror="this.style.display='none'" />`,
      `        <span class="user-name">${escapeHtml(this.partnerName)}</span>`,
      `      </div>`,
      `      <button type="button" class="logout-btn" data-shell-action="logout">${icon('log-out', { size: 16 })} <span>Sair</span></button>`,
      `    </div>`,
      `  </header>`,
      `  <div class="autonmax-main">${innerHtml}</div>`,
      `</div>`,
    ].join('\n');
  }
}

module.exports = { AppShell, NAV_ITEMS, PRIMARY_TABS, ADVANCED_TABS };
