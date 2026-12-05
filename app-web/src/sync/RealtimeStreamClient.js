'use strict';

/**
 * Maps each operational view to the SSE `eventType`s that require re-hydrating it.
 */
const VIEW_EVENT_MAP = Object.freeze({
  dashboard: new Set([
    'partner.updated',
    'catalog.updated',
    'order.confirmed',
    'order.cancelled',
    'appointment.confirmed',
    'appointment.cancelled',
    'storefront.updated',
    'channel.status_changed',
    'channel.qr_updated',
    'conversation.pause_changed',
  ]),
  storefront: new Set([
    'storefront.updated',
    'catalog.updated',
    'order.confirmed',
    'order.cancelled',
    'partner.updated',
  ]),
  catalog: new Set(['catalog.updated', 'storefront.updated']),
  appointments: new Set(['appointment.confirmed', 'appointment.cancelled']),
  orders: new Set(['order.confirmed', 'order.cancelled']),
  conversations: new Set(['conversation.message_created', 'conversation.pause_changed']),
  channel: new Set(['channel.status_changed', 'channel.qr_updated']),
});

/**
 * Determines whether the currently active view (or open WhatsApp QR modal)
 * should react to a given SSE `eventType`.
 *
 * @param {string} activeView
 * @param {string} eventType
 * @param {{ waModalOpen?: boolean }} [options]
 * @returns {boolean}
 */
function shouldViewHandleEvent(activeView, eventType, { waModalOpen = false } = {}) {
  const evt = String(eventType || '').trim();
  if (!evt) return false;
  if (waModalOpen && (evt === 'channel.status_changed' || evt === 'channel.qr_updated')) {
    return true;
  }
  const allowed = VIEW_EVENT_MAP[activeView];
  return Boolean(allowed && allowed.has(evt));
}

/**
 * Incrementally parses SSE frames from a text buffer, ignoring heartbeat comments
 * (`: heartbeat`) and returning parsed `{ event, data, id }` items plus the trailing remainder.
 *
 * @param {string} buffer
 * @returns {{ events: Array<{ event: string, data: any, id: string | null }>, remainder: string }}
 */
function parseSseChunk(buffer) {
  const normalized = String(buffer || '').replace(/\r\n/g, '\n');
  const blocks = normalized.split('\n\n');
  const remainder = blocks.pop() ?? '';
  const events = [];

  for (const block of blocks) {
    if (!block) continue;
    const lines = block.split('\n');
    let eventName = 'message';
    let hasEventLine = false;
    let eventId = null;
    const dataLines = [];

    for (const rawLine of lines) {
      const line = rawLine.replace(/\r$/, '');
      if (!line || line.startsWith(':')) continue;

      const colonIdx = line.indexOf(':');
      const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
      let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
      if (value.startsWith(' ')) value = value.slice(1);

      if (field === 'event') {
        eventName = value || 'message';
        hasEventLine = true;
      } else if (field === 'data') {
        dataLines.push(value);
      } else if (field === 'id') {
        eventId = value;
      }
    }

    if (dataLines.length === 0 && !hasEventLine) {
      continue;
    }

    const rawData = dataLines.join('\n');
    let parsedData = rawData;
    if (rawData) {
      try {
        parsedData = JSON.parse(rawData);
      } catch {
        parsedData = rawData;
      }
    } else {
      parsedData = null;
    }

    events.push({
      event: eventName,
      data: parsedData,
      id: eventId,
    });
  }

  return { events, remainder };
}

/**
 * Authenticated SSE client using `fetch` streaming (`Authorization: Bearer`)
 * with exponential backoff reconnect and clean shutdown.
 */
class RealtimeStreamClient {
  /**
   * @param {{
   *   getBaseUrl?: () => string,
   *   getToken: () => string | null,
   *   fetchImpl?: typeof fetch,
   *   onEvent?: (evt: { event: string, data: any, id: string | null }) => void,
   *   onStatusChange?: (status: string) => void,
   *   minRetryMs?: number,
   *   maxRetryMs?: number
   * }} options
   */
  constructor(options = {}) {
    this.getBaseUrl =
      typeof options.getBaseUrl === 'function' ? options.getBaseUrl : () => '';
    this.getToken =
      typeof options.getToken === 'function' ? options.getToken : () => null;
    this.fetchImpl =
      options.fetchImpl ||
      (typeof globalThis.fetch === 'function'
        ? globalThis.fetch.bind(globalThis)
        : null);
    this.onEvent = typeof options.onEvent === 'function' ? options.onEvent : null;
    this.onStatusChange =
      typeof options.onStatusChange === 'function' ? options.onStatusChange : null;
    this.minRetryMs =
      Number.isFinite(options.minRetryMs) && options.minRetryMs > 0
        ? Number(options.minRetryMs)
        : 1500;
    this.maxRetryMs =
      Number.isFinite(options.maxRetryMs) && options.maxRetryMs >= this.minRetryMs
        ? Number(options.maxRetryMs)
        : 15000;

    this._running = false;
    this._status = 'idle';
    this._controller = null;
    this._retryTimer = null;
    this._retryAttempt = 0;
    this._connectSeq = 0;
  }

  /**
   * @private
   * @param {string} nextStatus
   */
  _setStatus(nextStatus) {
    if (this._status === nextStatus) return;
    this._status = nextStatus;
    try {
      this.onStatusChange?.(nextStatus);
    } catch {
      // Ignore observer errors
    }
  }

  /**
   * Returns current client connection state.
   */
  getState() {
    return {
      running: this._running,
      status: this._status,
      retryAttempt: this._retryAttempt,
    };
  }

  /**
   * Starts streaming SSE events for the current authenticated partner.
   */
  start() {
    if (this._running) return;
    this._running = true;
    this._retryAttempt = 0;
    this._connect();
  }

  /**
   * Aborts any open stream and cancels pending reconnect timers.
   */
  stop() {
    this._running = false;
    this._connectSeq += 1;
    if (this._retryTimer) {
      clearTimeout(this._retryTimer);
      this._retryTimer = null;
    }
    if (this._controller) {
      try {
        this._controller.abort();
      } catch {
        // Ignore abort errors
      }
      this._controller = null;
    }
    this._setStatus('stopped');
  }

  /**
   * Triggers an immediate reconnect when disconnected/reconnecting (e.g. online/visibilitychange).
   */
  reconnectNow() {
    if (!this._running) {
      this.start();
      return;
    }
    if (this._status === 'connected' || this._status === 'connecting') {
      return;
    }
    if (this._retryTimer) {
      clearTimeout(this._retryTimer);
      this._retryTimer = null;
    }
    this._retryAttempt = 0;
    this._connect();
  }

  /**
   * @private
   */
  _scheduleReconnect() {
    if (!this._running || this._retryTimer) return;
    const delayMs = Math.min(
      this.maxRetryMs,
      this.minRetryMs * Math.pow(2, this._retryAttempt)
    );
    this._retryAttempt += 1;
    this._setStatus('reconnecting');

    this._retryTimer = setTimeout(() => {
      this._retryTimer = null;
      if (this._running) {
        this._connect();
      }
    }, delayMs);
    if (typeof this._retryTimer.unref === 'function') {
      this._retryTimer.unref();
    }
  }

  /**
   * @private
   */
  async _connect() {
    if (!this._running || typeof this.fetchImpl !== 'function') return;

    const token = this.getToken();
    if (!token) {
      this._running = false;
      this._setStatus('stopped');
      return;
    }

    if (this._controller) {
      try {
        this._controller.abort();
      } catch {
        // Ignore abort errors
      }
    }

    const controller =
      typeof AbortController !== 'undefined' ? new AbortController() : null;
    this._controller = controller;
    const seq = ++this._connectSeq;
    const baseUrl = String(this.getBaseUrl() || '').trim().replace(/\/+$/, '');
    const url = `${baseUrl}/api/v1/events/stream`;

    this._setStatus('connecting');

    try {
      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'text/event-stream',
        },
        cache: 'no-store',
        signal: controller ? controller.signal : undefined,
      });

      if (!this._running || seq !== this._connectSeq) return;

      if (res.status === 401 || res.status === 403) {
        this._running = false;
        this._controller = null;
        this._setStatus('unauthorized');
        return;
      }

      if (!res.ok || !res.body || typeof res.body.getReader !== 'function') {
        this._controller = null;
        this._scheduleReconnect();
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (this._running && seq === this._connectSeq) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value) continue;

        buffer += decoder.decode(value, { stream: true });
        const parsed = parseSseChunk(buffer);
        buffer = parsed.remainder;

        for (const evt of parsed.events) {
          this._retryAttempt = 0;
          if (this._status !== 'connected') {
            this._setStatus('connected');
          }
          try {
            this.onEvent?.(evt);
          } catch {
            // Never break stream reading on listener error
          }
        }
      }

      if (this._running && seq === this._connectSeq) {
        this._controller = null;
        this._scheduleReconnect();
      }
    } catch (err) {
      if (!this._running || seq !== this._connectSeq || err?.name === 'AbortError') {
        return;
      }
      this._controller = null;
      this._scheduleReconnect();
    }
  }
}

module.exports = {
  VIEW_EVENT_MAP,
  shouldViewHandleEvent,
  parseSseChunk,
  RealtimeStreamClient,
};
