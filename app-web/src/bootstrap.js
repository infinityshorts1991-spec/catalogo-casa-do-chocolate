'use strict';

const { mountAutonmaxUI } = require('./config/FrontendInitConfig');
const { AuthScreen } = require('./components/AuthScreen');
const { WhatsAppQrModal } = require('./components/WhatsAppQrModal');
const {
  RealtimeStreamClient,
  shouldViewHandleEvent,
} = require('./sync/RealtimeStreamClient');

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Falha ao ler arquivo'));
    reader.readAsDataURL(file);
  });
}

function getLocalDateStr(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function parsePriceBrlToCents(raw) {
  let clean = String(raw || '0')
    .replace(/[^\d.,-]/g, '')
    .trim();
  if (clean.includes(',') && clean.includes('.')) {
    clean = clean.replace(/\./g, '').replace(',', '.');
  } else {
    clean = clean.replace(',', '.');
  }
  const num = Number(clean);
  return Number.isFinite(num) && num >= 0 ? Math.round(num * 100) : NaN;
}

const API_BASE_URL_STORAGE_KEY = 'autonmax_api_base_url';

function normalizeApiBaseUrl(raw) {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (!/^https?:\/\//i.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return trimmed;
}

function isCapacitorOrLocalWebView() {
  if (typeof window === 'undefined') return false;
  if (window.Capacitor && typeof window.Capacitor.isNativePlatform === 'function' && window.Capacitor.isNativePlatform()) {
    return true;
  }
  const proto = String(window.location?.protocol || '');
  const host = String(window.location?.hostname || '');
  const port = String(window.location?.port || '');
  return (
    proto === 'capacitor:' ||
    proto === 'file:' ||
    (proto === 'https:' && host === 'localhost' && !port)
  );
}

function resolveInitialApiBaseUrl() {
  try {
    const saved = window.localStorage?.getItem(API_BASE_URL_STORAGE_KEY);
    if (saved && saved.trim()) {
      return normalizeApiBaseUrl(saved);
    }
  } catch {
    // Ignore storage read errors
  }
  const buildUrl = window.__AUTONMAX_BUILD_CONFIG__?.apiBaseUrl;
  if (buildUrl && String(buildUrl).trim()) {
    return normalizeApiBaseUrl(buildUrl);
  }
  return '';
}

/**
 * Browser entrypoint that mounts the full-screen AuthScreen until authenticated,
 * mounts AUTON.MAX into `#autonmax-root`, and wires all operational views to `/api/v1/*`.
 */
function initBrowserApp() {
  if (typeof document === 'undefined') return null;

  const root = document.getElementById('autonmax-root');
  if (!root) return null;

  const authMount = document.getElementById('autonmax-auth');
  const modalMount = document.getElementById('autonmax-modal');
  const authScreen = new AuthScreen();
  const waModal = new WhatsAppQrModal();

  const nativeShell = isCapacitorOrLocalWebView();
  const initialApiBaseUrl = resolveInitialApiBaseUrl();

  const state = {
    token: null,
    partner: null,
    apiBaseUrl: initialApiBaseUrl,
    isNativeShell: nativeShell,
    authMode: 'login',
    authMessage: '',
    authError: '',
    sessionKey: null,
    qrPollTimer: null,
    waModalOpen: false,
    waModalData: {
      open: false,
      status: 'DISCONNECTED',
      qrCodeBase64: null,
      phoneNumber: null,
      sessionKey: null,
    },
    catalogItems: [],
    catalogFilter: 'SERVICE',
    catalogSearch: '',
    catalogFormOpen: false,
    catalogEditingItem: null,
    catalogFormError: '',
    catalogPendingPhotoDataUrl: null,
    catalogPhotoRemoved: false,
    sfTab: 'overview',
    sfConfig: null,
    sfDashboard: null,
    sfCategories: [],
    sfDateFrom: '',
    sfDateTo: '',
    sfCatFormOpen: false,
    sfEditingCat: null,
    sfCatError: '',
    sfFeedback: null,
    sfPendingLogoDataUrl: null,
    sfPendingCoverDataUrl: null,
    sfLogoRemoved: false,
    sfCoverRemoved: false,
    appointments: [],
    orders: [],
    conversations: [],
    selectedConvId: null,
    convMessages: [],
    aiTestResult: null,
    pmeSaveFeedback: null,
    specializeDifferentiators: '',
    specializing: false,
    specializeFeedback: null,
    appointmentsCount: 0,
    appointmentsTodayCount: 0,
    ordersCount: 0,
    ordersTodayCount: 0,
    waStatus: 'DISCONNECTED',
    hasDirtyForm: false,
    pendingRealtimeRefresh: false,
    realtimeHydrating: false,
    realtimeTimer: null,
    focusoutTimer: null,
  };

  function clearRealtimeTimers() {
    if (state.realtimeTimer) {
      clearTimeout(state.realtimeTimer);
      state.realtimeTimer = null;
    }
    if (state.focusoutTimer) {
      clearTimeout(state.focusoutTimer);
      state.focusoutTimer = null;
    }
  }

  function isUserEditingUnsafeToRerender() {
    if (typeof document !== 'undefined') {
      const activeEl = document.activeElement;
      if (activeEl && root.contains(activeEl)) {
        const tag = String(activeEl.tagName || '').toUpperCase();
        if (
          tag === 'INPUT' ||
          tag === 'TEXTAREA' ||
          tag === 'SELECT' ||
          activeEl.isContentEditable
        ) {
          return true;
        }
      }
    }

    if (
      state.catalogFormOpen === true ||
      Boolean(state.catalogPendingPhotoDataUrl) ||
      state.catalogPhotoRemoved === true
    ) {
      return true;
    }

    if (
      Boolean(state.sfPendingLogoDataUrl) ||
      Boolean(state.sfPendingCoverDataUrl) ||
      state.sfLogoRemoved === true ||
      state.sfCoverRemoved === true
    ) {
      return true;
    }

    if (ui.activeView === 'conversations') {
      const opInput = root.querySelector('[data-operator-form] input[name="text"]');
      if (opInput && String(opInput.value || '').trim().length > 0) {
        return true;
      }
    }

    if (ui.activeView === 'storefront') {
      const catForm = root.querySelector('[data-sf-category-form]');
      if (catForm) {
        const catName = String(catForm.querySelector('[name="name"]')?.value || '').trim();
        const catDesc = String(catForm.querySelector('[name="description"]')?.value || '').trim();
        if (catName.length > 0 || catDesc.length > 0 || state.hasDirtyForm === true) {
          return true;
        }
      }
    }

    if (
      state.hasDirtyForm === true &&
      (ui.activeView === 'dashboard' || ui.activeView === 'storefront')
    ) {
      return true;
    }

    return false;
  }

  function captureScrollPosition() {
    const windowY = typeof window !== 'undefined' ? Number(window.scrollY || 0) : 0;
    let msgBoxFound = false;
    let msgWasAtBottom = false;
    let msgScrollTop = 0;
    if (ui.activeView === 'conversations') {
      const msgBox = root.querySelector('[data-conv-history] div[style*="overflow-y"]');
      if (msgBox) {
        msgBoxFound = true;
        msgScrollTop = Number(msgBox.scrollTop || 0);
        msgWasAtBottom =
          Number(msgBox.scrollHeight || 0) -
            msgScrollTop -
            Number(msgBox.clientHeight || 0) <
          48;
      }
    }
    return { windowY, msgBoxFound, msgWasAtBottom, msgScrollTop };
  }

  function restoreScrollPosition(snap) {
    if (!snap) return;
    if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
      window.scrollTo(0, snap.windowY || 0);
    }
    if (snap.msgBoxFound && ui.activeView === 'conversations') {
      const nextMsgBox = root.querySelector('[data-conv-history] div[style*="overflow-y"]');
      if (nextMsgBox) {
        nextMsgBox.scrollTop = snap.msgWasAtBottom
          ? nextMsgBox.scrollHeight
          : snap.msgScrollTop;
      }
    }
  }

  function stopQrPolling() {
    if (state.qrPollTimer) {
      clearTimeout(state.qrPollTimer);
      state.qrPollTimer = null;
    }
  }

  function scheduleQrPolling() {
    stopQrPolling();
    const needsQrPoll = state.waModalOpen || ui.activeView === 'channel';
    if (!needsQrPoll || !state.token || !state.sessionKey) return;
    state.qrPollTimer = setTimeout(() => {
      state.qrPollTimer = null;
      refreshWaQr({ wait: false });
    }, 1500);
  }

  function buildApiUrl(path) {
    const p = String(path || '');
    if (/^https?:\/\//i.test(p)) return p;
    const base = state.apiBaseUrl || '';
    if (!base) return p;
    return `${base}${p.startsWith('/') ? p : `/${p}`}`;
  }

  function setApiBaseUrl(rawUrl) {
    const normalized = normalizeApiBaseUrl(rawUrl);
    state.apiBaseUrl = normalized;
    try {
      if (normalized) {
        window.localStorage?.setItem(API_BASE_URL_STORAGE_KEY, normalized);
      } else {
        window.localStorage?.removeItem(API_BASE_URL_STORAGE_KEY);
      }
    } catch {
      // Ignore storage write errors
    }
    if (ui && typeof ui.setBaseUrl === 'function') {
      ui.setBaseUrl(normalized || window.location.origin);
    }
  }

  async function openAuthenticatedPdf(url, filename) {
    if (!state.token) return { ok: false, error: 'UNAUTHORIZED' };
    const res = await fetch(buildApiUrl(url), {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${state.token}`,
        Accept: 'application/pdf',
      },
    });
    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      throw new Error(errJson?.error?.message || `Falha ao gerar PDF (HTTP ${res.status})`);
    }
    const blob = await res.blob();
    const blobUrl = URL.createObjectURL(blob);
    const popup = window.open(blobUrl, '_blank', 'noopener,noreferrer');
    if (!popup) {
      const link = document.createElement('a');
      link.href = blobUrl;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
    }
    setTimeout(() => {
      try {
        URL.revokeObjectURL(blobUrl);
      } catch {
        // Ignore cleanup errors
      }
    }, 60_000);
    return { ok: true, filename };
  }

  const ui = mountAutonmaxUI(root, {
    shell_enabled: true,
    ui_mode: 'guided',
    baseUrl: state.apiBaseUrl || window.location.origin,
    apiBaseUrl: state.apiBaseUrl || window.location.origin,
    output_actions: {
      async exportAppointmentsPdf({ partnerId, dateStr }) {
        if (!state.token || !partnerId) return { ok: false };
        const safeDate = dateStr || getLocalDateStr();
        return openAuthenticatedPdf(
          `/api/v1/partners/${encodeURIComponent(partnerId)}/appointments/pdf?date=${encodeURIComponent(safeDate)}`,
          `agenda_${safeDate}.pdf`
        );
      },
      async exportOrdersPdf({ partnerId, dateStr }) {
        if (!state.token || !partnerId) return { ok: false };
        const safeDate = dateStr || getLocalDateStr();
        return openAuthenticatedPdf(
          `/api/v1/partners/${encodeURIComponent(partnerId)}/orders/pdf?date=${encodeURIComponent(safeDate)}`,
          `pedidos_${safeDate}.pdf`
        );
      },
    },
  });

  async function apiFetch(path, options = {}) {
    const headers = {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    };
    if (state.token) {
      headers.Authorization = `Bearer ${state.token}`;
    }
    const res = await fetch(buildApiUrl(path), { ...options, headers });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.ok === false) {
      const err = new Error(json?.error?.message || `HTTP ${res.status}`);
      err.status = res.status;
      err.code = json?.error?.code || null;
      throw err;
    }
    return json.data;
  }

  async function persistLocalSnapshot() {
    try {
      if (state.partner) {
        await ui.ports.storage.set('partner_config', 'active_partner', {
          id: 'active_partner',
          partner: state.partner,
          savedAt: Date.now(),
        });
      }
      if (Array.isArray(state.catalogItems) && state.catalogItems.length > 0) {
        for (const item of state.catalogItems) {
          if (item && item.id) {
            await ui.ports.storage.upsert('catalog_items', item);
          }
        }
      }
    } catch {
      // Non-fatal offline cache write error
    }
  }

  async function rehydrateLocalSnapshot() {
    try {
      const cached = await ui.ports.storage.get('partner_config', 'active_partner');
      if (!cached || !cached.partner) return false;
      state.partner = cached.partner;
      const cachedCatalog = await ui.ports.storage.query('catalog_items').catch(() => []);
      if (Array.isArray(cachedCatalog) && cachedCatalog.length > 0) {
        state.catalogItems = cachedCatalog;
      }
      return true;
    } catch {
      return false;
    }
  }

  function renderAuthGate() {
    const isAuthenticated = Boolean(state.token && state.partner);
    if (isAuthenticated) {
      if (authMount) {
        authMount.innerHTML = '';
        authMount.classList.add('is-hidden');
      }
      root.classList.remove('is-hidden');
      ui.render({
        shell: {
          partnerName:
            state.partner.displayName ||
            state.partner.display_name ||
            state.partner.email,
          partnerLogoUrl:
            state.partner.logoDataUrl ||
            state.partner.logo_data_url ||
            './assets/img/logo-autonmax.jpg',
        },
      });
      return;
    }

    root.classList.add('is-hidden');
    if (authMount) {
      authMount.classList.remove('is-hidden');
      authMount.innerHTML = authScreen.render({
        mode: state.authMode,
        error: state.authError,
        message: state.authMessage,
        apiBaseUrl: state.apiBaseUrl,
        showServerConfig: state.isNativeShell && !state.apiBaseUrl,
      });
    }
  }

  function renderWaModal() {
    if (!modalMount) return;
    modalMount.innerHTML = waModal.render({
      ...state.waModalData,
      open: state.waModalOpen,
    });
  }

  function renderCatalogState() {
    ui.render({
      catalog: {
        items: state.catalogItems,
        categories: state.sfCategories,
        filterType: state.catalogFilter,
        searchQuery: state.catalogSearch,
        formOpen: state.catalogFormOpen,
        editingItem: state.catalogEditingItem,
        formError: state.catalogFormError,
        pendingPhotoPreview: state.catalogPendingPhotoDataUrl,
        photoRemoved: state.catalogPhotoRemoved,
      },
    });
  }

  function renderStorefrontState() {
    const publicUrl =
      state.sfDashboard?.publicUrl || state.sfConfig?.publicUrl || '';
    const qrDataUrl =
      publicUrl && typeof ui.ports?.generateQrSvgDataUrl === 'function'
        ? ui.ports.generateQrSvgDataUrl(publicUrl)
        : '';
    const effectiveConfig = state.sfConfig
      ? {
          ...state.sfConfig,
          logo_url: state.sfLogoRemoved ? null : state.sfConfig.logo_url,
          cover_url: state.sfCoverRemoved ? null : state.sfConfig.cover_url,
        }
      : null;

    ui.render({
      storefront: {
        activeTab: state.sfTab,
        config: effectiveConfig,
        dashboard: state.sfDashboard,
        categories: state.sfCategories,
        dateFrom: state.sfDateFrom,
        dateTo: state.sfDateTo,
        categoryFormOpen: state.sfCatFormOpen,
        editingCategory: state.sfEditingCat,
        categoryError: state.sfCatError,
        feedback: state.sfFeedback,
        pendingLogoPreview: state.sfPendingLogoDataUrl,
        pendingCoverPreview: state.sfPendingCoverDataUrl,
        qrDataUrl,
        defaultColorPrimary: '#4a2511',
        defaultColorAccent: '#d97706',
        catalog: {
          items: state.catalogItems,
          categories: state.sfCategories,
          filterType: state.catalogFilter,
          searchQuery: state.catalogSearch,
          formOpen: state.catalogFormOpen,
          editingItem: state.catalogEditingItem,
          formError: state.catalogFormError,
          pendingPhotoPreview: state.catalogPendingPhotoDataUrl,
          photoRemoved: state.catalogPhotoRemoved,
        },
      },
    });
  }

  function renderCurrentCatalogOrStorefront() {
    if (ui.activeView === 'storefront') {
      renderStorefrontState();
    } else {
      renderCatalogState();
    }
  }

  function syncCatalogFormDraft() {
    const form = root.querySelector('[data-catalog-form]');
    if (!form) return;
    const fd = new FormData(form);
    const prev = state.catalogEditingItem || {};
    const priceCents = parsePriceBrlToCents(fd.get('priceBrl'));
    const rawPromo = String(fd.get('promoPriceBrl') || '').trim();
    const promoPriceCents = rawPromo ? parsePriceBrlToCents(rawPromo) : null;
    const trackStock = Boolean(form.querySelector('[data-catalog-stock-toggle]')?.checked);
    state.catalogEditingItem = {
      ...prev,
      id: String(fd.get('itemId') || prev.id || '').trim(),
      name: String(fd.get('name') || ''),
      type: String(fd.get('type') || prev.type || 'PRODUCT').toUpperCase(),
      priceCents: Number.isFinite(priceCents) ? priceCents : prev.priceCents ?? 0,
      promoPriceCents: Number.isFinite(promoPriceCents) ? promoPriceCents : null,
      durationMinutes: Number(fd.get('durationMinutes') || prev.durationMinutes || 30),
      categoryId: String(fd.get('categoryId') || '') || null,
      category: String(fd.get('category') || ''),
      sku: String(fd.get('sku') || ''),
      brand: String(fd.get('brand') || ''),
      description: String(fd.get('description') || ''),
      trackStock,
      stockQuantity: trackStock ? Number(fd.get('stockQuantity') || 0) : null,
    };
  }

  function syncSfSettingsDraft() {
    const form = root.querySelector('[data-sf-settings-form]');
    if (!form || !state.sfConfig) return;
    const fd = new FormData(form);
    const noticeEnabled = Boolean(form.querySelector('[name="noticeEnabled"]')?.checked);
    state.sfConfig = {
      ...state.sfConfig,
      slug: String(fd.get('slug') || state.sfConfig.slug || ''),
      title: String(fd.get('title') || state.sfConfig.title || ''),
      store_emoji: String(fd.get('storeEmoji') || state.sfConfig.store_emoji || ''),
      subtitle: String(fd.get('subtitle') || ''),
      hero_text: String(fd.get('heroText') || ''),
      color_primary: String(fd.get('colorPrimary') || state.sfConfig.color_primary || ''),
      color_accent: String(fd.get('colorAccent') || state.sfConfig.color_accent || ''),
      whatsapp_override: String(fd.get('whatsappOverride') || ''),
      phone: String(fd.get('phone') || ''),
      pix_key_type: String(fd.get('pixKeyType') || ''),
      pix_key: String(fd.get('pixKey') || ''),
      pix_holder_name: String(fd.get('pixHolderName') || ''),
      max_credit_installments: Number(fd.get('maxCreditInstallments') || 1),
      notice_enabled: noticeEnabled ? 1 : 0,
      notice_title: String(fd.get('noticeTitle') || ''),
      notice_message: String(fd.get('noticeMessage') || ''),
      notice_style: String(fd.get('noticeStyle') || state.sfConfig.notice_style || 'INFO'),
      contact_info: String(fd.get('contactInfo') || ''),
      footer_text: String(fd.get('footerText') || ''),
    };
  }

  function renderConversationsState() {
    ui.render({
      conversations: {
        items: state.conversations,
        selectedConversationId: state.selectedConvId,
        messages: state.convMessages,
      },
    });
  }

  async function refreshWaQr({ force = false, wait = false } = {}) {
    if (!state.token || !state.partner) return;
    try {
      if (!state.sessionKey) {
        const sess = await apiFetch('/api/v1/channels/sessions', {
          method: 'POST',
          body: JSON.stringify({ partnerId: state.partner.id, lineId: 'default' }),
        });
        state.sessionKey = sess.sessionKey;
      }

      const qs = new URLSearchParams();
      if (force) qs.set('force', 'true');
      if (wait) qs.set('wait', 'true');
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      const qrData = await apiFetch(
        `/api/v1/channels/sessions/${encodeURIComponent(state.sessionKey)}/qr${suffix}`
      );

      state.waModalData = {
        open: state.waModalOpen,
        sessionKey: qrData.sessionKey || state.sessionKey,
        status: qrData.status || 'DISCONNECTED',
        qrCodeBase64: qrData.qrCodeBase64 || null,
        phoneNumber: qrData.phoneNumber || null,
      };
      renderWaModal();

      if (ui.activeView === 'channel') {
        ui.render({ channel: qrData });
      } else if (ui.activeView === 'dashboard') {
        state.waStatus = state.waModalData.status;
        if (state.waModalOpen || isUserEditingUnsafeToRerender()) {
          const waStatusEl = root.querySelector('[data-wa-status-label]');
          if (waStatusEl) {
            waStatusEl.textContent =
              state.waStatus === 'CONNECTED'
                ? 'Conectado (Socket Ativo)'
                : state.waStatus === 'PAIRING_READY'
                  ? 'Pronto para parear'
                  : state.waStatus === 'STANDBY'
                    ? 'Standby'
                    : 'Desconectado';
          }
          state.pendingRealtimeRefresh = true;
        } else {
          renderDashboardLocal();
        }
      }

      if (
        qrData.status !== 'CONNECTED' &&
        qrData.status !== 'STANDBY' &&
        qrData.status !== 'DISCONNECTED'
      ) {
        scheduleQrPolling();
      } else {
        stopQrPolling();
      }
    } catch {
      renderWaModal();
    }
  }

  async function runSafeRealtimeRefresh() {
    if (!state.token || !state.partner) return;
    if (state.realtimeHydrating) {
      state.pendingRealtimeRefresh = true;
      return;
    }
    if (isUserEditingUnsafeToRerender()) {
      state.pendingRealtimeRefresh = true;
      return;
    }
    state.pendingRealtimeRefresh = false;
    state.realtimeHydrating = true;
    try {
      await hydrateActiveView({ silent: true });
    } finally {
      state.realtimeHydrating = false;
      if (state.pendingRealtimeRefresh && !isUserEditingUnsafeToRerender()) {
        scheduleRealtimeRefresh('pending_flush');
      }
    }
  }

  function scheduleRealtimeRefresh(_reason = 'sse') {
    if (!state.token || !state.partner) return;
    if (state.realtimeTimer) {
      clearTimeout(state.realtimeTimer);
    }
    state.realtimeTimer = setTimeout(() => {
      state.realtimeTimer = null;
      runSafeRealtimeRefresh();
    }, 400);
  }

  function flushPendingRealtimeRefresh() {
    if (state.pendingRealtimeRefresh && !isUserEditingUnsafeToRerender()) {
      scheduleRealtimeRefresh('post_edit_flush');
    }
  }

  const realtimeClient = new RealtimeStreamClient({
    getBaseUrl: () => state.apiBaseUrl || '',
    getToken: () => state.token,
    onEvent: (evt) => {
      const eventType = evt?.event;
      if (!eventType || eventType === 'connected') return;

      if (
        (eventType === 'channel.qr_updated' || eventType === 'channel.status_changed') &&
        (state.waModalOpen || ui.activeView === 'channel')
      ) {
        refreshWaQr({ wait: false });
        return;
      }

      if (
        shouldViewHandleEvent(ui.activeView, eventType, {
          waModalOpen: state.waModalOpen,
        })
      ) {
        scheduleRealtimeRefresh(eventType);
      }
    },
  });

  async function executeLogout() {
    realtimeClient.stop();
    clearRealtimeTimers();
    stopQrPolling();
    state.waModalOpen = false;
    state.hasDirtyForm = false;
    state.pendingRealtimeRefresh = false;
    renderWaModal();
    await ui.ports.secureAuth.clearToken();
    await ui.ports.storage.remove('partner_config', 'active_partner').catch(() => { });
    state.token = null;
    state.partner = null;
    state.sessionKey = null;
    state.catalogItems = [];
    state.catalogPendingPhotoDataUrl = null;
    state.catalogPhotoRemoved = false;
    state.sfConfig = null;
    state.sfDashboard = null;
    state.sfCategories = [];
    state.sfCatFormOpen = false;
    state.sfEditingCat = null;
    state.sfCatError = '';
    state.sfFeedback = null;
    state.sfPendingLogoDataUrl = null;
    state.sfPendingCoverDataUrl = null;
    state.sfLogoRemoved = false;
    state.sfCoverRemoved = false;
    state.appointments = [];
    state.orders = [];
    state.conversations = [];
    state.selectedConvId = null;
    state.convMessages = [];
    state.aiTestResult = null;
    state.specializeDifferentiators = '';
    state.specializing = false;
    state.specializeFeedback = null;
    state.authError = '';
    state.authMessage = '';
    renderAuthGate();
  }

  async function hydrateActiveView(options = {}) {
    if (!state.token || !state.partner) return;
    const silent = Boolean(options?.silent);
    const pid = encodeURIComponent(state.partner.id || state.partner.partnerId);
    const today = getLocalDateStr();

    try {
      if (ui.activeView === 'dashboard') {
        const [config, catalog, appts, orders, sessions, sfDash] = await Promise.all([
          apiFetch(`/api/v1/partners/${pid}/config`).catch(() => state.partner),
          apiFetch(`/api/v1/partners/${pid}/catalog`).catch(() => state.catalogItems),
          apiFetch(`/api/v1/partners/${pid}/appointments`).catch(() => []),
          apiFetch(`/api/v1/partners/${pid}/orders`).catch(() => []),
          apiFetch('/api/v1/channels/sessions').catch(() => []),
          apiFetch(`/api/v1/partners/${pid}/storefront/dashboard`).catch(() => state.sfDashboard),
        ]);
        if (silent && isUserEditingUnsafeToRerender()) {
          state.pendingRealtimeRefresh = true;
          return;
        }
        if (config) state.partner = { ...state.partner, ...config };
        state.catalogItems = Array.isArray(catalog) ? catalog : [];
        if (sfDash) state.sfDashboard = sfDash;
        const apptsList = Array.isArray(appts) ? appts : [];
        const ordersList = Array.isArray(orders) ? orders : [];
        state.appointments = apptsList;
        state.orders = ordersList;
        const confirmedAppts = apptsList.filter(
          (a) => String(a?.status || 'CONFIRMED').toUpperCase() === 'CONFIRMED'
        );
        const confirmedOrders = ordersList.filter(
          (o) => String(o?.status || 'CONFIRMED').toUpperCase() === 'CONFIRMED'
        );
        const firstSess = Array.isArray(sessions) && sessions[0] ? sessions[0] : null;
        if (firstSess?.sessionKey) state.sessionKey = firstSess.sessionKey;
        state.appointmentsCount = confirmedAppts.length;
        state.appointmentsTodayCount = confirmedAppts.filter(
          (a) => String(a?.date_str || '').slice(0, 10) === today
        ).length;
        state.ordersCount = confirmedOrders.length;
        state.ordersTodayCount = confirmedOrders.filter(
          (o) => String(o?.created_at || '').slice(0, 10) === today
        ).length;
        state.waStatus = firstSess?.status || state.waModalData.status || 'DISCONNECTED';

        await persistLocalSnapshot();
        const scrollSnap = silent ? captureScrollPosition() : null;
        renderDashboardLocal();
        if (silent) restoreScrollPosition(scrollSnap);
      } else if (ui.activeView === 'storefront') {
        const qs = new URLSearchParams();
        if (state.sfDateFrom) qs.set('dateFrom', state.sfDateFrom);
        if (state.sfDateTo) qs.set('dateTo', state.sfDateTo);
        const dashSuffix = qs.toString() ? `?${qs.toString()}` : '';
        const [sfCfg, sfDash, sfCats, items] = await Promise.all([
          apiFetch(`/api/v1/partners/${pid}/storefront/config`).catch(() => state.sfConfig),
          apiFetch(`/api/v1/partners/${pid}/storefront/dashboard${dashSuffix}`).catch(() => state.sfDashboard),
          apiFetch(`/api/v1/partners/${pid}/storefront/categories`).catch(() => state.sfCategories),
          apiFetch(`/api/v1/partners/${pid}/catalog`).catch(() => state.catalogItems),
        ]);
        if (silent && isUserEditingUnsafeToRerender()) {
          state.pendingRealtimeRefresh = true;
          return;
        }
        if (sfCfg) state.sfConfig = sfCfg;
        if (sfDash) state.sfDashboard = sfDash;
        state.sfCategories = Array.isArray(sfCats) ? sfCats : [];
        state.catalogItems = Array.isArray(items) ? items : [];
        await persistLocalSnapshot();
        const scrollSnap = silent ? captureScrollPosition() : null;
        renderStorefrontState();
        if (silent) restoreScrollPosition(scrollSnap);
      } else if (ui.activeView === 'catalog') {
        const [items, sfCats] = await Promise.all([
          apiFetch(`/api/v1/partners/${pid}/catalog`).catch(() => state.catalogItems),
          apiFetch(`/api/v1/partners/${pid}/storefront/categories`).catch(() => state.sfCategories),
        ]);
        if (silent && isUserEditingUnsafeToRerender()) {
          state.pendingRealtimeRefresh = true;
          return;
        }
        state.catalogItems = Array.isArray(items) ? items : [];
        state.sfCategories = Array.isArray(sfCats) ? sfCats : [];
        await persistLocalSnapshot();
        const scrollSnap = silent ? captureScrollPosition() : null;
        renderCatalogState();
        if (silent) restoreScrollPosition(scrollSnap);
      } else if (ui.activeView === 'appointments') {
        const appts = await apiFetch(`/api/v1/partners/${pid}/appointments`).catch(() => []);
        if (silent && isUserEditingUnsafeToRerender()) {
          state.pendingRealtimeRefresh = true;
          return;
        }
        state.appointments = Array.isArray(appts) ? appts : [];
        const scrollSnap = silent ? captureScrollPosition() : null;
        ui.render({ appointments: state.appointments });
        if (silent) restoreScrollPosition(scrollSnap);
      } else if (ui.activeView === 'orders') {
        const orders = await apiFetch(`/api/v1/partners/${pid}/orders`).catch(() => []);
        if (silent && isUserEditingUnsafeToRerender()) {
          state.pendingRealtimeRefresh = true;
          return;
        }
        state.orders = Array.isArray(orders) ? orders : [];
        const scrollSnap = silent ? captureScrollPosition() : null;
        ui.render({ orders: state.orders });
        if (silent) restoreScrollPosition(scrollSnap);
      } else if (ui.activeView === 'conversations') {
        const convs = await apiFetch(`/api/v1/partners/${pid}/conversations`).catch(() => []);
        const msgs = state.selectedConvId
          ? await apiFetch(
              `/api/v1/partners/${pid}/conversations/${encodeURIComponent(state.selectedConvId)}/messages`
            ).catch(() => state.convMessages)
          : [];
        if (silent && isUserEditingUnsafeToRerender()) {
          state.pendingRealtimeRefresh = true;
          return;
        }
        state.conversations = Array.isArray(convs) ? convs : [];
        if (state.selectedConvId) {
          state.convMessages = Array.isArray(msgs) ? msgs : [];
        }
        const scrollSnap = silent ? captureScrollPosition() : null;
        renderConversationsState();
        if (silent) restoreScrollPosition(scrollSnap);
      } else if (ui.activeView === 'channel') {
        const sessions = await apiFetch('/api/v1/channels/sessions').catch(() => []);
        const current = sessions[0] || {};
        state.sessionKey = state.sessionKey || current.sessionKey || null;
        if (state.sessionKey) {
          await refreshWaQr({ wait: false });
        } else {
          stopQrPolling();
          const scrollSnap = silent ? captureScrollPosition() : null;
          ui.render({ channel: { status: 'DISCONNECTED' } });
          if (silent) restoreScrollPosition(scrollSnap);
        }
      } else {
        stopQrPolling();
      }
    } catch {
      // Keep cached/local state rendered offline-first
    }
  }

  async function restoreSession() {
    try {
      await ui.ports.storage.initialize();
      const savedToken = await ui.ports.secureAuth.getToken();
      if (!savedToken) {
        renderAuthGate();
        return;
      }
      state.token = savedToken;
      const session = await apiFetch('/api/v1/auth/session');
      if (session?.partner) {
        state.partner = session.partner;
        await persistLocalSnapshot();
        renderAuthGate();
        await hydrateActiveView();
        realtimeClient.start();
      } else {
        realtimeClient.stop();
        await ui.ports.secureAuth.clearToken();
        state.token = null;
        renderAuthGate();
      }
    } catch (err) {
      const status = Number(err?.status || 0);
      const isAuthRejected = status === 401 || status === 403 || status === 404;
      if (isAuthRejected) {
        realtimeClient.stop();
        await ui.ports.secureAuth.clearToken();
        state.token = null;
        state.partner = null;
        state.authMessage = 'Sessão expirada ou reiniciada. Faça login novamente.';
        renderAuthGate();
        return;
      }

      // Network / 5xx (e.g., Render Free cold start or offline): preserve token & rehydrate cached PME profile
      const rehydrated = await rehydrateLocalSnapshot();
      if (rehydrated && state.token && state.partner) {
        renderAuthGate();
        renderDashboardLocal();
        realtimeClient.start();
      } else {
        realtimeClient.stop();
        state.token = null;
        state.partner = null;
        renderAuthGate();
      }
    }
  }

  function renderDashboardLocal() {
    if (!state.partner) return;
    ui.render({
      shell: {
        partnerName:
          state.partner.displayName ||
          state.partner.display_name ||
          state.partner.email,
        partnerLogoUrl:
          state.partner.logoDataUrl ||
          state.partner.logo_data_url ||
          './assets/img/logo-autonmax.jpg',
      },
      dashboard: {
        partner: state.partner,
        catalog: state.catalogItems,
        storefrontSummary: state.sfDashboard,
        appointmentsCount: state.appointmentsCount,
        appointmentsTodayCount: state.appointmentsTodayCount,
        ordersCount: state.ordersCount,
        ordersTodayCount: state.ordersTodayCount,
        waStatus: state.waStatus,
        aiTestResult: state.aiTestResult,
        pmeSaveFeedback: state.pmeSaveFeedback,
        specializeDifferentiators: state.specializeDifferentiators,
        specializing: state.specializing,
        specializeFeedback: state.specializeFeedback,
      },
    });
  }

  function readWeeklyHoursFromDom() {
    const useWeeklyEl = root.querySelector('[data-wh-use-weekly]');
    if (!useWeeklyEl || !useWeeklyEl.checked) return null;
    const weekly = [];
    root.querySelectorAll('[data-wh-weekly-editor] .wh-day-row[data-wh-day]').forEach((rowEl) => {
      const dayOfWeek = Number(rowEl.getAttribute('data-wh-day'));
      const enabled = Boolean(rowEl.querySelector('[data-wh-field="enabled"]')?.checked);
      const open = rowEl.querySelector('[data-wh-field="open"]')?.value || '09:00';
      const close = rowEl.querySelector('[data-wh-field="close"]')?.value || '18:00';
      weekly.push({
        dayOfWeek,
        open,
        close,
        closed: !enabled,
      });
    });
    return weekly;
  }

  function syncPmeFieldsIntoState() {
    if (!state.partner) return;
    root.querySelectorAll('[data-pme-field]').forEach((el) => {
      const key = el.getAttribute('data-pme-field');
      if (key) state.partner[key] = el.value;
    });
    const weekly = readWeeklyHoursFromDom();
    if (weekly) {
      state.partner.workingHours = {
        weekly,
        notes: typeof state.partner.workingHours === 'string' ? state.partner.workingHours : '',
      };
    }
    const diffEl = root.querySelector('[data-specialize-field="differentiators"]');
    if (diffEl) {
      state.specializeDifferentiators = diffEl.value || '';
    }
    const sacModeEl = root.querySelector('[data-sac-field="sacMode"]');
    const sacFaqEl = root.querySelector('[data-sac-field="sacFaqText"]');
    if (sacModeEl || sacFaqEl) {
      const currentFlags = {
        ...(state.partner.featureFlags || state.partner.feature_flags || {}),
      };
      if (sacModeEl) currentFlags.sacMode = Boolean(sacModeEl.checked);
      if (sacFaqEl) currentFlags.sacFaqText = String(sacFaqEl.value || '').slice(0, 3000);
      state.partner.featureFlags = currentFlags;
    }
  }

  function collectPmeFieldsFromDom() {
    syncPmeFieldsIntoState();
    const patch = {};
    root.querySelectorAll('[data-pme-field]').forEach((el) => {
      const key = el.getAttribute('data-pme-field');
      if (key) patch[key] = el.value;
    });
    const weekly = readWeeklyHoursFromDom();
    if (weekly) {
      patch.workingHours = {
        weekly,
        notes: typeof patch.workingHours === 'string' ? patch.workingHours : '',
      };
    }
    const sacModeEl = root.querySelector('[data-sac-field="sacMode"]');
    const sacFaqEl = root.querySelector('[data-sac-field="sacFaqText"]');
    if (sacModeEl) {
      patch.sacMode = Boolean(sacModeEl.checked);
    }
    if (sacFaqEl) {
      patch.sacFaqText = String(sacFaqEl.value || '').trim().slice(0, 3000);
    }
    const activeToggle = root.querySelector('[data-action="toggle-partner-active"]');
    const isActive = activeToggle
      ? Boolean(activeToggle.checked)
      : state.partner?.activeStatus
        ? state.partner.activeStatus === 'ACTIVE'
        : Number(state.partner?.is_active ?? 1) === 1;
    return {
      ...patch,
      activeStatus: isActive ? 'ACTIVE' : 'INACTIVE',
      logoDataUrl: state.partner?.logoDataUrl ?? state.partner?.logo_data_url ?? null,
      pdfFiles: state.partner?.pdfFiles ?? state.partner?.pdf_files ?? [],
      imageFiles: state.partner?.imageFiles ?? state.partner?.image_files ?? [],
    };
  }

  if (authMount) {
    authMount.addEventListener('click', async (ev) => {
      const btn = ev.target.closest('[data-auth-action]');
      if (!btn) return;
      const action = btn.getAttribute('data-auth-action');
      if (action === 'switch-auth') {
        state.authMode = state.authMode === 'login' ? 'register' : 'login';
        state.authError = '';
        state.authMessage = '';
        renderAuthGate();
      }
    });

    authMount.addEventListener('submit', async (ev) => {
      if (!ev.target?.matches?.('[data-auth-form]')) return;
      ev.preventDefault();
      state.authError = '';
      state.authMessage = '';
      const fd = new FormData(ev.target);
      const email = String(fd.get('email') || '').trim();
      const password = String(fd.get('password') || '');
      const displayName = String(fd.get('displayName') || '').trim();
      const submittedApiUrl = String(fd.get('apiBaseUrl') || '').trim();
      if (submittedApiUrl !== state.apiBaseUrl) {
        setApiBaseUrl(submittedApiUrl);
      }

      if (state.isNativeShell && !state.apiBaseUrl) {
        state.authError = 'Informe a URL do servidor da API (ex: https://seu-app.onrender.com).';
        renderAuthGate();
        return;
      }

      try {
        const endpoint =
          state.authMode === 'register' ? '/api/v1/auth/register' : '/api/v1/auth/login';
        const payload =
          state.authMode === 'register'
            ? { email, password, displayName }
            : { email, password };
        const data = await apiFetch(endpoint, {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        state.token = data.token;
        state.partner = data.partner;
        await ui.ports.secureAuth.setToken(data.token);
        await persistLocalSnapshot();
        renderAuthGate();
        await hydrateActiveView();
        realtimeClient.start();
      } catch (err) {
        state.authError = err.message || 'Falha na autenticação.';
        renderAuthGate();
      }
    });
  }

  if (modalMount) {
    modalMount.addEventListener('click', async (ev) => {
      const btn = ev.target.closest('[data-wa-action]');
      if (!btn) return;
      const action = btn.getAttribute('data-wa-action');
      if (action === 'close') {
        state.waModalOpen = false;
        stopQrPolling();
        renderWaModal();
        flushPendingRealtimeRefresh();
      } else if (action === 'force-qr') {
        state.waModalData = { ...state.waModalData, qrCodeBase64: null, status: 'PAIRING_READY' };
        renderWaModal();
        await refreshWaQr({ force: true, wait: true });
      } else if (action === 'disconnect' && state.sessionKey) {
        await apiFetch(
          `/api/v1/channels/sessions/${encodeURIComponent(state.sessionKey)}/disconnect`,
          { method: 'POST', body: JSON.stringify({ wipeAuth: false }) }
        ).catch(() => { });
        stopQrPolling();
        state.waModalData = {
          ...state.waModalData,
          status: 'DISCONNECTED',
          qrCodeBase64: null,
          phoneNumber: null,
        };
        renderWaModal();
      }
    });
  }

  root.addEventListener('input', (ev) => {
    if (ev.target?.matches?.('[data-sac-field="sacFaqText"]')) {
      const len = Math.min(3000, String(ev.target.value || '').length);
      const counter = root.querySelector('[data-sac-faq-counter]');
      if (counter) counter.textContent = `${len}/3000`;
      state.hasDirtyForm = true;
      return;
    }
    if (ev.target?.matches?.('[data-specialize-field="differentiators"]')) {
      state.specializeDifferentiators = ev.target.value || '';
      state.hasDirtyForm = true;
      return;
    }
    if (ev.target?.matches?.('[data-catalog-search]')) {
      state.catalogSearch = ev.target.value || '';
      renderCurrentCatalogOrStorefront();
      const input = root.querySelector('[data-catalog-search]');
      if (input) {
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      }
      return;
    }
    if (
      ev.target?.closest?.('[data-view="dashboard"], [data-view="storefront"]') &&
      ev.target?.matches?.('input, textarea, select')
    ) {
      state.hasDirtyForm = true;
    }
  });

  root.addEventListener('focusout', () => {
    if (!state.pendingRealtimeRefresh) return;
    if (state.focusoutTimer) clearTimeout(state.focusoutTimer);
    state.focusoutTimer = setTimeout(() => {
      state.focusoutTimer = null;
      if (state.pendingRealtimeRefresh && !isUserEditingUnsafeToRerender()) {
        runSafeRealtimeRefresh();
      }
    }, 150);
  });

  root.addEventListener('change', async (ev) => {
    if (ev.target?.matches?.('[data-sac-field="sacMode"]')) {
      state.hasDirtyForm = true;
      const enabled = Boolean(ev.target.checked);
      const labelEl = root.querySelector('[data-sac-mode-label]');
      if (labelEl) labelEl.textContent = enabled ? 'Ativo' : 'Desativado';
      syncPmeFieldsIntoState();
      return;
    }
    if (ev.target?.matches?.('[data-wh-field], [data-wh-use-weekly]')) {
      state.hasDirtyForm = true;
    }
    if (ev.target?.matches?.('[data-wh-field]')) {
      const useWeeklyEl = root.querySelector('[data-wh-use-weekly]');
      if (useWeeklyEl) useWeeklyEl.checked = true;
      const rowEl = ev.target.closest('[data-wh-day]');
      if (rowEl && ev.target.getAttribute('data-wh-field') === 'enabled') {
        const enabled = Boolean(ev.target.checked);
        const openEl = rowEl.querySelector('[data-wh-field="open"]');
        const closeEl = rowEl.querySelector('[data-wh-field="close"]');
        const labelSpan = ev.target.closest('label')?.querySelector('span');
        if (openEl) openEl.disabled = !enabled;
        if (closeEl) closeEl.disabled = !enabled;
        if (labelSpan) labelSpan.textContent = enabled ? 'Aberto' : 'Fechado';
      }
      syncPmeFieldsIntoState();
      return;
    }

    if (ev.target?.matches?.('[data-catalog-form] select[name="type"]')) {
      const form = ev.target.closest('[data-catalog-form]');
      const stockRow = form?.querySelector('[data-catalog-stock-row]');
      const durationWrap = form?.querySelector('[data-catalog-duration-wrap]');
      if (stockRow) {
        stockRow.style.display = ev.target.value === 'PRODUCT' ? 'flex' : 'none';
      }
      if (durationWrap) {
        durationWrap.style.display = ev.target.value === 'SERVICE' ? 'block' : 'none';
      }
      return;
    }

    if (ev.target?.matches?.('[data-catalog-stock-toggle]')) {
      const form = ev.target.closest('[data-catalog-form]');
      const qtyInput = form?.querySelector('[name="stockQuantity"]');
      const label = form?.querySelector('[data-catalog-stock-label]');
      const enabled = Boolean(ev.target.checked);
      if (qtyInput) qtyInput.disabled = !enabled;
      if (label) {
        label.textContent = enabled
          ? 'Estoque controlado'
          : 'Estoque ilimitado (Software/Digital)';
      }
      return;
    }

    if (ev.target?.matches?.('[data-catalog-photo-file]') && ev.target.files?.length) {
      syncCatalogFormDraft();
      const file = ev.target.files[0];
      try {
        const compressed = await ui.ports.compressImage(file, {
          maxWidth: 1000,
          maxHeight: 1000,
          quality: 0.84,
          allowSvg: false,
        });
        state.catalogPendingPhotoDataUrl = compressed.dataUrl;
        state.catalogPhotoRemoved = false;
        state.catalogFormError = '';
      } catch (err) {
        state.catalogFormError = err?.message || 'Falha ao processar imagem.';
      }
      ev.target.value = '';
      renderCurrentCatalogOrStorefront();
      return;
    }

    const sfMediaKind = ev.target?.getAttribute?.('data-sf-media-file');
    if (sfMediaKind && ev.target.files?.length) {
      state.hasDirtyForm = true;
      syncSfSettingsDraft();
      const file = ev.target.files[0];
      try {
        const compressed = await ui.ports.compressImage(file, {
          maxWidth: sfMediaKind === 'cover' ? 1600 : 800,
          maxHeight: sfMediaKind === 'cover' ? 900 : 800,
          quality: 0.84,
          allowSvg: sfMediaKind === 'logo',
        });
        if (sfMediaKind === 'logo') {
          state.sfPendingLogoDataUrl = compressed.dataUrl;
          state.sfLogoRemoved = false;
        } else if (sfMediaKind === 'cover') {
          state.sfPendingCoverDataUrl = compressed.dataUrl;
          state.sfCoverRemoved = false;
        }
        state.sfFeedback = null;
      } catch (err) {
        state.sfFeedback = {
          ok: false,
          message: err?.message || 'Falha ao processar imagem.',
        };
      }
      ev.target.value = '';
      renderStorefrontState();
      return;
    }

    const pid = state.partner ? encodeURIComponent(state.partner.id || state.partner.partnerId) : null;
    if (!pid) return;

    if (ev.target?.matches?.('[data-sf-action="toggle-publish"]')) {
      const published = Boolean(ev.target.checked);
      try {
        const updated = await apiFetch(`/api/v1/partners/${pid}/storefront/config`, {
          method: 'PUT',
          body: JSON.stringify({ published }),
        });
        if (updated) state.sfConfig = updated;
        state.sfFeedback = {
          ok: true,
          message: published ? 'Vitrine publicada e ativa!' : 'Vitrine ocultada (modo rascunho).',
        };
      } catch (err) {
        state.sfFeedback = {
          ok: false,
          message: err?.message || 'Falha ao alterar publicação da vitrine.',
        };
      }
      await hydrateActiveView();
      return;
    }

    if (ev.target?.matches?.('[data-action="toggle-partner-active"]')) {
      const active = Boolean(ev.target.checked);
      const updated = await apiFetch(`/api/v1/partners/${pid}/config`, {
        method: 'PUT',
        body: JSON.stringify({ activeStatus: active ? 'ACTIVE' : 'INACTIVE' }),
      }).catch(() => null);
      if (updated) {
        state.partner = { ...state.partner, ...updated };
      } else {
        state.partner.activeStatus = active ? 'ACTIVE' : 'INACTIVE';
      }
      await hydrateActiveView();
      return;
    }

    const featKey = ev.target?.getAttribute?.('data-feature-toggle');
    if (featKey) {
      const updated = await apiFetch(`/api/v1/partners/${pid}/features`, {
        method: 'PUT',
        body: JSON.stringify({ [featKey]: Boolean(ev.target.checked) }),
      }).catch(() => null);
      if (updated) {
        state.partner.featureFlags = updated;
      }
      return;
    }

    if (
      ev.target?.closest?.('[data-sf-settings-form], [data-sf-category-form]') ||
      ev.target?.matches?.('[data-sf-holiday-toggle], [data-sf-holiday-reason], [data-sf-date-from], [data-sf-date-to]')
    ) {
      state.hasDirtyForm = true;
    }

    const uploadKind = ev.target?.getAttribute?.('data-pme-upload');
    if (uploadKind && ev.target.files?.length) {
      state.hasDirtyForm = true;
      syncPmeFieldsIntoState();
      state.pmeSaveFeedback = null;
      const files = Array.from(ev.target.files);
      if (uploadKind === 'logo') {
        const dataUrl = await readFileAsDataUrl(files[0]);
        state.partner.logoDataUrl = dataUrl;
      } else if (uploadKind === 'pdfs') {
        const existing = Array.isArray(state.partner.pdfFiles) ? [...state.partner.pdfFiles] : [];
        for (const f of files) {
          if (existing.length >= 5) {
            state.pmeSaveFeedback = { ok: false, message: 'Máximo de 5 PDFs permitidos.' };
            break;
          }
          existing.push({ name: f.name, dataUrl: await readFileAsDataUrl(f) });
        }
        state.partner.pdfFiles = existing;
      } else if (uploadKind === 'images') {
        const existing = Array.isArray(state.partner.imageFiles) ? [...state.partner.imageFiles] : [];
        for (const f of files) {
          if (existing.length >= 10) {
            state.pmeSaveFeedback = { ok: false, message: 'Máximo de 10 imagens permitidas.' };
            break;
          }
          existing.push({ name: f.name, dataUrl: await readFileAsDataUrl(f) });
        }
        state.partner.imageFiles = existing;
      }
      ev.target.value = '';
      renderDashboardLocal();
    }
  });

  root.addEventListener('submit', async (ev) => {
    const pid = state.partner ? encodeURIComponent(state.partner.id || state.partner.partnerId) : null;
    if (!pid) return;

    if (ev.target?.matches?.('[data-catalog-form]')) {
      ev.preventDefault();
      state.catalogFormError = '';
      const fd = new FormData(ev.target);
      const itemId = String(fd.get('itemId') || '').trim();
      const priceCents = parsePriceBrlToCents(fd.get('priceBrl'));
      const rawPromo = String(fd.get('promoPriceBrl') || '').trim();
      const promoPriceCents = rawPromo ? parsePriceBrlToCents(rawPromo) : null;
      const rawDuration = Number(fd.get('durationMinutes'));
      const durationMinutes =
        Number.isInteger(rawDuration) && rawDuration > 0 ? rawDuration : 30;
      const itemType = String(fd.get('type') || 'SERVICE').toUpperCase();
      const trackStock = Boolean(
        ev.target.querySelector('[data-catalog-stock-toggle]')?.checked
      );
      const stockQuantity = trackStock
        ? Math.max(0, Math.floor(Number(fd.get('stockQuantity') || 0)))
        : null;
      const categoryId = String(fd.get('categoryId') || '').trim() || null;
      const sku = String(fd.get('sku') || '').trim() || null;
      const brand = String(fd.get('brand') || '').trim() || null;
      const payload = {
        name: String(fd.get('name') || '').trim(),
        type: itemType,
        itemType,
        priceCents,
        promoPriceCents,
        durationMinutes,
        categoryId,
        category: String(fd.get('category') || '').trim() || 'geral',
        sku,
        brand,
        description: String(fd.get('description') || '').trim(),
        trackStock,
        stockQuantity,
      };

      if (!payload.name) {
        state.catalogFormError = 'Informe o nome do item.';
        renderCurrentCatalogOrStorefront();
        return;
      }
      if (!Number.isInteger(priceCents) || priceCents < 0) {
        state.catalogFormError = 'Informe um preço válido (ex: 35,00).';
        renderCurrentCatalogOrStorefront();
        return;
      }
      if (rawPromo && (!Number.isInteger(promoPriceCents) || promoPriceCents <= 0 || promoPriceCents >= priceCents)) {
        state.catalogFormError = 'Preço promocional deve ser positivo e menor que o preço base.';
        renderCurrentCatalogOrStorefront();
        return;
      }

      try {
        if (state.catalogPendingPhotoDataUrl) {
          const uploadRes = await apiFetch(
            `/api/v1/partners/${pid}/storefront/media/upload`,
            {
              method: 'POST',
              body: JSON.stringify({
                type: 'products',
                dataUrl: state.catalogPendingPhotoDataUrl,
              }),
            }
          );
          payload.photoUrl = uploadRes.url;
        } else if (state.catalogPhotoRemoved) {
          payload.photoUrl = null;
        } else if (state.catalogEditingItem) {
          const prevPhoto =
            state.catalogEditingItem.photoUrl ?? state.catalogEditingItem.photo_url ?? null;
          if (prevPhoto !== undefined) payload.photoUrl = prevPhoto;
        }

        if (itemId) {
          await apiFetch(`/api/v1/partners/${pid}/catalog/${encodeURIComponent(itemId)}`, {
            method: 'PUT',
            body: JSON.stringify(payload),
          });
        } else {
          await apiFetch(`/api/v1/partners/${pid}/catalog`, {
            method: 'POST',
            body: JSON.stringify(payload),
          });
        }
        state.catalogFormOpen = false;
        state.catalogEditingItem = null;
        state.catalogFormError = '';
        state.catalogPendingPhotoDataUrl = null;
        state.catalogPhotoRemoved = false;
        state.pendingRealtimeRefresh = false;
        if (ui.activeView === 'storefront') {
          state.sfFeedback = { ok: true, message: 'Item do catálogo salvo na vitrine!' };
        }
        await hydrateActiveView();
      } catch (err) {
        const isOffline = !ui.ports.network.isOnline() || err instanceof TypeError;
        if (!itemId && isOffline) {
          const { record } = await ui.views.catalog.createItemOffline(
            state.partner.id || state.partner.partnerId,
            payload
          );
          state.catalogItems = [record, ...state.catalogItems];
          state.catalogFormOpen = false;
          state.catalogEditingItem = null;
          state.catalogFormError = '';
          state.catalogPendingPhotoDataUrl = null;
          state.catalogPhotoRemoved = false;
          renderCurrentCatalogOrStorefront();
        } else {
          state.catalogFormError = err?.message || 'Não foi possível salvar o item.';
          renderCurrentCatalogOrStorefront();
        }
      }
      return;
    }

    if (ev.target?.matches?.('[data-sf-category-form]')) {
      ev.preventDefault();
      state.sfCatError = '';
      const fd = new FormData(ev.target);
      const categoryId = String(fd.get('categoryId') || '').trim();
      const payload = {
        name: String(fd.get('name') || '').trim(),
        description: String(fd.get('description') || '').trim(),
        sortOrder: Number(fd.get('sortOrder') || 0),
        active: Number(fd.get('active') ?? 1) === 1,
      };
      if (!payload.name) {
        state.sfCatError = 'Informe o nome da categoria.';
        renderStorefrontState();
        return;
      }
      try {
        if (categoryId) {
          await apiFetch(
            `/api/v1/partners/${pid}/storefront/categories/${encodeURIComponent(categoryId)}`,
            { method: 'PUT', body: JSON.stringify(payload) }
          );
        } else {
          await apiFetch(`/api/v1/partners/${pid}/storefront/categories`, {
            method: 'POST',
            body: JSON.stringify(payload),
          });
        }
        state.sfCatFormOpen = false;
        state.sfEditingCat = null;
        state.sfCatError = '';
        state.hasDirtyForm = false;
        state.pendingRealtimeRefresh = false;
        state.sfFeedback = { ok: true, message: 'Categoria salva com sucesso!' };
        await hydrateActiveView();
      } catch (err) {
        state.sfCatError = err?.message || 'Não foi possível salvar a categoria.';
        renderStorefrontState();
      }
      return;
    }

    if (ev.target?.matches?.('[data-sf-settings-form]')) {
      ev.preventDefault();
      const fd = new FormData(ev.target);
      try {
        if (state.sfPendingLogoDataUrl) {
          await apiFetch(`/api/v1/partners/${pid}/storefront/media/upload`, {
            method: 'POST',
            body: JSON.stringify({ type: 'logo', dataUrl: state.sfPendingLogoDataUrl }),
          });
        } else if (state.sfLogoRemoved) {
          await apiFetch(`/api/v1/partners/${pid}/storefront/media/logo`, {
            method: 'DELETE',
          });
        }

        if (state.sfPendingCoverDataUrl) {
          await apiFetch(`/api/v1/partners/${pid}/storefront/media/upload`, {
            method: 'POST',
            body: JSON.stringify({ type: 'cover', dataUrl: state.sfPendingCoverDataUrl }),
          });
        } else if (state.sfCoverRemoved) {
          await apiFetch(`/api/v1/partners/${pid}/storefront/media/cover`, {
            method: 'DELETE',
          });
        }

        const noticeEnabled = Boolean(
          ev.target.querySelector('[name="noticeEnabled"]')?.checked
        );
        const patch = {
          slug: String(fd.get('slug') || '').trim().toLowerCase(),
          title: String(fd.get('title') || '').trim(),
          storeEmoji: String(fd.get('storeEmoji') || '').trim() || '🛍️',
          subtitle: String(fd.get('subtitle') || ''),
          heroText: String(fd.get('heroText') || ''),
          colorPrimary: String(fd.get('colorPrimary') || '').trim(),
          colorAccent: String(fd.get('colorAccent') || '').trim(),
          whatsappOverride: String(fd.get('whatsappOverride') || '').trim() || null,
          phone: String(fd.get('phone') || '').trim(),
          pixKeyType: String(fd.get('pixKeyType') || '').trim() || null,
          pixKey: String(fd.get('pixKey') || '').trim() || null,
          pixHolderName: String(fd.get('pixHolderName') || '').trim() || null,
          maxCreditInstallments: Math.max(
            1,
            Math.min(24, Math.floor(Number(fd.get('maxCreditInstallments') || 1)))
          ),
          noticeEnabled,
          noticeTitle:
            String(fd.get('noticeTitle') || '').replace(/[\r\n]+/g, ' ').trim() || null,
          noticeMessage: String(fd.get('noticeMessage') || '').trim() || null,
          noticeStyle: String(fd.get('noticeStyle') || 'INFO').trim().toUpperCase() || 'INFO',
          contactInfo: String(fd.get('contactInfo') || ''),
          footerText: String(fd.get('footerText') || ''),
        };

        const updated = await apiFetch(`/api/v1/partners/${pid}/storefront/config`, {
          method: 'PUT',
          body: JSON.stringify(patch),
        });
        if (updated) state.sfConfig = updated;
        state.sfPendingLogoDataUrl = null;
        state.sfPendingCoverDataUrl = null;
        state.sfLogoRemoved = false;
        state.sfCoverRemoved = false;
        state.hasDirtyForm = false;
        state.pendingRealtimeRefresh = false;
        state.sfFeedback = {
          ok: true,
          message: 'Configurações da vitrine salvas com sucesso!',
        };
        await hydrateActiveView();
      } catch (err) {
        state.sfFeedback = {
          ok: false,
          message: err?.message || 'Erro ao salvar configurações da vitrine.',
        };
        renderStorefrontState();
      }
      return;
    }

    const opFormConvId = ev.target?.getAttribute?.('data-operator-form');
    if (opFormConvId) {
      ev.preventDefault();
      const fd = new FormData(ev.target);
      const text = String(fd.get('text') || '').trim();
      if (!text) return;
      await apiFetch(
        `/api/v1/partners/${pid}/conversations/${encodeURIComponent(opFormConvId)}/operator-message`,
        {
          method: 'POST',
          body: JSON.stringify({ text }),
        }
      ).catch(async () => {
        await ui.views.conversations.sendOperatorMessage({
          conversationId: opFormConvId,
          text,
        });
      });
      state.pendingRealtimeRefresh = false;
      await hydrateActiveView();
    }
  });

  root.addEventListener('click', async (ev) => {
    const shellBtn = ev.target.closest('[data-shell-action]');
    if (shellBtn) {
      const shellAction = shellBtn.getAttribute('data-shell-action');
      if (shellAction === 'toggle-mode') {
        ui.setUiMode(ui.uiMode === 'advanced' ? 'guided' : 'advanced');
      } else if (shellAction === 'logout') {
        await executeLogout();
      }
      return;
    }

    const sfTabBtn = ev.target.closest('[data-sf-tab]');
    if (sfTabBtn) {
      state.sfTab = sfTabBtn.getAttribute('data-sf-tab') || 'overview';
      state.sfFeedback = null;
      state.hasDirtyForm = false;
      state.catalogFormOpen = false;
      state.catalogEditingItem = null;
      state.catalogPendingPhotoDataUrl = null;
      state.catalogPhotoRemoved = false;
      renderStorefrontState();
      flushPendingRealtimeRefresh();
      return;
    }

    const sfCatFilterBtn = ev.target.closest('[data-sf-catalog-filter]');
    if (sfCatFilterBtn) {
      state.catalogFilter = sfCatFilterBtn.getAttribute('data-sf-catalog-filter') || 'ALL';
      state.catalogFormOpen = false;
      state.catalogEditingItem = null;
      state.catalogPendingPhotoDataUrl = null;
      state.catalogPhotoRemoved = false;
      renderStorefrontState();
      return;
    }

    const navCatalogBtn = ev.target.closest('[data-nav-catalog]');
    if (navCatalogBtn) {
      state.catalogFilter = navCatalogBtn.getAttribute('data-nav-catalog') || 'ALL';
      state.hasDirtyForm = false;
      state.catalogFormOpen = false;
      state.catalogEditingItem = null;
      state.catalogPendingPhotoDataUrl = null;
      state.catalogPhotoRemoved = false;
      ui.navigate('catalog');
      await hydrateActiveView();
      return;
    }

    const navBtn = ev.target.closest('[data-nav-view]');
    if (navBtn) {
      const viewId = navBtn.getAttribute('data-nav-view');
      state.hasDirtyForm = false;
      ui.navigate(viewId);
      await hydrateActiveView();
      return;
    }

    const pid = state.partner ? encodeURIComponent(state.partner.id || state.partner.partnerId) : null;

    if (ev.target.closest('[data-catalog-remove-photo]')) {
      syncCatalogFormDraft();
      state.catalogPendingPhotoDataUrl = null;
      state.catalogPhotoRemoved = true;
      renderCurrentCatalogOrStorefront();
      return;
    }

    const removeSfMedia = ev.target
      .closest('[data-sf-remove-media]')
      ?.getAttribute('data-sf-remove-media');
    if (removeSfMedia) {
      syncSfSettingsDraft();
      if (removeSfMedia === 'logo') {
        state.sfPendingLogoDataUrl = null;
        state.sfLogoRemoved = true;
      } else if (removeSfMedia === 'cover') {
        state.sfPendingCoverDataUrl = null;
        state.sfCoverRemoved = true;
      }
      renderStorefrontState();
      return;
    }

    const sfCatAction = ev.target
      .closest('[data-sf-cat-action]')
      ?.getAttribute('data-sf-cat-action');
    if (sfCatAction === 'open-form') {
      state.sfCatFormOpen = true;
      state.sfEditingCat = null;
      state.sfCatError = '';
      renderStorefrontState();
      return;
    }
    if (sfCatAction === 'close-form') {
      state.sfCatFormOpen = false;
      state.sfEditingCat = null;
      state.sfCatError = '';
      state.hasDirtyForm = false;
      renderStorefrontState();
      flushPendingRealtimeRefresh();
      return;
    }

    const sfCatEditId = ev.target
      .closest('[data-sf-cat-edit]')
      ?.getAttribute('data-sf-cat-edit');
    if (sfCatEditId) {
      state.sfEditingCat = state.sfCategories.find((c) => c.id === sfCatEditId) || null;
      state.sfCatFormOpen = Boolean(state.sfEditingCat);
      state.sfCatError = '';
      renderStorefrontState();
      return;
    }

    const sfCatDelId = ev.target
      .closest('[data-sf-cat-delete]')
      ?.getAttribute('data-sf-cat-delete');
    if (sfCatDelId && pid) {
      try {
        await apiFetch(
          `/api/v1/partners/${pid}/storefront/categories/${encodeURIComponent(sfCatDelId)}`,
          { method: 'DELETE' }
        );
        state.sfFeedback = { ok: true, message: 'Categoria removida.' };
        await hydrateActiveView();
      } catch (err) {
        state.sfFeedback = { ok: false, message: err?.message || 'Erro ao remover categoria.' };
        renderStorefrontState();
      }
      return;
    }

    const sfAction = ev.target
      .closest('[data-sf-action]')
      ?.getAttribute('data-sf-action');
    if (sfAction && pid) {
      if (sfAction === 'copy-link') {
        const url = state.sfDashboard?.publicUrl || state.sfConfig?.publicUrl || '';
        if (url) {
          await ui.ports.clipboard.copy(url);
          state.sfFeedback = { ok: true, message: 'Link da vitrine copiado!' };
        } else {
          state.sfFeedback = { ok: false, message: 'Salve o slug da loja primeiro.' };
        }
        renderStorefrontState();
        return;
      }
      if (sfAction === 'save-holiday') {
        const manualClosedOverride = Boolean(
          root.querySelector('[data-sf-holiday-toggle]')?.checked
        );
        const manualClosedReason =
          String(root.querySelector('[data-sf-holiday-reason]')?.value || '').trim() || null;
        try {
          const updated = await apiFetch(`/api/v1/partners/${pid}/storefront/config`, {
            method: 'PUT',
            body: JSON.stringify({ manualClosedOverride, manualClosedReason }),
          });
          if (updated) state.sfConfig = updated;
          state.hasDirtyForm = false;
          state.pendingRealtimeRefresh = false;
          state.sfFeedback = {
            ok: true,
            message: manualClosedOverride
              ? 'Modo Feriado ativado (vitrine continua aceitando pedidos 24h via WhatsApp).'
              : 'Loja física reaberta no expediente normal!',
          };
          await hydrateActiveView();
        } catch (err) {
          state.sfFeedback = { ok: false, message: err?.message || 'Erro ao atualizar feriado.' };
          renderStorefrontState();
        }
        return;
      }
      if (sfAction === 'refresh-dashboard') {
        state.sfDateFrom = root.querySelector('[data-sf-date-from]')?.value || '';
        state.sfDateTo = root.querySelector('[data-sf-date-to]')?.value || '';
        state.hasDirtyForm = false;
        state.pendingRealtimeRefresh = false;
        await hydrateActiveView();
        return;
      }
    }

    const removePdfIdx = ev.target.closest('[data-remove-pdf]')?.getAttribute('data-remove-pdf');
    if (removePdfIdx !== undefined && removePdfIdx !== null && state.partner) {
      state.hasDirtyForm = true;
      syncPmeFieldsIntoState();
      const list = Array.isArray(state.partner.pdfFiles) ? [...state.partner.pdfFiles] : [];
      list.splice(Number(removePdfIdx), 1);
      state.partner.pdfFiles = list;
      renderDashboardLocal();
      return;
    }

    const removeImgIdx = ev.target.closest('[data-remove-img]')?.getAttribute('data-remove-img');
    if (removeImgIdx !== undefined && removeImgIdx !== null && state.partner) {
      state.hasDirtyForm = true;
      syncPmeFieldsIntoState();
      const list = Array.isArray(state.partner.imageFiles) ? [...state.partner.imageFiles] : [];
      list.splice(Number(removeImgIdx), 1);
      state.partner.imageFiles = list;
      renderDashboardLocal();
      return;
    }

    const catAction = ev.target.closest('[data-catalog-action]')?.getAttribute('data-catalog-action');
    if (catAction === 'open-form') {
      state.catalogFormOpen = true;
      state.catalogEditingItem = null;
      state.catalogFormError = '';
      state.catalogPendingPhotoDataUrl = null;
      state.catalogPhotoRemoved = false;
      renderCurrentCatalogOrStorefront();
      return;
    }
    if (catAction === 'close-form') {
      state.catalogFormOpen = false;
      state.catalogEditingItem = null;
      state.catalogFormError = '';
      state.catalogPendingPhotoDataUrl = null;
      state.catalogPhotoRemoved = false;
      renderCurrentCatalogOrStorefront();
      flushPendingRealtimeRefresh();
      return;
    }

    const soldoutBtn = ev.target.closest('[data-catalog-soldout]');
    if (soldoutBtn && pid) {
      const itemId = soldoutBtn.getAttribute('data-catalog-soldout');
      const soldOut = soldoutBtn.getAttribute('data-soldout-next') === '1';
      await apiFetch(
        `/api/v1/partners/${pid}/catalog/${encodeURIComponent(itemId)}/sold-out`,
        {
          method: 'PATCH',
          body: JSON.stringify({ soldOut }),
        }
      ).catch(() => { });
      await hydrateActiveView();
      return;
    }

    const editId = ev.target.closest('[data-catalog-edit]')?.getAttribute('data-catalog-edit');
    if (editId) {
      state.catalogEditingItem = state.catalogItems.find((i) => i.id === editId) || null;
      state.catalogFormOpen = Boolean(state.catalogEditingItem);
      state.catalogFormError = '';
      state.catalogPendingPhotoDataUrl = null;
      state.catalogPhotoRemoved = false;
      renderCurrentCatalogOrStorefront();
      return;
    }

    const delId = ev.target.closest('[data-catalog-delete]')?.getAttribute('data-catalog-delete');
    if (delId && pid) {
      await apiFetch(`/api/v1/partners/${pid}/catalog/${encodeURIComponent(delId)}`, {
        method: 'DELETE',
      }).catch(() => { });
      await hydrateActiveView();
      return;
    }

    const exportApptDate = ev.target
      .closest('[data-export-appointments-date]')
      ?.getAttribute('data-export-appointments-date');
    if (exportApptDate && state.partner) {
      await ui.views.appointments.exportAppointmentsPdf({
        partnerId: state.partner.id || state.partner.partnerId,
        dateStr: exportApptDate,
      });
      return;
    }

    const cancelApptId = ev.target
      .closest('[data-cancel-appointment]')
      ?.getAttribute('data-cancel-appointment');
    if (cancelApptId && pid) {
      await apiFetch(
        `/api/v1/partners/${pid}/appointments/${encodeURIComponent(cancelApptId)}/cancel`,
        { method: 'POST', body: JSON.stringify({}) }
      ).catch(async () => {
        await ui.views.appointments.cancelAppointmentOffline(
          state.partner.id || state.partner.partnerId,
          cancelApptId
        );
      });
      await hydrateActiveView();
      return;
    }

    const shareApptId = ev.target
      .closest('[data-share-appointment]')
      ?.getAttribute('data-share-appointment');
    if (shareApptId) {
      const appt = state.appointments.find((a) => a.id === shareApptId) || {};
      await ui.views.appointments.shareReceipt({
        id: shareApptId,
        text: `Agendamento ${appt.date_str || ''} ${appt.time_slot || ''} - ${appt.client_name || ''}`,
      });
      return;
    }

    const exportOrderDate = ev.target
      .closest('[data-export-orders-date]')
      ?.getAttribute('data-export-orders-date');
    if (exportOrderDate && state.partner) {
      await ui.views.orders.exportOrdersPdf({
        partnerId: state.partner.id || state.partner.partnerId,
        dateStr: exportOrderDate,
      });
      return;
    }

    const cancelOrderId = ev.target
      .closest('[data-cancel-order]')
      ?.getAttribute('data-cancel-order');
    if (cancelOrderId && pid) {
      await apiFetch(
        `/api/v1/partners/${pid}/orders/${encodeURIComponent(cancelOrderId)}/cancel`,
        { method: 'POST', body: JSON.stringify({}) }
      ).catch(() => { });
      await hydrateActiveView();
      return;
    }

    const shareOrderId = ev.target
      .closest('[data-share-order]')
      ?.getAttribute('data-share-order');
    if (shareOrderId) {
      const order = state.orders.find((o) => o.id === shareOrderId) || {};
      const itemsTxt = (Array.isArray(order.items) ? order.items : [])
        .map((it) => `${it.qty || 1}x ${it.name || 'Produto'}`)
        .join(', ');
      await ui.views.orders.shareReceipt({
        id: shareOrderId,
        text: `Pedido #${shareOrderId} - ${order.client_name || ''}${itemsTxt ? ` (${itemsTxt})` : ''}`,
      });
      return;
    }

    const convSelectId = ev.target.closest('[data-conv-select]')?.getAttribute('data-conv-select');
    if (convSelectId && pid) {
      if (String(state.selectedConvId || '') === String(convSelectId)) {
        state.selectedConvId = null;
        state.convMessages = [];
        renderConversationsState();
        return;
      }
      state.selectedConvId = convSelectId;
      state.convMessages = [];
      renderConversationsState();
      const loadedMessages = await apiFetch(
        `/api/v1/partners/${pid}/conversations/${encodeURIComponent(convSelectId)}/messages`
      ).catch(() => []);
      if (String(state.selectedConvId || '') === String(convSelectId)) {
        state.convMessages = Array.isArray(loadedMessages) ? loadedMessages : [];
        renderConversationsState();
      }
      return;
    }

    const pauseBtn = ev.target.closest('[data-conv-toggle-pause]');
    if (pauseBtn && pid) {
      if (pauseBtn.dataset.busy === '1') return;
      const convId = pauseBtn.getAttribute('data-conv-toggle-pause');
      const currentlyPaused = pauseBtn.getAttribute('data-paused') === '1';
      pauseBtn.dataset.busy = '1';
      pauseBtn.disabled = true;
      try {
        await apiFetch(
          `/api/v1/partners/${pid}/conversations/${encodeURIComponent(convId)}/pause`,
          {
            method: 'POST',
            body: JSON.stringify({ paused: !currentlyPaused }),
          }
        );
        await hydrateActiveView();
      } catch (err) {
        console.warn(
          '[AUTONMAX] Falha ao alternar pausa da conversa:',
          err?.message || err
        );
        pauseBtn.setAttribute(
          'title',
          err?.message || 'Falha ao atualizar status da IA. Tente novamente.'
        );
      } finally {
        pauseBtn.dataset.busy = '0';
        pauseBtn.disabled = false;
      }
      return;
    }

    const actionBtn = ev.target.closest('[data-action]');
    if (!actionBtn) return;
    const action = actionBtn.getAttribute('data-action');
    const today = getLocalDateStr();

    if (action === 'sync-now') {
      await ui.syncQueue.flush();
      await hydrateActiveView();
    } else if (action === 'export-appointments-pdf' && state.partner) {
      await ui.views.appointments.exportAppointmentsPdf({
        partnerId: state.partner.id || state.partner.partnerId,
        dateStr: today,
      });
    } else if (action === 'export-orders-pdf' && state.partner) {
      await ui.views.orders.exportOrdersPdf({
        partnerId: state.partner.id || state.partner.partnerId,
        dateStr: today,
      });
    } else if (action === 'export-catalog' && state.partner) {
      await ui.views.catalog.exportCatalog(
        state.partner.id || state.partner.partnerId,
        state.catalogItems,
        'json'
      );
    } else if (action === 'specialize-max' && pid) {
      if (state.specializing) return;
      syncPmeFieldsIntoState();
      const businessName = String(
        state.partner?.displayName ?? state.partner?.display_name ?? ''
      ).trim();
      const segment = String(
        state.partner?.storeSegment ?? state.partner?.store_segment ?? ''
      ).trim();
      const differentiators = String(state.specializeDifferentiators || '').trim();

      if (!businessName || !segment) {
        state.specializeFeedback = {
          ok: false,
          message:
            'Preencha o Nome da Empresa e o Segmento em "Identidade do Estabelecimento" antes de especializar o MAX.',
        };
        renderDashboardLocal();
        return;
      }

      const isOffline =
        !ui.ports.network.isOnline() ||
        (typeof navigator !== 'undefined' && navigator.onLine === false);
      if (isOffline) {
        state.specializeFeedback = {
          ok: false,
          message:
            'É necessária conexão com a internet para especializar o MAX. Tente novamente quando estiver online.',
        };
        renderDashboardLocal();
        return;
      }

      state.specializing = true;
      state.specializeFeedback = {
        ok: true,
        message: 'Especializando o MAX para o seu segmento...',
      };
      renderDashboardLocal();

      try {
        const res = await apiFetch(`/api/v1/partners/${pid}/specialize-prompt`, {
          method: 'POST',
          body: JSON.stringify({
            businessName,
            segment,
            differentiators,
          }),
        });
        state.partner.personalityPrompt = res.compiledPrompt;
        state.hasDirtyForm = true;
        state.specializing = false;
        state.specializeFeedback = {
          ok: true,
          message:
            'Prompt especializado gerado! Revise o texto completo abaixo e clique em "Salvar Alterações do Max" para gravar.',
        };
        renderDashboardLocal();
      } catch (err) {
        state.specializing = false;
        state.specializeFeedback = {
          ok: false,
          message:
            err?.message || 'Não foi possível especializar o MAX no momento.',
        };
        renderDashboardLocal();
      }
    } else if (action === 'save-pme-config' && pid) {
      const patch = collectPmeFieldsFromDom();
      try {
        const updated = await apiFetch(`/api/v1/partners/${pid}/config`, {
          method: 'PUT',
          body: JSON.stringify(patch),
        });
        if (updated) state.partner = { ...state.partner, ...updated };
        state.hasDirtyForm = false;
        state.pendingRealtimeRefresh = false;
        state.pmeSaveFeedback = {
          ok: true,
          message: 'Alterações do Max salvas no banco com sucesso!',
        };
        await hydrateActiveView();
      } catch (err) {
        state.pmeSaveFeedback = {
          ok: false,
          message: err?.message || 'Erro ao salvar alterações do Max.',
        };
        renderDashboardLocal();
      }
    } else if (action === 'test-ai' && state.partner) {
      try {
        state.aiTestResult = await apiFetch('/api/v1/ai/test', {
          method: 'POST',
          body: JSON.stringify({ partnerId: state.partner.id || state.partner.partnerId }),
        });
      } catch (err) {
        state.aiTestResult = { ok: false, error: err.message };
      }
      await hydrateActiveView();
    } else if (action === 'connect-whatsapp' && state.partner) {
      state.waModalOpen = true;
      state.waModalData = {
        open: true,
        status: 'PAIRING_READY',
        qrCodeBase64: null,
        phoneNumber: null,
        sessionKey: state.sessionKey,
      };
      renderWaModal();
      await refreshWaQr({ force: false, wait: true });
    }
  });

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('online', () => {
      if (!state.token || !state.partner) return;
      realtimeClient.reconnectNow();
      scheduleRealtimeRefresh('online');
    });
  }

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      if (document.hidden || !state.token || !state.partner) return;
      realtimeClient.reconnectNow();
      scheduleRealtimeRefresh('visibilitychange');
    });
  }

  renderAuthGate();
  restoreSession();
  return ui;
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initBrowserApp);
  } else {
    initBrowserApp();
  }
}

module.exports = { initBrowserApp };
