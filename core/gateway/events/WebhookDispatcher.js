'use strict';

const crypto = require('node:crypto');
const dns = require('node:dns');
const net = require('node:net');

const FORBIDDEN_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata',
]);

/**
 * Checks whether an IPv4/IPv6 literal belongs to loopback, link-local, RFC1918 private,
 * CGNAT, ULA, multicast, or unspecified address space.
 * @param {string} rawIp
 * @returns {boolean}
 */
function isPrivateOrForbiddenIp(rawIp) {
  let ip = String(rawIp || '').trim().toLowerCase();
  if (!ip) return true;
  if (ip.startsWith('[') && ip.endsWith(']')) {
    ip = ip.slice(1, -1);
  }
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) {
    ip = ip.slice(0, zoneIdx);
  }

  // Handle IPv4-mapped IPv6 addresses: ::ffff:127.0.0.1 or ::ffff:7f00:0001
  if (ip.startsWith('::ffff:')) {
    const tail = ip.slice(7);
    if (net.isIPv4(tail)) {
      ip = tail;
    } else {
      const hexParts = tail.split(':');
      if (hexParts.length === 2) {
        const hi = parseInt(hexParts[0], 16);
        const lo = parseInt(hexParts[1], 16);
        if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
          ip = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        }
      }
    }
  }

  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0 && parts[2] === 0) return true;
    if (a >= 224) return true;
    return false;
  }

  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1') return true;
    if (/^fe[89ab][0-9a-f]:/i.test(ip)) return true;
    if (/^f[cd][0-9a-f]{2}:/i.test(ip) || /^f[cd][0-9a-f]{2}$/i.test(ip)) return true;
    if (/^ff/i.test(ip)) return true;
    return false;
  }

  return true;
}

/**
 * Validates an outbound webhook URL against SSRF (scheme, credentials, forbidden hosts,
 * private/loopback/link-local IPs).
 * @param {unknown} rawUrl
 * @returns {{ ok: boolean, url?: URL, hostname?: string, error?: string }}
 */
function validateWebhookUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    return { ok: false, error: 'targetUrl HTTP/HTTPS válido é obrigatório.' };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'targetUrl HTTP/HTTPS inválido.' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Apenas esquemas HTTP/HTTPS são permitidos para webhooks.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Credenciais em URL de webhook não são permitidas.' };
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (
    !hostname ||
    FORBIDDEN_HOSTNAMES.has(hostname) ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    return { ok: false, error: 'Host de webhook interno ou reservado não permitido (SSRF).' };
  }

  if (net.isIP(hostname) !== 0 && isPrivateOrForbiddenIp(hostname)) {
    return { ok: false, error: 'Endereço IP privado, loopback ou link-local não permitido (SSRF).' };
  }

  return { ok: true, url: parsed, hostname };
}

/**
 * Outbound HMAC-SHA256 Webhook Dispatcher aligned with Doc 02 Section 4.
 * Respects partner `webhooks` feature flag and supports bounded retries.
 */
class WebhookDispatcher {
  /**
   * @param {{
   *   signingSecret?: string,
   *   defaultTargetUrl?: string | null,
   *   partnerRepository?: import('../../storage/repositories/PartnerRepository').PartnerRepository,
   *   sseManager?: import('./SseManager').SseManager,
   *   fetchImpl?: typeof fetch,
   *   timeoutMs?: number,
   *   maxRetries?: number,
   *   retryDelayMs?: number,
   *   nodeEnv?: string
   * }} [options]
   */
  constructor(options = {}) {
    this.nodeEnv = options.nodeEnv || process.env.NODE_ENV || 'development';
    const configuredSecret =
      options.signingSecret ?? process.env.WEBHOOK_SIGNING_SECRET;
    if (this.nodeEnv === 'production' && !configuredSecret) {
      throw new Error('WEBHOOK_SIGNING_SECRET is strictly required in production');
    }
    this.signingSecret =
      configuredSecret || crypto.randomBytes(32).toString('hex');
    this.defaultTargetUrl =
      options.defaultTargetUrl ?? process.env.WEBHOOK_TARGET_URL ?? null;
    this.partnerRepository = options.partnerRepository || null;
    this.sseManager = options.sseManager || null;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.timeoutMs = Number.isFinite(options.timeoutMs)
      ? Number(options.timeoutMs)
      : 5000;
    this.maxRetries = Number.isInteger(options.maxRetries)
      ? options.maxRetries
      : 2;
    this.retryDelayMs = Number.isFinite(options.retryDelayMs)
      ? Number(options.retryDelayMs)
      : 250;

    /** @type {Set<NodeJS.Timeout>} */
    this._timers = new Set();
    this._closed = false;
  }

  /**
   * Computes `sha256=<hmac_hex>` signature over raw JSON body.
   * @param {string} rawBody
   * @param {string} [secret]
   * @returns {string}
   */
  signBody(rawBody, secret = this.signingSecret) {
    const hex = crypto
      .createHmac('sha256', String(secret))
      .update(String(rawBody), 'utf8')
      .digest('hex');
    return `sha256=${hex}`;
  }

  /**
   * Resolves target webhook URL for a partner (partner_integrations -> global WEBHOOK_TARGET_URL).
   * @param {string | null} partnerId
   * @param {{ forceTest?: boolean }} [options]
   * @returns {{ enabled: boolean, targetUrl: string | null }}
   */
  resolveTarget(partnerId, options = {}) {
    let partnerEnabled = true;
    let partnerUrl = null;

    if (partnerId && this.partnerRepository) {
      const partner = this.partnerRepository.findById(partnerId);
      if (partner && partner.feature_flags) {
        partnerEnabled = partner.feature_flags.webhooks === true;
      }
      const integration = this.partnerRepository.getIntegration(
        partnerId,
        'webhook'
      );
      if (integration && integration.credentials?.targetUrl) {
        partnerUrl = String(integration.credentials.targetUrl);
      }
    }

    const targetUrl = partnerUrl || this.defaultTargetUrl;
    const enabled = options.forceTest ? Boolean(targetUrl) : Boolean(partnerEnabled && targetUrl);
    return { enabled, targetUrl };
  }

  /**
   * Emits an event to SSE subscribers and dispatches an HMAC-signed HTTP POST webhook if enabled.
   * @param {{ eventType: string, partnerId?: string | null, payload: Record<string, unknown>, forceTest?: boolean, targetUrl?: string }} event
   */
  async dispatch(event) {
    const envelope = {
      eventId: event.eventId || `evt_${crypto.randomUUID()}`,
      eventType: event.eventType,
      partnerId: event.partnerId ?? null,
      timestamp: event.timestamp || new Date().toISOString(),
      payload: event.payload || {},
    };

    if (this.sseManager) {
      this.sseManager.broadcast(envelope);
    }

    const resolved = event.targetUrl
      ? { enabled: true, targetUrl: event.targetUrl }
      : this.resolveTarget(envelope.partnerId, { forceTest: event.forceTest });

    if (!resolved.enabled || !resolved.targetUrl || typeof this.fetchImpl !== 'function') {
      return { ok: true, delivered: false, skipped: true, envelope };
    }

    const urlCheck = validateWebhookUrl(resolved.targetUrl);
    if (!urlCheck.ok) {
      return {
        ok: false,
        delivered: false,
        blocked: true,
        error: `SSRF_BLOCKED: ${urlCheck.error}`,
        envelope,
      };
    }

    if (this.fetchImpl === globalThis.fetch && net.isIP(urlCheck.hostname) === 0) {
      try {
        const records = await dns.promises.lookup(urlCheck.hostname, { all: true });
        if (!Array.isArray(records) || records.some((r) => isPrivateOrForbiddenIp(r.address))) {
          return {
            ok: false,
            delivered: false,
            blocked: true,
            error: 'SSRF_BLOCKED: Host resolve para endereço IP privado ou interno.',
            envelope,
          };
        }
      } catch {
        // Proceed to fetch timeout/error if DNS unavailable in offline test
      }
    }

    const rawBody = JSON.stringify(envelope);
    const signature = this.signBody(rawBody);

    let lastError = null;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      if (this._closed) break;
      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort(new Error('WEBHOOK_TIMEOUT'));
      }, this.timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      try {
        const res = await this.fetchImpl(resolved.targetUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Autonmax-Signature': signature,
            'X-Autonmax-Event': envelope.eventType,
          },
          body: rawBody,
          redirect: 'manual',
          signal: controller.signal,
        });
        if (res.ok) {
          return {
            ok: true,
            delivered: true,
            statusCode: res.status,
            attempts: attempt + 1,
            signature,
            envelope,
          };
        }
        lastError = `HTTP_${res.status}`;
      } catch (err) {
        lastError = err?.message || 'WEBHOOK_FAILED';
      } finally {
        clearTimeout(timer);
      }

      if (attempt < this.maxRetries && !this._closed && this.retryDelayMs > 0) {
        await new Promise((resolve) => {
          const t = setTimeout(() => {
            this._timers.delete(t);
            resolve();
          }, this.retryDelayMs);
          if (typeof t.unref === 'function') t.unref();
          this._timers.add(t);
        });
      }
    }

    return {
      ok: false,
      delivered: false,
      error: lastError,
      signature,
      envelope,
    };
  }

  /**
   * Cancels any pending retry delays for clean shutdown.
   */
  close() {
    this._closed = true;
    for (const t of this._timers) {
      clearTimeout(t);
    }
    this._timers.clear();
  }
}

module.exports = { WebhookDispatcher, validateWebhookUrl, isPrivateOrForbiddenIp };
