'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { ChannelAdapter } = require('../ChannelAdapter');
const { VoiceAdapter } = require('../../ai/voice/VoiceAdapter');

const DEFAULT_RETRY_DELAYS = Object.freeze([
  2000, 5000, 10000, 20000, 30000, 60000, 120000,
]);
const DEFAULT_STABILITY_RESET_MS = 120_000;
const DEFAULT_MAX_CONSECUTIVE_FAILURES = 12;
const DEFAULT_MAX_CORRUPTED_RESETS = 2;
const DEFAULT_CORRUPTED_RESET_WINDOW_MS = 10 * 60_000;
const DEFAULT_CORRUPTED_RETRY_BACKOFF_MS = 15_000;
const DEFAULT_RETRY_CACHE_MAX_ENTRIES = 500;
const DEFAULT_RETRY_CACHE_TTL_MS = 10 * 60_000;
const DEFAULT_LID_MAP_MAX_ENTRIES = 1000;
const DEFAULT_LID_MAP_TTL_MS = 24 * 60 * 60_000;
const DEFAULT_OUTBOUND_TEXT_MAX_ENTRIES = 100;
const DEFAULT_OUTBOUND_TEXT_TTL_MS = 20_000;
const DEFAULT_LOGGER_THROTTLE_MS = 30_000;

const LIBSIGNAL_ERROR_PREFIXES = Object.freeze([
  'Failed to decrypt message with any known session',
  'Session error:',
]);
const LIBSIGNAL_WARN_PREFIXES = Object.freeze([
  'Decrypted message with closed session',
  'Closing open session in favor of incoming prekey bundle',
]);

let refCount = 0;
let origError = null;
let origWarn = null;
let flushTimer = null;
let windowActive = false;
const suppressedByTag = new Map();
let activeThrottleMs = 30_000;

function matchLibsignalTag(firstArg, prefixes) {
  if (typeof firstArg !== 'string') return null;
  for (const prefix of prefixes) {
    if (firstArg.startsWith(prefix)) return prefix;
  }
  return null;
}

function flushSummary() {
  flushTimer = null;
  windowActive = false;
  if (suppressedByTag.size > 0) {
    const parts = [];
    for (const [tag, count] of suppressedByTag.entries()) {
      parts.push(`${tag} x${count}`);
    }
    suppressedByTag.clear();
    if (origWarn) {
      origWarn.call(console, `[WA:libsignal] suppressed ${parts.join('; ')}`);
    }
  }
}

function recordLibsignalNoise(tag) {
  if (!windowActive) {
    windowActive = true;
    flushTimer = setTimeout(flushSummary, activeThrottleMs);
    if (typeof flushTimer.unref === 'function') {
      flushTimer.unref();
    }
    if (origWarn) {
      origWarn.call(
        console,
        `[WA:libsignal] ${tag} (stack suppressed; throttling for ${Math.round(activeThrottleMs / 1000)}s)`
      );
    }
    return;
  }
  suppressedByTag.set(tag, (suppressedByTag.get(tag) || 0) + 1);
}

function acquireLibsignalFilter(throttleMs) {
  if (refCount === 0) {
    origError = console.error;
    origWarn = console.warn;
    activeThrottleMs = Math.max(50, Number(throttleMs) || 30_000);
    console.error = function libsignalThrottledError(...args) {
      const tag = matchLibsignalTag(args[0], LIBSIGNAL_ERROR_PREFIXES);
      if (tag) {
        recordLibsignalNoise(tag);
        return;
      }
      return origError.apply(console, args);
    };
    console.warn = function libsignalThrottledWarn(...args) {
      const tag = matchLibsignalTag(args[0], LIBSIGNAL_WARN_PREFIXES);
      if (tag) {
        recordLibsignalNoise(tag);
        return;
      }
      return origWarn.apply(console, args);
    };
  }
  refCount += 1;
}

function releaseLibsignalFilter() {
  refCount = Math.max(0, refCount - 1);
  if (refCount === 0) {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    windowActive = false;
    const savedError = origError;
    const savedWarn = origWarn;
    try {
      if (suppressedByTag.size > 0) {
        flushSummary();
      }
    } finally {
      origError = null;
      origWarn = null;
      if (savedError) console.error = savedError;
      if (savedWarn) console.warn = savedWarn;
    }
  }
}

/**
 * Bounded, timer-free FIFO + lazy-TTL cache implementing Baileys CacheStore.
 */
class BoundedRetryCache {
  /**
   * @param {{ maxEntries?: number, ttlMs?: number }} [options]
   */
  constructor(options = {}) {
    this.maxEntries = Math.max(1, Number(options.maxEntries) || DEFAULT_RETRY_CACHE_MAX_ENTRIES);
    this.ttlMs = Math.max(1, Number(options.ttlMs) || DEFAULT_RETRY_CACHE_TTL_MS);
    /** @type {Map<string, { value: any, expiresAt: number }>} */
    this._store = new Map();
  }

  /**
   * Removes expired entries lazily without creating timers.
   * @param {number} now
   * @private
   */
  _pruneExpired(now) {
    for (const [k, entry] of this._store.entries()) {
      if (entry.expiresAt <= now) {
        this._store.delete(k);
      }
    }
  }

  get(key) {
    const entry = this._store.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this._store.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key, value) {
    const now = Date.now();
    if (this._store.has(key)) {
      this._store.delete(key);
    }
    this._pruneExpired(now);
    while (this._store.size >= this.maxEntries) {
      const oldestKey = this._store.keys().next().value;
      if (oldestKey === undefined) break;
      this._store.delete(oldestKey);
    }
    this._store.set(key, { value, expiresAt: now + this.ttlMs });
  }

  del(key) {
    this._store.delete(key);
  }

  flushAll() {
    this._store.clear();
  }
}

function defaultLoadBaileys() {
  return require('@whiskeysockets/baileys');
}

function defaultLoadQrCode() {
  return require('qrcode');
}

/**
 * Computes jittered exponential/stepped reconnect delay from retryDelays.
 * @param {number} attemptIndex
 * @param {readonly number[]} retryDelays
 * @returns {number}
 */
function computeBackoffDelay(attemptIndex, retryDelays = DEFAULT_RETRY_DELAYS) {
  const base = retryDelays[Math.min(attemptIndex, retryDelays.length - 1)] || 2000;
  const jitter = Math.floor(Math.random() * Math.min(1000, base * 0.2));
  return base + jitter;
}

/**
 * Extracts normalized digits from a WhatsApp JID (stripping device suffix `:NN`).
 * @param {string | null | undefined} jid
 * @returns {string}
 */
function extractJidDigits(jid) {
  return String(jid || '')
    .split('@')[0]
    .split(':')[0]
    .replace(/\D/g, '');
}

/**
 * Extracts epoch milliseconds from Baileys `msg.messageTimestamp` (number, numeric string, or Long).
 * @param {unknown} rawTs
 * @returns {number | null}
 */
function extractMessageTimestampMs(rawTs) {
  if (rawTs === null || rawTs === undefined) return null;
  let num = null;
  if (typeof rawTs === 'number') {
    num = rawTs;
  } else if (typeof rawTs === 'string' && /^\d+$/.test(rawTs.trim())) {
    num = Number(rawTs.trim());
  } else if (typeof rawTs === 'object') {
    if (typeof rawTs.toNumber === 'function') {
      num = rawTs.toNumber();
    } else if (Number.isFinite(Number(rawTs.low))) {
      num = Number(rawTs.low);
    }
  }
  if (!Number.isFinite(num) || num <= 0) return null;
  return num < 1e12 ? num * 1000 : num;
}

/**
 * Normalizes message text for short-lived outbound echo correlation.
 * @param {unknown} text
 * @returns {string}
 */
function normalizeEchoText(text) {
  return String(text || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

/**
 * Classifies an allowlisted human WhatsApp message payload (ignoring protocol/reaction/key events).
 * @param {Record<string, any> | null | undefined} content
 * @returns {{ allowed: boolean, mediaType: string, hasMedia: boolean, text: string }}
 */
function classifyHumanMessagePayload(content) {
  if (!content || typeof content !== 'object') {
    return { allowed: false, mediaType: 'unknown', hasMedia: false, text: '' };
  }
  if (typeof content.conversation === 'string') {
    return { allowed: true, mediaType: 'text', hasMedia: false, text: content.conversation };
  }
  if (content.extendedTextMessage && typeof content.extendedTextMessage === 'object') {
    return {
      allowed: true,
      mediaType: 'text',
      hasMedia: false,
      text: String(content.extendedTextMessage.text || ''),
    };
  }
  if (content.imageMessage && typeof content.imageMessage === 'object') {
    return {
      allowed: true,
      mediaType: 'image',
      hasMedia: true,
      text: String(content.imageMessage.caption || ''),
    };
  }
  if (content.videoMessage && typeof content.videoMessage === 'object') {
    return {
      allowed: true,
      mediaType: 'video',
      hasMedia: true,
      text: String(content.videoMessage.caption || ''),
    };
  }
  if (content.audioMessage && typeof content.audioMessage === 'object') {
    return { allowed: true, mediaType: 'audio', hasMedia: true, text: '' };
  }
  if (content.documentMessage && typeof content.documentMessage === 'object') {
    return {
      allowed: true,
      mediaType: 'document',
      hasMedia: true,
      text: String(content.documentMessage.caption || ''),
    };
  }
  if (content.stickerMessage && typeof content.stickerMessage === 'object') {
    return { allowed: true, mediaType: 'sticker', hasMedia: true, text: '' };
  }
  return { allowed: false, mediaType: 'unknown', hasMedia: false, text: '' };
}

/**
 * WhatsApp Baileys ChannelAdapter:
 * - Preserves #000000 QR rendering, syncFullHistory: false, Browsers.ubuntu('Chrome'),
 *   anti-loop self-echo guards, stepped backoff without credential wipe, and 2-min stability reset.
 * - Cleans all socket event listeners via `ev.removeAllListeners()` before reconnect/disconnect.
 * - Delegates message idempotency to post-commit SQLite (`processed_events`) instead of premature memory sets.
 * - Routes audio messages through VoiceAdapter and emits polite fallback events on STT failure.
 */
class WhatsAppBaileysAdapter extends ChannelAdapter {
  /**
   * @param {{
   *   authDirResolver?: (sessionKey: string) => string,
   *   partnerIdResolver?: (sessionKey: string) => string | null,
   *   voiceAdapter?: VoiceAdapter,
   *   baileysLoader?: () => Record<string, any>,
   *   qrCodeLoader?: () => Record<string, any>,
   *   retryDelays?: number[],
   *   stabilityResetMs?: number,
   *   maxConsecutiveFailures?: number,
   *   onQrUpdate?: (payload: { sessionKey: string, qrBase64: string | null, rawQr: string | null, status: string }) => void,
   *   onConnectionChange?: (payload: { sessionKey: string, status: string, reason?: string }) => void,
   *   logger?: Console
   * }} [options]
   */
  constructor(options = {}) {
    super();
    this.authDirResolver = options.authDirResolver || null;
    this.partnerIdResolver = options.partnerIdResolver || null;
    this.voiceAdapter = options.voiceAdapter || null;
    this.baileysLoader = options.baileysLoader || defaultLoadBaileys;
    this.qrCodeLoader = options.qrCodeLoader || defaultLoadQrCode;
    this.retryDelays = Array.isArray(options.retryDelays)
      ? [...options.retryDelays]
      : [...DEFAULT_RETRY_DELAYS];
    this.stabilityResetMs = Number.isFinite(options.stabilityResetMs)
      ? Number(options.stabilityResetMs)
      : DEFAULT_STABILITY_RESET_MS;
    this.maxConsecutiveFailures = Number.isInteger(options.maxConsecutiveFailures)
      ? options.maxConsecutiveFailures
      : DEFAULT_MAX_CONSECUTIVE_FAILURES;
    this.maxCorruptedResets = Math.max(
      1,
      Number(options.maxCorruptedResets ?? process.env.WA_MAX_CORRUPTED_RESETS) ||
        DEFAULT_MAX_CORRUPTED_RESETS
    );
    this.corruptedResetWindowMs = Math.max(
      1_000,
      Number(options.corruptedResetWindowMs) || DEFAULT_CORRUPTED_RESET_WINDOW_MS
    );
    this.corruptedRetryBackoffMs =
      options.corruptedRetryBackoffMs !== undefined &&
      Number.isFinite(Number(options.corruptedRetryBackoffMs))
        ? Math.max(0, Number(options.corruptedRetryBackoffMs))
        : DEFAULT_CORRUPTED_RETRY_BACKOFF_MS;
    this.onQrUpdate = options.onQrUpdate || null;
    this.onConnectionChange = options.onConnectionChange || null;
    this.onSessionSuperseded = options.onSessionSuperseded || null;
    this.onHumanReplyDetected =
      typeof options.onHumanReplyDetected === 'function'
        ? options.onHumanReplyDetected
        : null;
    this.autoPauseOnPhoneReply =
      options.autoPauseOnPhoneReply ??
      (process.env.WA_AUTO_PAUSE_ON_PHONE_REPLY !== 'false');
    this.lidMapMaxEntries = Math.max(
      1,
      Number(options.lidMapMaxEntries) || DEFAULT_LID_MAP_MAX_ENTRIES
    );
    this.lidMapTtlMs = Math.max(
      1,
      Number(options.lidMapTtlMs) || DEFAULT_LID_MAP_TTL_MS
    );
    this.outboundTextMaxEntries = Math.max(
      1,
      Number(options.outboundTextMaxEntries) || DEFAULT_OUTBOUND_TEXT_MAX_ENTRIES
    );
    this.outboundTextTtlMs = Math.max(
      1,
      Number(options.outboundTextTtlMs) || DEFAULT_OUTBOUND_TEXT_TTL_MS
    );
    this.logger = options.logger || console;
    this.enableLibsignalLogThrottle =
      options.enableLibsignalLogThrottle ??
      (process.env.NODE_ENV !== 'test' && process.env.WA_SUPPRESS_LIBSIGNAL_NOISE !== 'false');
    this.libsignalThrottleMs = Math.max(50, Number(options.libsignalThrottleMs) || 30_000);
    this._ownsLibsignalFilter = false;

    /** @type {Map<string, Record<string, any>>} */
    this._sessions = new Map();
    /** @type {Set<string>} */
    this._recentGlobalSentIds = new Set();
  }

  /**
   * Ensures a state container exists for `sessionKey`.
   * @private
   */
  _ensureState(sessionKey) {
    let st = this._sessions.get(sessionKey);
    if (!st) {
      st = {
        sessionKey,
        status: 'DISCONNECTED',
        sock: null,
        lastQrBase64: null,
        lastRawQr: null,
        retryCount: 0,
        reconnectAttempts: 0,
        corruptedResetCount: 0,
        lastCorruptedResetAt: 0,
        retryCache: null,
        isInitializing: false,
        isPairingReset: false,
        phoneNumber: null,
        lidNumber: null,
        connectedAtMs: 0,
        lastEventTime: Date.now(),
        stabilityTimer: null,
        reconnectTimer: null,
        recentSentTexts: new Set(),
        sentMsgIds: new Set(),
        lidToPnMap: new BoundedRetryCache({
          maxEntries: this.lidMapMaxEntries,
          ttlMs: this.lidMapTtlMs,
        }),
        recentOutboundTexts: new BoundedRetryCache({
          maxEntries: this.outboundTextMaxEntries,
          ttlMs: this.outboundTextTtlMs,
        }),
      };
      this._sessions.set(sessionKey, st);
    }
    return st;
  }

  /**
   * Resolves the filesystem auth directory for `sessionKey`.
   * @private
   */
  _resolveAuthDir(sessionKey) {
    return this.authDirResolver
      ? this.authDirResolver(sessionKey)
      : path.resolve(
        process.cwd(),
        'workspace',
        'sessions',
        String(sessionKey).replace(/[^a-zA-Z0-9_-]/g, '_'),
        'baileys_auth'
      );
  }

  /**
   * Purges Baileys credential files in `authDir` while preserving session metadata.
   * @private
   */
  _purgeAuthCredentials(authDir) {
    if (!authDir || !fs.existsSync(authDir)) return;
    const preserved = new Set(['active_context.json', 'session.json']);
    for (const file of fs.readdirSync(authDir)) {
      if (!preserved.has(file)) {
        try {
          fs.rmSync(path.join(authDir, file), { recursive: true, force: true });
        } catch {
          // Ignore individual file removal errors.
        }
      }
    }
  }

  /**
   * Clears all active timers and removes all Baileys socket listeners safely.
   * @private
   */
  _teardownSocket(st, reason) {
    if (st.stabilityTimer) {
      clearTimeout(st.stabilityTimer);
      st.stabilityTimer = null;
    }
    if (st.reconnectTimer) {
      clearTimeout(st.reconnectTimer);
      st.reconnectTimer = null;
    }
    if (st.sock) {
      try {
        if (st.sock.ev && typeof st.sock.ev.removeAllListeners === 'function') {
          st.sock.ev.removeAllListeners();
        }
      } catch {
        // Ignore listener cleanup errors.
      }
      try {
        if (st.sock.ws && typeof st.sock.ws.close === 'function') {
          st.sock.ws.close();
        }
      } catch {
        // Ignore ws close errors.
      }
      try {
        if (typeof st.sock.end === 'function') {
          st.sock.end(reason ? new Error(reason) : undefined);
        }
      } catch {
        // Ignore socket end errors.
      }
      st.sock = null;
    }
    try {
      st.retryCache?.flushAll();
    } catch {
      // Ignore retry cache cleanup errors.
    }
    st.retryCache = null;
  }

  /**
   * Creates a silent Baileys ILogger with throttled error/fatal summaries.
   * @param {string} sessionKey
   * @private
   */
  _createBaileysLogger(sessionKey) {
    const adapterLogger = this.logger;
    let lastReportAt = 0;
    let suppressed = 0;

    const reportThrottled = (lvl, args) => {
      const now = Date.now();
      if (now - lastReportAt >= DEFAULT_LOGGER_THROTTLE_MS) {
        const suffix = suppressed > 0 ? ` (suppressed ${suppressed} previous messages)` : '';
        suppressed = 0;
        lastReportAt = now;
        const firstStr = args.find((a) => typeof a === 'string');
        const firstObj = args.find((a) => a && typeof a === 'object');
        const summary = firstStr || firstObj?.msg || firstObj?.message || lvl;
        adapterLogger.warn?.(
          `[WA:${sessionKey}] baileys ${lvl}: ${String(summary).slice(0, 180)}${suffix}`
        );
      } else {
        suppressed += 1;
      }
    };

    const logger = {
      level: 'silent',
      trace() {},
      debug() {},
      info() {},
      warn() {},
      error(...args) {
        reportThrottled('error', args);
      },
      fatal(...args) {
        reportThrottled('fatal', args);
      },
      child() {
        return logger;
      },
    };
    return logger;
  }

  /**
   * Encodes QR string into high-contrast black (#000000) on white (#FFFFFF) PNG data URL.
   * @param {string} rawQr
   * @returns {Promise<string>}
   */
  async encodeQrDataUrl(rawQr) {
    const QRCode = this.qrCodeLoader();
    return QRCode.toDataURL(rawQr, {
      margin: 4,
      scale: 8,
      color: { dark: '#000000', light: '#FFFFFF' },
    });
  }

  /**
   * Initializes Baileys socket for `sessionKey`.
   * @param {string} sessionKey
   */
  async connect(sessionKey) {
    const st = this._ensureState(sessionKey);
    if (st.isInitializing || st.status === 'CONNECTED') {
      return;
    }
    if (st.status === 'STANDBY') {
      st.status = 'DISCONNECTED';
      st.retryCount = 0;
      st.reconnectAttempts = 0;
    }

    if (this.enableLibsignalLogThrottle && !this._ownsLibsignalFilter) {
      acquireLibsignalFilter(this.libsignalThrottleMs);
      this._ownsLibsignalFilter = true;
    }

    st.isInitializing = true;
    st.lastEventTime = Date.now();
    const authDir = this._resolveAuthDir(sessionKey);

    fs.mkdirSync(authDir, { recursive: true });

    try {
      // Teardown any stale socket & listeners before creating a fresh socket
      this._teardownSocket(st);
      const retryCache = new BoundedRetryCache();
      st.retryCache = retryCache;

      const baileys = this.baileysLoader();
      const {
        makeWASocket,
        useMultiFileAuthState,
        DisconnectReason,
        Browsers,
        downloadMediaMessage,
        fetchLatestWaWebVersion,
      } = baileys;

      let waVersion = [2, 3000, 1056658690];
      const envVersion = String(process.env.WA_WEB_VERSION || '')
        .split('.')
        .map((n) => Number.parseInt(n, 10))
        .filter((n) => Number.isInteger(n) && n > 0);
      if (envVersion.length === 3) {
        waVersion = envVersion;
      } else if (process.env.NODE_ENV !== 'test' && typeof fetchLatestWaWebVersion === 'function') {
        try {
          const res = await fetchLatestWaWebVersion({ timeout: 8000 });
          if (res?.isLatest && Array.isArray(res?.version) && res.version.length === 3) {
            waVersion = res.version;
          }
        } catch (_) {}
      }

      const { state, saveCreds } = await useMultiFileAuthState(authDir);

      const sock = makeWASocket({
        auth: state,
        version: waVersion,
        logger: this._createBaileysLogger(sessionKey),
        msgRetryCounterCache: retryCache,
        maxMsgRetryCount: 3,
        retryRequestDelayMs: 2500,
        printQRInTerminal: false,
        syncFullHistory: false,
        shouldSyncHistoryMessage: () => false,
        markOnlineOnConnect: true,
        connectTimeoutMs: 60_000,
        defaultQueryTimeoutMs: 90_000,
        keepAliveIntervalMs: 25_000,
        getMessage: async () => ({ conversation: '' }),
        browser: Browsers ? Browsers.ubuntu('Chrome') : ['Ubuntu', 'Chrome', '22.04.4'],
      });

      st.sock = sock;

      sock.ev.on('creds.update', async () => {
        st.lastEventTime = Date.now();
        try {
          await saveCreds();
        } catch (err) {
          this.logger.warn?.(`[WA:${sessionKey}] saveCreds:`, err?.message);
        }
      });

      // Ignore bulk history sync events to conserve RAM (512MB Render limit)
      sock.ev.on('messaging-history.set', () => { });
      sock.ev.on('chats.set', () => { });
      sock.ev.on('contacts.set', () => { });
      sock.ev.on('messages.set', () => { });

      sock.ev.on('messages.upsert', async (upsert) => {
        st.lastEventTime = Date.now();
        if (!upsert || upsert.type !== 'notify' || !Array.isArray(upsert.messages)) {
          return;
        }
        for (const msg of upsert.messages) {
          await this._handleBaileysMessage(st, msg, downloadMediaMessage);
        }
      });

      sock.ev.on('connection.update', async (update) => {
        await this._handleConnectionUpdate(st, update, DisconnectReason, authDir);
      });
    } catch (err) {
      st.isInitializing = false;
      st.status = 'DISCONNECTED';
      throw err;
    }
  }

  /**
   * Resolves a canonical `@s.whatsapp.net` chat JID from `@lid` using Baileys `senderPn`/`participantPn`
   * and the bounded per-session `lidToPnMap` cache (timer-free, lazy TTL + FIFO).
   * @private
   */
  _resolveCanonicalChatJid(st, msg, rawRemoteJid) {
    const raw = String(rawRemoteJid || '');
    if (!raw || raw.endsWith('@g.us') || raw.includes('status@broadcast')) {
      return { canonicalChatJid: raw, rawChatId: null };
    }
    if (!raw.endsWith('@lid')) {
      return { canonicalChatJid: raw, rawChatId: null };
    }

    const myNumber = extractJidDigits(st.sock?.user?.id) || st.phoneNumber || '';
    const myLid = extractJidDigits(st.sock?.user?.lid) || st.lidNumber || '';
    const pnCandidate = msg?.key?.senderPn || msg?.key?.participantPn || '';
    const pnDigits = extractJidDigits(pnCandidate);

    if (
      pnDigits.length >= 10 &&
      pnDigits.length <= 15 &&
      (!myNumber || pnDigits !== myNumber) &&
      (!myLid || pnDigits !== myLid)
    ) {
      const pnJid = `${pnDigits}@s.whatsapp.net`;
      st.lidToPnMap?.set(raw, pnJid);
      return { canonicalChatJid: pnJid, rawChatId: raw };
    }

    const cachedPnJid = st.lidToPnMap?.get(raw);
    if (cachedPnJid) {
      return { canonicalChatJid: cachedPnJid, rawChatId: raw };
    }

    return { canonicalChatJid: raw, rawChatId: null };
  }

  /**
   * Checks and consumes a matching pre-recorded bot outbound text fingerprint to avoid
   * false-positive auto-pause when a `fromMe: true` echo arrives before `sendMessage()` resolves.
   * @private
   */
  _consumeRecentOutboundFingerprint(st, jids, trimmedText) {
    if (!trimmedText || !st.recentOutboundTexts) return false;
    const norm = normalizeEchoText(trimmedText);
    if (!norm) return false;
    for (const jid of jids) {
      if (!jid) continue;
      const digits = extractJidDigits(jid) || String(jid);
      const fp = `${digits}::${norm}`;
      if (st.recentOutboundTexts.get(fp)) {
        st.recentOutboundTexts.del(fp);
        return true;
      }
    }
    return false;
  }

  /**
   * Normalizes and filters incoming Baileys message before emitting to Layer 4 pipeline.
   * Also detects genuine manual replies sent from the store's phone (`fromMe: true`)
   * to trigger `onHumanReplyDetected` safely without bot echo races.
   * @private
   */
  async _handleBaileysMessage(st, msg, downloadMediaMessage) {
    const remoteJid = msg?.key?.remoteJid || '';
    const msgId = msg?.key?.id || '';

    if (!msgId || !remoteJid || remoteJid.includes('status@broadcast')) {
      return;
    }

    // 1. Anti-loop: ignore messages already sent by this bot (session-local & adapter-wide)
    if (st.sentMsgIds.has(msgId) || this._recentGlobalSentIds.has(msgId)) {
      return;
    }

    const myNumber = extractJidDigits(st.sock?.user?.id) || st.phoneNumber || '';
    const myLid = extractJidDigits(st.sock?.user?.lid) || st.lidNumber || '';

    // 1b. Manual phone reply detection (`fromMe: true`): never emits inbound AI event
    if (msg?.key?.fromMe === true) {
      if (!this.autoPauseOnPhoneReply || !this.onHumanReplyDetected) {
        return;
      }
      if (remoteJid.endsWith('@g.us') || remoteJid.includes('status@broadcast')) {
        return;
      }

      const { canonicalChatJid, rawChatId } = this._resolveCanonicalChatJid(st, msg, remoteJid);
      const targetDigits = extractJidDigits(canonicalChatJid);
      const rawDigits = extractJidDigits(remoteJid);
      if (
        (targetDigits && ((myNumber && targetDigits === myNumber) || (myLid && targetDigits === myLid))) ||
        (rawDigits && ((myNumber && rawDigits === myNumber) || (myLid && rawDigits === myLid)))
      ) {
        return;
      }

      const timestampMs = extractMessageTimestampMs(msg?.messageTimestamp);
      if (timestampMs !== null && st.connectedAtMs > 0 && timestampMs < st.connectedAtMs - 2000) {
        return;
      }

      const classified = classifyHumanMessagePayload(msg?.message);
      if (!classified.allowed) {
        return;
      }

      const trimmedText = String(classified.text || '').trim();
      if (
        trimmedText &&
        this._consumeRecentOutboundFingerprint(st, [canonicalChatJid, remoteJid], trimmedText)
      ) {
        return;
      }

      try {
        await this.onHumanReplyDetected({
          sessionKey: st.sessionKey,
          chatId: canonicalChatJid,
          ...(rawChatId ? { rawChatId } : {}),
          messageId: msgId,
          text: trimmedText,
          hasMedia: classified.hasMedia,
          mediaType: classified.mediaType,
          timestampMs: timestampMs ?? Date.now(),
        });
      } catch (err) {
        this.logger.warn?.(
          `[WA:${st.sessionKey}] onHumanReplyDetected failed:`,
          err?.message || err
        );
      }
      return;
    }

    // 2. Anti-loop: ignore messages originating from the bot's own phone number, own LID, or own senderPn
    const senderNumber = extractJidDigits(msg?.key?.participant || remoteJid);
    const senderPnDigits = extractJidDigits(msg?.key?.senderPn);
    if (
      (senderNumber &&
        ((myNumber && myNumber === senderNumber) || (myLid && myLid === senderNumber))) ||
      (senderPnDigits && myNumber && myNumber === senderPnDigits)
    ) {
      return;
    }

    const { canonicalChatJid, rawChatId } = this._resolveCanonicalChatJid(st, msg, remoteJid);

    let text =
      msg.message?.conversation ||
      msg.message?.extendedTextMessage?.text ||
      msg.message?.imageMessage?.caption ||
      '';
    let mediaType = 'text';
    let sttFailed = false;
    let fallbackMessage = null;

    // 3. Audio message transcription via VoiceAdapter (never silent-drop on failure)
    if (!text && msg.message?.audioMessage) {
      mediaType = 'audio';
      if (this.voiceAdapter && typeof downloadMediaMessage === 'function') {
        try {
          const buffer = await downloadMediaMessage(
            msg,
            'buffer',
            {},
            { logger: this.logger }
          );
          const mimeType =
            msg.message.audioMessage.mimetype || 'audio/ogg; codecs=opus';
          const stt = await this.voiceAdapter.transcribe(buffer, mimeType);
          if (stt && stt.ok && stt.text) {
            text = stt.text;
          } else {
            sttFailed = true;
            fallbackMessage =
              stt?.fallbackMessage || VoiceAdapter.FALLBACK_STT_MESSAGE;
          }
        } catch {
          sttFailed = true;
          fallbackMessage = VoiceAdapter.FALLBACK_STT_MESSAGE;
        }
      } else {
        sttFailed = true;
        fallbackMessage = VoiceAdapter.FALLBACK_STT_MESSAGE;
      }
    }

    const trimmedText = String(text || '').trim();
    if (!trimmedText && !sttFailed) {
      return;
    }

    // 4. Anti-echo: drop exact matches of recently sent bot replies
    if (trimmedText) {
      const norm = normalizeEchoText(trimmedText);
      if (st.recentSentTexts.has(norm)) {
        return;
      }
    }

    const partnerId = this.partnerIdResolver
      ? this.partnerIdResolver(st.sessionKey)
      : null;

    await this._emitMessage({
      eventKey: `${st.sessionKey}:${msgId}`,
      msgId,
      sessionKey: st.sessionKey,
      partnerId,
      channel: 'whatsapp',
      chatId: canonicalChatJid,
      ...(rawChatId ? { rawChatId } : {}),
      senderId: msg.key?.participant || canonicalChatJid,
      pushName: msg.pushName || null,
      text: trimmedText,
      mediaType,
      sttFailed,
      fallbackMessage,
      messageKey: msg.key,
      rawMessage: msg,
    });
  }

  /**
   * Handles QR updates, connection open stability reset, and stepped backoff reconnects.
   * @private
   */
  async _handleConnectionUpdate(st, update, DisconnectReason, authDir) {
    const { connection, lastDisconnect, qr } = update || {};
    st.lastEventTime = Date.now();

    if (qr && st.status !== 'STANDBY') {
      st.lastRawQr = qr;
      st.isPairingReset = false;
      st.status = 'PAIRING_READY';
      try {
        st.lastQrBase64 = await this.encodeQrDataUrl(qr);
      } catch {
        st.lastQrBase64 = null;
      }
      this.onQrUpdate?.({
        sessionKey: st.sessionKey,
        qrBase64: st.lastQrBase64,
        rawQr: qr,
        status: st.status,
      });
      this.onConnectionChange?.({
        sessionKey: st.sessionKey,
        status: st.status,
      });
    }

    if (connection === 'open') {
      st.status = 'CONNECTED';
      st.connectedAtMs = Date.now();
      st.isInitializing = false;
      st.isPairingReset = false;
      st.lastQrBase64 = null;
      st.lastRawQr = null;
      st.retryCount = 0;
      const connectedDigits = extractJidDigits(st.sock?.user?.id);
      if (connectedDigits) {
        st.phoneNumber = connectedDigits;
      }
      const connectedLid = extractJidDigits(st.sock?.user?.lid);
      if (connectedLid) {
        st.lidNumber = connectedLid;
      }

      // Enforce exclusive WhatsApp phone/LID ownership across sessions:
      // if an older partner session is bound to the exact same WhatsApp number,
      // disconnect and purge its stale creds so only the newly paired session responds.
      this._evictDuplicatePhoneSessions(st);

      if (st.stabilityTimer) clearTimeout(st.stabilityTimer);
      st.stabilityTimer = setTimeout(() => {
        st.reconnectAttempts = 0;
        st.retryCount = 0;
        st.corruptedResetCount = 0;
        st.lastCorruptedResetAt = 0;
      }, this.stabilityResetMs);
      if (typeof st.stabilityTimer.unref === 'function') {
        st.stabilityTimer.unref();
      }

      this.onConnectionChange?.({
        sessionKey: st.sessionKey,
        status: 'CONNECTED',
      });
      return;
    }

    if (connection === 'close') {
      st.isInitializing = false;
      if (st.stabilityTimer) {
        clearTimeout(st.stabilityTimer);
        st.stabilityTimer = null;
      }

      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const errMsg = String(
        lastDisconnect?.error?.message ||
        lastDisconnect?.error?.stack ||
        lastDisconnect?.error ||
        ''
      );
      const isLoggedOut =
        (DisconnectReason && statusCode === DisconnectReason.loggedOut) ||
        statusCode === 401 ||
        /device_removed|Stream Errored \(conflict\)/i.test(errMsg);
      const isQrExhausted = /QR refs attempts/i.test(errMsg);
      const isCorruptedSession =
        /Bad MAC|No matching sessions|Decryption failed/i.test(errMsg);

      this._teardownSocket(st);

      if (isQrExhausted || isLoggedOut) {
        if (isLoggedOut) {
          this._purgeAuthCredentials(authDir);
          st.phoneNumber = null;
        }
        st.status = isQrExhausted ? 'STANDBY' : 'DISCONNECTED';
        st.isPairingReset = false;
        st.lastQrBase64 = null;
        st.lastRawQr = null;
        st.retryCount = 0;
        st.reconnectAttempts = 0;
        this.onQrUpdate?.({
          sessionKey: st.sessionKey,
          qrBase64: null,
          rawQr: null,
          status: st.status,
        });
        this.onConnectionChange?.({
          sessionKey: st.sessionKey,
          status: st.status,
          reason: errMsg,
        });
        return;
      }

      if (isCorruptedSession) {
        const now = Date.now();
        if (
          st.lastCorruptedResetAt > 0 &&
          now - st.lastCorruptedResetAt > this.corruptedResetWindowMs
        ) {
          st.corruptedResetCount = 0;
        }

        if (st.corruptedResetCount >= this.maxCorruptedResets) {
          this.logger.warn?.(
            `[WA:${st.sessionKey}] corrupted session reset limit reached (${st.corruptedResetCount}/${this.maxCorruptedResets}); parking in STANDBY for manual QR re-pairing.`
          );
          st.status = 'STANDBY';
          st.isInitializing = false;
          st.lastQrBase64 = null;
          st.lastRawQr = null;
          this.onConnectionChange?.({
            sessionKey: st.sessionKey,
            status: 'STANDBY',
            reason: 'CORRUPTED_SESSION_MAX_RESETS',
          });
          return;
        }

        st.corruptedResetCount += 1;
        st.lastCorruptedResetAt = now;
        this._purgeAuthCredentials(authDir);
        const isFirstReset = st.corruptedResetCount === 1;
        if (isFirstReset) {
          st.retryCount = 0;
          st.reconnectAttempts = 0;
        }
        const delayMs = isFirstReset ? 2000 : this.corruptedRetryBackoffMs;
        st.lastQrBase64 = null;
        st.lastRawQr = null;
        st.isInitializing = false;
        st.status = 'RECONNECTING';

        this.onConnectionChange?.({
          sessionKey: st.sessionKey,
          status: 'RECONNECTING',
          reason: errMsg,
        });

        st.reconnectTimer = setTimeout(() => {
          st.reconnectTimer = null;
          if (st.status !== 'STANDBY' && st.status !== 'DISCONNECTED') {
            this.connect(st.sessionKey).catch((err) => {
              this.logger.warn?.(`[WA:${st.sessionKey}] corrupted session restart failed:`, err?.message);
            });
          }
        }, delayMs);
        if (typeof st.reconnectTimer.unref === 'function') {
          st.reconnectTimer.unref();
        }
        return;
      }

      if (st.reconnectAttempts >= this.maxConsecutiveFailures) {
        st.status = 'DISCONNECTED';
        this.onConnectionChange?.({
          sessionKey: st.sessionKey,
          status: 'DISCONNECTED',
          reason: 'MAX_RECONNECT_ATTEMPTS',
        });
        return;
      }

      st.status = 'RECONNECTING';
      const delayMs = computeBackoffDelay(st.retryCount, this.retryDelays);
      st.retryCount += 1;
      st.reconnectAttempts += 1;

      this.onConnectionChange?.({
        sessionKey: st.sessionKey,
        status: 'RECONNECTING',
        reason: errMsg,
      });

      st.reconnectTimer = setTimeout(() => {
        st.reconnectTimer = null;
        if (st.status !== 'STANDBY' && st.status !== 'DISCONNECTED') {
          this.connect(st.sessionKey).catch((err) => {
            this.logger.warn?.(`[WA:${st.sessionKey}] reconnect failed:`, err?.message);
          });
        }
      }, delayMs);
      if (typeof st.reconnectTimer.unref === 'function') {
        st.reconnectTimer.unref();
      }
    }
  }

  /**
   * Disconnects and wipes Baileys credentials of any older session currently bound
   * to the same WhatsApp phoneNumber or LID as `activeState`, preventing dual-session
   * duplicate replies and cross-account context leakage when the same number is re-paired.
   * @param {Record<string, any>} activeState
   * @private
   */
  _evictDuplicatePhoneSessions(activeState) {
    const activePhone = activeState?.phoneNumber || '';
    const activeLid = activeState?.lidNumber || '';
    if (!activePhone && !activeLid) return;

    for (const [otherKey, other] of this._sessions.entries()) {
      if (otherKey === activeState.sessionKey) continue;
      const otherPhone = extractJidDigits(other.sock?.user?.id) || other.phoneNumber || '';
      const otherLid = extractJidDigits(other.sock?.user?.lid) || other.lidNumber || '';
      const samePhone = Boolean(activePhone && otherPhone && activePhone === otherPhone);
      const sameLid = Boolean(activeLid && otherLid && activeLid === otherLid);
      if (!samePhone && !sameLid) continue;

      this.logger.warn?.(
        `[WA:${activeState.sessionKey}] Evicting superseded session "${otherKey}" bound to same WhatsApp account (${activePhone || activeLid})`
      );
      other.status = 'DISCONNECTED';
      other.isInitializing = false;
      other.isPairingReset = false;
      other.lastQrBase64 = null;
      other.lastRawQr = null;
      other.phoneNumber = null;
      other.lidNumber = null;
      this._teardownSocket(other, 'SUPERSEDED_BY_NEWER_SESSION');

      const otherAuthDir = this._resolveAuthDir(otherKey);
      this._purgeAuthCredentials(otherAuthDir);

      this.onConnectionChange?.({
        sessionKey: otherKey,
        status: 'DISCONNECTED',
        reason: 'SUPERSEDED_BY_NEWER_SESSION',
      });
      this.onSessionSuperseded?.({
        supersededSessionKey: otherKey,
        activeSessionKey: activeState.sessionKey,
        phoneNumber: activePhone || null,
        lidNumber: activeLid || null,
      });
    }
  }

  /**
   * Non-destructive reconnect preserving `baileys_auth/creds.json`.
   * @param {string} sessionKey
   */
  async forceReconnect(sessionKey) {
    const st = this._ensureState(sessionKey);
    st.isInitializing = false;
    st.isPairingReset = false;
    st.status = 'DISCONNECTED';
    st.retryCount = 0;
    st.reconnectAttempts = 0;
    st.lastEventTime = Date.now();
    this._teardownSocket(st, 'FORCE_RECONNECT');
    await this.connect(sessionKey);
  }

  /**
   * Explicit pairing reset with anti-concurrency guard: purges session auth credentials
   * (preserving metadata) and starts a fresh connection to generate a new QR code.
   * @param {string} sessionKey
   */
  async forceResetPairing(sessionKey) {
    const st = this._ensureState(sessionKey);
    if (st.isPairingReset) {
      return { ok: false, inProgress: true, sessionKey };
    }
    st.isPairingReset = true;
    st.isInitializing = false;
    st.status = 'DISCONNECTED';
    st.retryCount = 0;
    st.reconnectAttempts = 0;
    st.corruptedResetCount = 0;
    st.lastCorruptedResetAt = 0;
    st.lastRawQr = null;
    st.lastQrBase64 = null;
    st.phoneNumber = null;
    st.connectedAtMs = 0;
    st.lidToPnMap?.flushAll();
    st.recentOutboundTexts?.flushAll();
    st.lastEventTime = Date.now();

    try {
      this._teardownSocket(st, 'FORCE_RESET_PAIRING');
      const authDir = this._resolveAuthDir(sessionKey);
      this._purgeAuthCredentials(authDir);
      fs.mkdirSync(authDir, { recursive: true });
      await this.connect(sessionKey);
      return { ok: true, inProgress: false, sessionKey };
    } catch (err) {
      st.isPairingReset = false;
      throw err;
    }
  }

  /**
   * Actively waits until `lastQrBase64` is ready, or status reaches `CONNECTED` / `STANDBY`,
   * or `timeoutMs` elapses — without leaking timers.
   * @param {string} sessionKey
   * @param {{ timeoutMs?: number, pollMs?: number }} [options]
   */
  async waitForQr(sessionKey, options = {}) {
    const timeoutMs = Number.isFinite(options.timeoutMs)
      ? Math.max(0, Number(options.timeoutMs))
      : 15000;
    const pollMs = Number.isFinite(options.pollMs)
      ? Math.max(10, Number(options.pollMs))
      : 200;

    const isDone = (st) =>
      Boolean(st && (st.lastQrBase64 || st.status === 'CONNECTED' || st.status === 'STANDBY'));

    let st = this._sessions.get(sessionKey);
    if (isDone(st)) {
      return {
        sessionKey,
        status: st.status,
        qrBase64: st.lastQrBase64 || null,
        rawText: st.lastRawQr || null,
        timedOut: false,
      };
    }

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const stepMs = Math.min(pollMs, remaining);
      let timer = null;
      try {
        await new Promise((resolve) => {
          timer = setTimeout(resolve, stepMs);
          if (typeof timer.unref === 'function') timer.unref();
        });
      } finally {
        if (timer) clearTimeout(timer);
      }
      st = this._sessions.get(sessionKey);
      if (isDone(st)) {
        return {
          sessionKey,
          status: st.status,
          qrBase64: st.lastQrBase64 || null,
          rawText: st.lastRawQr || null,
          timedOut: false,
        };
      }
    }

    st = this._sessions.get(sessionKey);
    return {
      sessionKey,
      status: st ? st.status : 'DISCONNECTED',
      qrBase64: st?.lastQrBase64 || null,
      rawText: st?.lastRawQr || null,
      timedOut: true,
    };
  }

  /**
   * Returns real-time watchdog diagnostics for `sessionKey`.
   * @param {string} sessionKey
   */
  getSessionDiagnostics(sessionKey) {
    const st = this._sessions.get(sessionKey);
    if (!st) {
      return {
        sessionKey,
        status: 'DISCONNECTED',
        phoneNumber: null,
        lastEventTime: null,
        reconnectAttempts: 0,
        retryCount: 0,
        corruptedResetCount: 0,
        isInitializing: false,
        isPairingReset: false,
        hasQr: false,
      };
    }
    const phoneNumber =
      extractJidDigits(st.sock?.user?.id) || st.phoneNumber || null;
    return {
      sessionKey,
      status: st.status,
      phoneNumber,
      lastEventTime: st.lastEventTime || null,
      reconnectAttempts: st.reconnectAttempts,
      retryCount: st.retryCount,
      corruptedResetCount: st.corruptedResetCount || 0,
      isInitializing: st.isInitializing,
      isPairingReset: Boolean(st.isPairingReset),
      hasQr: Boolean(st.lastQrBase64),
    };
  }

  /**
   * Disconnects and cleans up listeners/timers for `sessionKey` (never wipes credentials).
   * @param {string} sessionKey
   */
  async disconnect(sessionKey) {
    const st = this._sessions.get(sessionKey);
    if (!st) return;

    st.status = 'DISCONNECTED';
    st.isInitializing = false;
    st.isPairingReset = false;
    st.lastQrBase64 = null;
    st.lastRawQr = null;
    st.lastEventTime = Date.now();
    this._teardownSocket(st, 'SESSION_DISCONNECTED');
    this.onConnectionChange?.({
      sessionKey,
      status: 'DISCONNECTED',
      reason: 'MANUAL_DISCONNECT',
    });
  }

  /**
   * Returns current connection state for `sessionKey`.
   * @param {string} sessionKey
   */
  async getStatus(sessionKey) {
    const st = this._sessions.get(sessionKey);
    return st ? st.status : 'DISCONNECTED';
  }

  /**
   * Returns pairing QR payload if available.
   * @param {string} sessionKey
   */
  async getQr(sessionKey) {
    const st = this._sessions.get(sessionKey);
    if (!st || !st.lastQrBase64) return null;
    return {
      qrBase64: st.lastQrBase64,
      rawText: st.lastRawQr || '',
    };
  }

  /**
   * Marks messages as read when socket supports `readMessages`.
   * @param {string} sessionKey
   * @param {Array<Record<string, any>>} messageKeys
   */
  async markRead(sessionKey, messageKeys = []) {
    const st = this._sessions.get(sessionKey);
    if (!st?.sock || typeof st.sock.readMessages !== 'function') return;
    const valid = messageKeys.filter(Boolean);
    if (valid.length > 0) {
      await st.sock.readMessages(valid);
    }
  }

  /**
   * Sends presence (`composing`, `recording`, `paused`) on the active socket.
   * @param {string} sessionKey
   * @param {string} recipientId
   * @param {'composing' | 'recording' | 'paused'} state
   */
  async sendPresence(sessionKey, recipientId, state) {
    const st = this._sessions.get(sessionKey);
    if (!st?.sock || typeof st.sock.sendPresenceUpdate !== 'function') return;
    await st.sock.sendPresenceUpdate(state, recipientId);
  }

  /**
   * Dispatches a message through the active Baileys socket and records sent IDs for anti-loop.
   * @param {string} sessionKey
   * @param {string} recipientId
   * @param {{ text?: string, mediaUrl?: string, type?: 'text' | 'image' | 'audio' | 'document' }} payload
   */
  async sendMessage(sessionKey, recipientId, payload = {}) {
    const st = this._sessions.get(sessionKey);
    if (!st?.sock) {
      throw new Error(`WhatsApp socket not connected for session: ${sessionKey}`);
    }

    let content;
    const type = payload.type || 'text';
    if (type === 'image' && payload.mediaUrl) {
      content = { image: { url: payload.mediaUrl }, caption: payload.text || '' };
    } else if (type === 'audio' && payload.mediaUrl) {
      content = {
        audio: { url: payload.mediaUrl },
        mimetype: 'audio/ogg; codecs=opus',
        ptt: true,
      };
    } else if (type === 'document' && payload.mediaUrl) {
      content = { document: { url: payload.mediaUrl }, caption: payload.text || '' };
    } else {
      content = { text: String(payload.text || '') };
    }

    // Record outbound text fingerprint BEFORE calling sock.sendMessage() so an early
    // `fromMe: true` echo racing ahead of the resolved messageId is never mistaken for a phone reply.
    if (payload.text) {
      const norm = normalizeEchoText(payload.text);
      if (norm && st.recentOutboundTexts) {
        const targetDigits = extractJidDigits(recipientId) || String(recipientId);
        st.recentOutboundTexts.set(`${targetDigits}::${norm}`, true);
        const mappedPn = st.lidToPnMap?.get(String(recipientId));
        if (mappedPn) {
          const pnDigits = extractJidDigits(mappedPn);
          if (pnDigits) {
            st.recentOutboundTexts.set(`${pnDigits}::${norm}`, true);
          }
        }
      }
    }

    const sent = await st.sock.sendMessage(recipientId, content);
    const messageId = sent?.key?.id || `wa_${crypto.randomUUID()}`;
    st.sentMsgIds.add(messageId);
    if (st.sentMsgIds.size > 1000) {
      st.sentMsgIds = new Set(Array.from(st.sentMsgIds).slice(-500));
    }
    this._recentGlobalSentIds.add(messageId);
    if (this._recentGlobalSentIds.size > 1000) {
      this._recentGlobalSentIds = new Set(Array.from(this._recentGlobalSentIds).slice(-500));
    }

    if (payload.text) {
      const norm = String(payload.text).trim().toLowerCase().replace(/\s+/g, ' ');
      st.recentSentTexts.add(norm);
      if (st.recentSentTexts.size > 200) {
        st.recentSentTexts = new Set(Array.from(st.recentSentTexts).slice(-100));
      }
    }

    return {
      messageId,
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * Disconnects all active sessions cleanly for LifecycleManager shutdown.
   */
  async close() {
    try {
      for (const [sessionKey, st] of Array.from(this._sessions.entries())) {
        await this.disconnect(sessionKey);
        st?.lidToPnMap?.flushAll();
        st?.recentOutboundTexts?.flushAll();
      }
      this._sessions.clear();
    } finally {
      if (this._ownsLibsignalFilter) {
        this._ownsLibsignalFilter = false;
        releaseLibsignalFilter();
      }
    }
  }
}

WhatsAppBaileysAdapter.DEFAULT_RETRY_DELAYS = DEFAULT_RETRY_DELAYS;
WhatsAppBaileysAdapter.computeBackoffDelay = computeBackoffDelay;

module.exports = {
  WhatsAppBaileysAdapter,
  DEFAULT_RETRY_DELAYS,
  computeBackoffDelay,
};
