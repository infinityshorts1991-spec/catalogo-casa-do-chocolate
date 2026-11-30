'use strict';

const net = require('node:net');

const DEFAULT_STOREFRONT_LIMIT_PER_MIN = 120;
const DEFAULT_MEDIA_LIMIT_PER_MIN = 300;
const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_MAX_ENTRIES = 2_000;
const DEFAULT_CLEANUP_INTERVAL_MS = 60_000;

function parsePositiveInt(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function isTrustedProxyAddress(rawAddr) {
  const ip = String(rawAddr || '').replace(/^::ffff:/, '').trim();
  if (!ip || net.isIP(ip) === 0) return false;
  if (ip === '127.0.0.1' || ip === '::1') return true;
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  return /^f[cd]/i.test(ip);
}

/**
 * Extracts client IP safely without trusting client-spoofed `X-Forwarded-For` / `CF-Connecting-IP`
 * unless `trustProxy` is explicitly enabled AND the peer socket is a trusted proxy.
 * When `trustProxy` is enabled, uses the rightmost valid hop in `X-Forwarded-For` (set by the edge proxy)
 * rather than the leftmost client-supplied header.
 * @param {import('node:http').IncomingMessage} req
 * @param {{ trustProxy?: boolean }} [options]
 * @returns {string}
 */
function extractClientIp(req, options = {}) {
  const socketIp = String(req?.socket?.remoteAddress || '127.0.0.1').trim();
  const trustProxy =
    options.trustProxy === true ||
    String(process.env.TRUST_PROXY || '').toLowerCase() === 'true';

  if (trustProxy && isTrustedProxyAddress(socketIp)) {
    const cfIp = req?.headers?.['cf-connecting-ip'];
    if (cfIp && typeof cfIp === 'string') {
      const clean = cfIp.trim();
      if (net.isIP(clean) !== 0) return clean;
    }

    const forwarded = req?.headers?.['x-forwarded-for'];
    if (forwarded && typeof forwarded === 'string') {
      const hops = forwarded
        .split(',')
        .map((h) => h.trim())
        .filter((h) => net.isIP(h) !== 0);
      if (hops.length > 0) {
        return hops[hops.length - 1];
      }
    }
  }

  return socketIp || '127.0.0.1';
}

/**
 * Memory-bounded sliding/fixed-window per-IP rate limiter for public storefront & media routes.
 * Enforces a hard `Map` cap of 2,000 entries (FIFO eviction) and `.unref()` periodic cleanup.
 */
class PublicRateLimiter {
  /**
   * @param {{
   *   storefrontLimitPerMin?: number,
   *   mediaLimitPerMin?: number,
   *   windowMs?: number,
   *   maxEntries?: number,
   *   cleanupIntervalMs?: number,
   *   startCleanupTimer?: boolean,
   *   nowFn?: () => number
   * }} [options]
   */
  constructor(options = {}) {
    this.storefrontLimitPerMin = parsePositiveInt(
      options.storefrontLimitPerMin ?? process.env.STOREFRONT_RATE_LIMIT_PER_MIN,
      DEFAULT_STOREFRONT_LIMIT_PER_MIN
    );
    this.mediaLimitPerMin = parsePositiveInt(
      options.mediaLimitPerMin ?? process.env.STOREFRONT_MEDIA_RATE_LIMIT_PER_MIN,
      DEFAULT_MEDIA_LIMIT_PER_MIN
    );
    this.windowMs = parsePositiveInt(options.windowMs, DEFAULT_WINDOW_MS);
    this.maxEntries = parsePositiveInt(options.maxEntries, DEFAULT_MAX_ENTRIES);
    this.cleanupIntervalMs = parsePositiveInt(
      options.cleanupIntervalMs,
      DEFAULT_CLEANUP_INTERVAL_MS
    );
    this.nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
    this.trustProxy =
      options.trustProxy !== undefined
        ? Boolean(options.trustProxy)
        : String(process.env.TRUST_PROXY || '').toLowerCase() === 'true';

    /** @type {Map<string, { count: number, resetAt: number }>} */
    this._entries = new Map();
    /** @type {NodeJS.Timeout | null} */
    this._cleanupTimer = null;

    if (options.startCleanupTimer !== false) {
      this.startCleanupTimer();
    }
  }

  /**
   * Starts periodic expired-entry pruning with `.unref()`.
   */
  startCleanupTimer() {
    if (this._cleanupTimer) return false;
    this._cleanupTimer = setInterval(() => {
      this.pruneExpired();
    }, this.cleanupIntervalMs);
    if (typeof this._cleanupTimer.unref === 'function') {
      this._cleanupTimer.unref();
    }
    return true;
  }

  /**
   * Removes expired entries from the bounded Map.
   * @returns {number}
   */
  pruneExpired() {
    const now = this.nowFn();
    let removed = 0;
    for (const [key, entry] of this._entries.entries()) {
      if (now >= entry.resetAt) {
        this._entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  /**
   * Checks and consumes 1 token for the request IP and bucket (`'storefront'` | `'media'`).
   * @param {import('node:http').IncomingMessage} req
   * @param {'storefront' | 'media'} [bucket='storefront']
   * @returns {{ allowed: boolean, limit: number, remaining: number, retryAfterSeconds: number, resetAt: number, ip: string }}
   */
  consume(req, bucket = 'storefront') {
    const limit =
      bucket === 'media' ? this.mediaLimitPerMin : this.storefrontLimitPerMin;
    const ip = extractClientIp(req, { trustProxy: this.trustProxy });
    const key = `${bucket}:${ip}`;
    const now = this.nowFn();

    let entry = this._entries.get(key);
    if (!entry || now >= entry.resetAt) {
      if (!entry && this._entries.size >= this.maxEntries) {
        // Evict oldest key (FIFO) to strictly respect 2,000-entry RAM cap
        const oldestKey = this._entries.keys().next().value;
        if (oldestKey !== undefined) {
          this._entries.delete(oldestKey);
        }
      }
      entry = { count: 0, resetAt: now + this.windowMs };
      this._entries.set(key, entry);
    }

    entry.count += 1;
    const remaining = Math.max(0, limit - entry.count);
    const allowed = entry.count <= limit;
    const retryAfterSeconds = allowed
      ? 0
      : Math.max(1, Math.ceil((entry.resetAt - now) / 1000));

    return {
      allowed,
      limit,
      remaining,
      retryAfterSeconds,
      resetAt: entry.resetAt,
      ip,
    };
  }

  /**
   * Applies rate limiting to an HTTP request/response.
   * Returns `true` if allowed, or sends `429 RATE_LIMIT_EXCEEDED` with `Retry-After` and returns `false`.
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {'storefront' | 'media'} [bucket='storefront']
   * @param {() => Record<string, unknown>} [metaFactory]
   * @returns {boolean}
   */
  enforce(req, res, bucket = 'storefront', metaFactory = null) {
    const result = this.consume(req, bucket);

    if (!res.headersSent) {
      res.setHeader('X-RateLimit-Limit', String(result.limit));
      res.setHeader('X-RateLimit-Remaining', String(result.remaining));
      res.setHeader(
        'X-RateLimit-Reset',
        String(Math.ceil(result.resetAt / 1000))
      );
    }

    if (!result.allowed) {
      if (!res.headersSent) {
        res.writeHead(429, {
          'Content-Type': 'application/json; charset=utf-8',
          'Retry-After': String(result.retryAfterSeconds),
          'X-RateLimit-Limit': String(result.limit),
          'X-RateLimit-Remaining': '0',
          'X-RateLimit-Reset': String(Math.ceil(result.resetAt / 1000)),
        });
      }
      if (!res.writableEnded) {
        res.end(
          JSON.stringify({
            ok: false,
            error: {
              code: 'RATE_LIMIT_EXCEEDED',
              message: `Limite de requisições excedido. Tente novamente em ${result.retryAfterSeconds}s.`,
              details: {
                bucket,
                limit: result.limit,
                retryAfterSeconds: result.retryAfterSeconds,
              },
            },
            meta: metaFactory ? metaFactory() : { timestamp: new Date().toISOString() },
          })
        );
      }
      return false;
    }

    return true;
  }

  /**
   * Returns diagnostics about current limiter occupancy.
   */
  getStats() {
    return {
      size: this._entries.size,
      maxEntries: this.maxEntries,
      storefrontLimitPerMin: this.storefrontLimitPerMin,
      mediaLimitPerMin: this.mediaLimitPerMin,
      windowMs: this.windowMs,
    };
  }

  /**
   * Stops the cleanup timer and clears tracked entries cleanly.
   */
  stop() {
    if (this._cleanupTimer) {
      clearInterval(this._cleanupTimer);
      this._cleanupTimer = null;
    }
    this._entries.clear();
  }

  close() {
    this.stop();
  }
}

PublicRateLimiter.DEFAULT_STOREFRONT_LIMIT_PER_MIN = DEFAULT_STOREFRONT_LIMIT_PER_MIN;
PublicRateLimiter.DEFAULT_MEDIA_LIMIT_PER_MIN = DEFAULT_MEDIA_LIMIT_PER_MIN;
PublicRateLimiter.DEFAULT_WINDOW_MS = DEFAULT_WINDOW_MS;
PublicRateLimiter.DEFAULT_MAX_ENTRIES = DEFAULT_MAX_ENTRIES;
PublicRateLimiter.extractClientIp = extractClientIp;

module.exports = {
  PublicRateLimiter,
  DEFAULT_STOREFRONT_LIMIT_PER_MIN,
  DEFAULT_MEDIA_LIMIT_PER_MIN,
  DEFAULT_WINDOW_MS,
  DEFAULT_MAX_ENTRIES,
  extractClientIp,
};
