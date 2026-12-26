'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseManager } = require('../storage/DatabaseManager');
const { PartnerRepository } = require('../storage/repositories/PartnerRepository');
const { CustomerRepository } = require('../storage/repositories/CustomerRepository');
const { ConversationRepository } = require('../storage/repositories/ConversationRepository');
const { QueueRepository } = require('../storage/repositories/QueueRepository');
const { VoiceAdapter } = require('../ai/voice/VoiceAdapter');
const { PauseController } = require('./PauseController');
const { MessageDebouncer } = require('./MessageDebouncer');
const { OutboundQueueWorker } = require('./OutboundQueueWorker');

const DEFAULT_MAX_LINES_PER_PARTNER = 2;

/**
 * Validates that a Baileys `creds.json` file exists and contains a non-empty JSON object.
 * Prevents spawning reconnect loops for empty or corrupted credential files.
 * @param {string} credsPath
 * @returns {boolean}
 */
function isValidCredsFile(credsPath) {
  if (!credsPath || !fs.existsSync(credsPath)) return false;
  try {
    const stat = fs.statSync(credsPath);
    if (!stat.isFile() || stat.size < 2) return false;
    const raw = fs.readFileSync(credsPath, 'utf8').trim();
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length > 0);
  } catch {
    return false;
  }
}

/**
 * Extracts normalized WhatsApp phone/LID digits and mtime from a valid `creds.json` file
 * so `restorePersistedSessions()` can deduplicate multiple sessions bound to the same number.
 * @param {string} credsPath
 * @returns {{ phoneNumber: string | null, lidNumber: string | null, mtimeMs: number } | null}
 */
function readCredsIdentity(credsPath) {
  if (!credsPath || !fs.existsSync(credsPath)) return null;
  try {
    const stat = fs.statSync(credsPath);
    if (!stat.isFile() || stat.size < 2) return null;
    const raw = fs.readFileSync(credsPath, 'utf8').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).length === 0) {
      return null;
    }
    const toDigits = (jid) =>
      String(jid || '')
        .split('@')[0]
        .split(':')[0]
        .replace(/\D/g, '') || null;
    return {
      phoneNumber: toDigits(parsed?.me?.id),
      lidNumber: toDigits(parsed?.me?.lid),
      mtimeMs: Number(stat.mtimeMs || 0),
    };
  } catch {
    return null;
  }
}

/**
 * Sanitizes a segment or full key strictly for Windows NTFS compatibility
 * (replaces `:` and non-alphanumeric chars with `_`, avoiding ADS path failures).
 * @param {string} raw
 * @returns {string}
 */
function sanitizeNtfsName(raw) {
  return DatabaseManager.sanitizeKey(String(raw || '').trim())
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 120);
}

/**
 * Normalizes a canonical sessionKey (`pme:{partnerId}:{lineId}` or `pme:{partnerId}`).
 * @param {string} partnerId
 * @param {string} [lineId='default']
 * @returns {string}
 */
function buildSessionKey(partnerId, lineId = 'default') {
  const pid = String(partnerId || '').trim();
  const lid = String(lineId || 'default').trim();
  if (!pid) {
    throw new Error('partnerId is required to build a sessionKey');
  }
  return lid === 'default' ? `pme:${pid}` : `pme:${pid}:${lid}`;
}

/**
 * Parses a sessionKey (`pme:usr_1:line_1` or `pme:usr_1`) into components.
 * @param {string} sessionKey
 * @returns {{ kind: string, partnerId: string, lineId: string, canonicalKey: string }}
 */
function parseSessionKey(sessionKey) {
  const raw = String(sessionKey || '').trim();
  if (!raw || raw.includes('/') || raw.includes('\\') || raw.includes('..') || raw.includes('\0')) {
    throw new Error('Invalid sessionKey');
  }
  const parts = raw.split(':').filter(Boolean);
  if (parts.length === 0) {
    throw new Error('Invalid empty sessionKey');
  }
  if (parts[0] !== 'pme') {
    parts.unshift('pme');
  }
  const partnerId = parts[1] || 'default';
  const lineId = parts[2] || 'default';
  if (!partnerId || partnerId === 'default' && parts.length < 2) {
    throw new Error('Invalid sessionKey partnerId');
  }
  return {
    kind: 'pme',
    partnerId,
    lineId,
    canonicalKey: lineId === 'default' ? `pme:${partnerId}` : `pme:${partnerId}:${lineId}`,
  };
}

/**
 * Multi-session WhatsApp/omnichannel coordinator:
 * - Parameterizes storage root via `SESSIONS_DIR` (default `./workspace/sessions`)
 * - Enforces Windows NTFS-safe paths (`pme_usr_1_line_1`, zero `:`)
 * - Validates partner existence & active authorization before creating sessions
 * - Enforces `MAX_LINES_PER_PARTNER`
 * - Wires the resilient inbound pipeline: Soft-Pause -> Debouncer -> AgentEngine -> Post-Commit Outbox
 */
class SessionManager {
  /**
   * @param {{
   *   dbManager: DatabaseManager,
   *   sessionsDir?: string,
   *   rootDir?: string,
   *   maxLinesPerPartner?: number,
   *   channelAdapter: import('./ChannelAdapter').ChannelAdapter,
   *   agentEngine?: import('../ai/AgentEngine').AgentEngine,
   *   pauseController?: PauseController,
   *   debouncer?: MessageDebouncer,
   *   outboxWorker?: OutboundQueueWorker,
   *   partnerRepository?: PartnerRepository,
   *   customerRepository?: CustomerRepository,
   *   conversationRepository?: ConversationRepository,
   *   queueRepository?: QueueRepository,
   *   onRealtimeEvent?: (event: { eventType: string, partnerId: string | null, payload: Record<string, unknown> }) => void
   * }} deps
   */
  constructor(deps = {}) {
    if (!deps.dbManager) {
      throw new Error('SessionManager requires dbManager');
    }
    if (!deps.channelAdapter) {
      throw new Error('SessionManager requires channelAdapter');
    }

    this.dbManager = deps.dbManager;
    this.sessionsDir = path.resolve(
      deps.sessionsDir ||
        deps.rootDir ||
        process.env.SESSIONS_DIR ||
        path.resolve(process.cwd(), 'workspace', 'sessions')
    );
    this.maxLinesPerPartner = Number.isInteger(deps.maxLinesPerPartner)
      ? deps.maxLinesPerPartner
      : Number(process.env.MAX_LINES_PER_PARTNER || DEFAULT_MAX_LINES_PER_PARTNER);

    this.channelAdapter = deps.channelAdapter;
    this.partnerRepository =
      deps.partnerRepository || new PartnerRepository(deps.dbManager);
    this.customerRepository =
      deps.customerRepository || new CustomerRepository(deps.dbManager);
    this.conversationRepository =
      deps.conversationRepository || new ConversationRepository(deps.dbManager);
    this.queueRepository =
      deps.queueRepository || new QueueRepository(deps.dbManager);

    this.pauseController =
      deps.pauseController ||
      new PauseController({ conversationRepository: this.conversationRepository });
    this.debouncer = deps.debouncer || new MessageDebouncer();
    this.outboxWorker =
      deps.outboxWorker ||
      new OutboundQueueWorker({
        queueRepository: this.queueRepository,
        channelAdapter: this.channelAdapter,
      });
    this.agentEngine = deps.agentEngine || null;
    this.logger = deps.logger || null;
    this.onRealtimeEvent =
      typeof deps.onRealtimeEvent === 'function' ? deps.onRealtimeEvent : null;

    /** @type {Map<string, { sessionKey: string, partnerId: string, lineId: string, authDir: string, sanitizedKey: string }>} */
    this._sessions = new Map();
    /** @type {Map<string, Array<{ resolve: Function, reject: Function }>>} */
    this._batchWaiters = new Map();
    /** @type {Set<string>} */
    this._inFlightEventKeys = new Set();
    /** @type {Map<string, Promise<unknown>>} */
    this._partnerLocks = new Map();
    /** @type {Map<string, Promise<unknown>>} */
    this._sessionLocks = new Map();
    this._unsubscribeAdapter = null;

    if (
      this.channelAdapter &&
      typeof this.channelAdapter === 'object' &&
      !this.channelAdapter.onSessionSuperseded
    ) {
      this.channelAdapter.onSessionSuperseded = ({ supersededSessionKey }) => {
        if (supersededSessionKey) {
          this._sessions.delete(supersededSessionKey);
        }
      };
    }

    fs.mkdirSync(this.sessionsDir, { recursive: true });
  }

  /**
   * Emits a realtime UI event safely without interrupting messaging pipelines.
   * @private
   */
  _emitRealtime(eventType, partnerId, payload = {}) {
    if (!this.onRealtimeEvent) return;
    try {
      this.onRealtimeEvent({
        eventType,
        partnerId: partnerId ? String(partnerId) : null,
        payload,
      });
    } catch {
      // Never allow realtime broadcast failures to interrupt inbound pipeline
    }
  }

  /**
   * Resolves a Windows NTFS-safe credential directory inside `this.sessionsDir`
   * (guaranteed free of `:` characters in all relative segments).
   * @param {string} sessionKey
   * @returns {{ sanitizedKey: string, sessionDir: string, authDir: string }}
   */
  resolveSessionPaths(sessionKey) {
    const parsed = parseSessionKey(sessionKey);
    const sanitizedKey = sanitizeNtfsName(parsed.canonicalKey);
    const sessionDir = path.join(this.sessionsDir, sanitizedKey);
    const authDir = path.join(sessionDir, 'baileys_auth');
    return { sanitizedKey, sessionDir, authDir };
  }

  /**
   * Validates that `partnerId` exists and is active (unless `allowPaused` is set for
   * Soft-Pause Global socket restoration) before creating/resolving a session.
   * @private
   */
  _authorizePartner(partnerId, options = {}) {
    const partner = this.partnerRepository.findById(partnerId);
    if (!partner) {
      const err = new Error(`PARTNER_NOT_FOUND: ${partnerId}`);
      err.code = 'PARTNER_NOT_FOUND';
      throw err;
    }
    if (!options.allowPaused && Number(partner.is_active) !== 1) {
      const err = new Error(`PARTNER_INACTIVE: ${partnerId}`);
      err.code = 'PARTNER_INACTIVE';
      throw err;
    }
    return partner;
  }

  /**
   * Registers/creates an isolated session line for an authorized partner,
   * enforcing `MAX_LINES_PER_PARTNER` and NTFS path safety.
   * @param {string} partnerId
   * @param {string} [lineId='default']
   * @param {{ allowPaused?: boolean }} [options]
   */
  createOrGetSession(partnerId, lineId = 'default', options = {}) {
    this._authorizePartner(partnerId, options);
    const sessionKey = buildSessionKey(partnerId, lineId);

    if (this._sessions.has(sessionKey)) {
      return this._sessions.get(sessionKey);
    }

    const existingLines = this.listPartnerSessions(partnerId);
    if (existingLines.length >= this.maxLinesPerPartner) {
      const err = new Error(
        `MAX_LINES_EXCEEDED: partner "${partnerId}" reached limit (${this.maxLinesPerPartner})`
      );
      err.code = 'MAX_LINES_EXCEEDED';
      err.max = this.maxLinesPerPartner;
      throw err;
    }

    const { sanitizedKey, sessionDir, authDir } = this.resolveSessionPaths(sessionKey);
    fs.mkdirSync(authDir, { recursive: true });
    try {
      const metaPath = path.join(sessionDir, 'session.json');
      let existingCreatedAt = null;
      if (fs.existsSync(metaPath)) {
        try {
          existingCreatedAt = JSON.parse(fs.readFileSync(metaPath, 'utf8'))?.createdAt || null;
        } catch {
          existingCreatedAt = null;
        }
      }
      fs.writeFileSync(
        metaPath,
        JSON.stringify(
          {
            sessionKey,
            partnerId,
            lineId: String(lineId || 'default'),
            createdAt: existingCreatedAt || Date.now(),
          },
          null,
          2
        )
      );
    } catch {
      // Ignore metadata write failure on read-only paths
    }

    const entry = {
      sessionKey,
      sanitizedKey,
      partnerId,
      lineId: String(lineId || 'default'),
      sessionDir,
      authDir,
    };
    this._sessions.set(sessionKey, entry);
    return entry;
  }

  /**
   * Serializes async operations sharing the same lock key (per partnerId or per sessionKey).
   * @private
   * @template T
   * @param {Map<string, Promise<unknown>>} lockMap
   * @param {string} key
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async _withLock(lockMap, key, fn) {
    const prev = lockMap.get(key) || Promise.resolve();
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const chained = prev.catch(() => {}).then(() => gate);
    lockMap.set(key, chained);

    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (lockMap.get(key) === chained) {
        lockMap.delete(key);
      }
    }
  }

  /**
   * Connects a session via ChannelAdapter after partner authorization,
   * serialized per partner (for MAX_LINES_PER_PARTNER) and per sessionKey.
   * @param {string} partnerId
   * @param {string} [lineId='default']
   * @param {{ allowPaused?: boolean }} [options]
   */
  async connectSession(partnerId, lineId = 'default', options = {}) {
    const sessionKey = buildSessionKey(partnerId, lineId);
    const entry = await this._withLock(this._partnerLocks, String(partnerId), async () =>
      this.createOrGetSession(partnerId, lineId, options)
    );
    await this._withLock(this._sessionLocks, sessionKey, async () => {
      const currentStatus = await this.channelAdapter.getStatus(entry.sessionKey);
      if (currentStatus !== 'CONNECTED') {
        await this.channelAdapter.connect(entry.sessionKey);
      }
    });
    return entry;
  }

  /**
   * Forces a clean pairing reset (wiping credentials and generating a fresh QR)
   * for a partner session line, serialized per sessionKey.
   * @param {string} partnerId
   * @param {string} [lineId='default']
   */
  async forceResetSession(partnerId, lineId = 'default') {
    const sessionKey = buildSessionKey(partnerId, lineId);
    const entry = await this._withLock(this._partnerLocks, String(partnerId), async () =>
      this.createOrGetSession(partnerId, lineId)
    );
    await this._withLock(this._sessionLocks, sessionKey, async () => {
      if (typeof this.channelAdapter.forceResetPairing === 'function') {
        await this.channelAdapter.forceResetPairing(entry.sessionKey);
      } else {
        await this.channelAdapter.disconnect(entry.sessionKey);
        const root = path.resolve(this.sessionsDir);
        const target = path.resolve(entry.authDir);
        if (target.startsWith(root + path.sep)) {
          fs.rmSync(target, { recursive: true, force: true });
          fs.mkdirSync(target, { recursive: true });
        }
        await this.channelAdapter.connect(entry.sessionKey);
      }
    });
    return entry;
  }

  /**
   * Disconnects a session and optionally wipes only its own authDir inside `sessionsDir`,
   * serialized per sessionKey.
   * @param {string} sessionKey
   * @param {{ wipeAuth?: boolean }} [options]
   */
  async disconnectSession(sessionKey, options = {}) {
    const { canonicalKey } = parseSessionKey(sessionKey);
    await this._withLock(this._sessionLocks, canonicalKey, async () => {
      await this.channelAdapter.disconnect(canonicalKey);
      const entry = this._sessions.get(canonicalKey);

      if (options.wipeAuth && entry) {
        const root = path.resolve(this.sessionsDir);
        const target = path.resolve(entry.authDir);
        if (target.startsWith(root + path.sep)) {
          fs.rmSync(target, { recursive: true, force: true });
          fs.mkdirSync(target, { recursive: true });
        }
      }
    });
  }

  /**
   * Returns all currently registered session descriptors.
   */
  listRegisteredSessions() {
    return Array.from(this._sessions.values());
  }

  /**
   * Lists registered sessions for a given partner.
   * @param {string} partnerId
   */
  listPartnerSessions(partnerId) {
    const out = [];
    for (const entry of this._sessions.values()) {
      if (entry.partnerId === partnerId) {
        out.push(entry);
      }
    }
    return out;
  }

  /**
   * Lists all registered sessions with live ChannelAdapter status and connected `phoneNumber`
   * (intentionally keeping raw `jid` out of the public return shape — Doc 02 Section 6).
   */
  async listSessionsWithStatus() {
    const list = [];
    for (const entry of this._sessions.values()) {
      const status = await this.channelAdapter.getStatus(entry.sessionKey);
      let phoneNumber = null;
      if (typeof this.channelAdapter.getSessionDiagnostics === 'function') {
        const diag = await Promise.resolve(
          this.channelAdapter.getSessionDiagnostics(entry.sessionKey)
        );
        phoneNumber = diag?.phoneNumber || null;
      }
      list.push({ ...entry, status, phoneNumber });
    }
    return list;
  }

  /**
   * Returns the connected WhatsApp `phoneNumber` for the first `CONNECTED` session
   * of `partnerId`, or `null` when no line is connected (Doc 02 Section 6).
   * @param {string} partnerId
   * @returns {Promise<string | null>}
   */
  async getConnectedPhoneForPartner(partnerId) {
    if (!partnerId) return null;
    const partnerSessions = this.listPartnerSessions(partnerId);
    for (const entry of partnerSessions) {
      const status = await this.channelAdapter.getStatus(entry.sessionKey);
      if (status !== 'CONNECTED') continue;
      if (typeof this.channelAdapter.getSessionDiagnostics === 'function') {
        const diag = await Promise.resolve(
          this.channelAdapter.getSessionDiagnostics(entry.sessionKey)
        );
        if (diag?.phoneNumber) {
          return diag.phoneNumber;
        }
      }
    }
    return null;
  }

  /**
   * Attaches the inbound message pipeline to `this.channelAdapter.onMessage`.
   */
  bindInboundPipeline() {
    if (this._unsubscribeAdapter) return this._unsubscribeAdapter;
    this._unsubscribeAdapter = this.channelAdapter.onMessage((event) =>
      this.handleIncomingEvent(event)
    );
    return this._unsubscribeAdapter;
  }

  /**
   * Processes one normalized inbound ChannelAdapter event through:
   * 1. Pre-check SQLite `processed_events` idempotency
   * 2. Customer + Conversation persistence
   * 3. Audio STT fallback or Soft-Pause context buffering
   * 4. MessageDebouncer consolidation -> AgentEngine -> atomic post-commit `processed_events` + `outbox_queue`
   * @param {Record<string, any>} event
   */
  async handleIncomingEvent(event) {
    const sessionKey = String(event.sessionKey || '');
    const parsed = sessionKey ? parseSessionKey(sessionKey) : null;
    const partnerId = event.partnerId || parsed?.partnerId;
    const channel = String(event.channel || 'whatsapp');
    const chatId = String(event.chatId || '');
    const rawChatId = event.rawChatId ? String(event.rawChatId) : null;
    const eventKey = String(event.eventKey || `${sessionKey}:${event.msgId || ''}`);

    if (!partnerId || !chatId) {
      throw new Error('Inbound event requires partnerId and chatId');
    }

    if (eventKey && (this._inFlightEventKeys.has(eventKey) || this.queueRepository.isEventProcessed(eventKey))) {
      return { ok: true, duplicate: true };
    }

    if (eventKey) {
      this._inFlightEventKeys.add(eventKey);
    }

    let handedOffToDebouncer = false;
    try {
      let customer = null;
      let conversation = null;

      if (rawChatId && rawChatId !== chatId) {
        const canonicalConv = this.conversationRepository.findByExternalChatId(
          partnerId,
          channel,
          chatId
        );
        const legacyConv = this.conversationRepository.findByExternalChatId(
          partnerId,
          channel,
          rawChatId
        );

        if (
          canonicalConv &&
          legacyConv &&
          Number(legacyConv.is_paused) === 1 &&
          Number(canonicalConv.is_paused) === 0
        ) {
          const pauseText = event.sttFailed
            ? '[áudio não transcrito]'
            : String(event.text || '').trim();
          if (pauseText) {
            this.pauseController.recordPausedMessage({
              partnerId,
              conversationId: legacyConv.id,
              role: 'customer',
              text: pauseText,
            });
            this._emitRealtime('conversation.message_created', partnerId, {
              conversationId: legacyConv.id,
              direction: 'INBOUND',
              paused: true,
            });
          }
          if (eventKey) {
            this.queueRepository.markEventProcessed(eventKey, sessionKey);
          }
          console.log(
            `[SOFT_PAUSE_LEGACY_LID] Suppressed AI reply partner=${partnerId} canonicalConv=${canonicalConv.id} legacyConv=${legacyConv.id}`
          );
          return {
            ok: true,
            paused: true,
            legacyLidPaused: true,
            conversationId: legacyConv.id,
          };
        }

        if (!canonicalConv && legacyConv) {
          conversation = legacyConv;
          customer =
            this.customerRepository.findById(legacyConv.customer_id, { partnerId }) ||
            this.customerRepository.upsert({
              partnerId,
              channel,
              externalId: rawChatId,
              name: event.pushName || null,
            });
        }
      }

      if (!conversation) {
        customer = this.customerRepository.upsert({
          partnerId,
          channel,
          externalId: chatId,
          name: event.pushName || null,
        });

        conversation = this.conversationRepository.upsertConversation({
          partnerId,
          customerId: customer.id,
          channel,
          externalChatId: chatId,
        });
      }

      // Soft-Pause (Global via partners.is_active === 0 OR per-conversation):
      // AI stays silent, WhatsApp socket stays live, messages recorded in SQLite JSON
      const partner = this.partnerRepository.findById(partnerId);
      const isGlobalPartnerPaused = Boolean(partner && Number(partner.is_active) === 0);
      const isConversationPaused = this.pauseController.isPaused({
        partnerId,
        conversationId: conversation.id,
      });

      if (isGlobalPartnerPaused || isConversationPaused) {
        const pauseText = event.sttFailed
          ? '[áudio não transcrito]'
          : String(event.text || '').trim();
        if (pauseText) {
          this.pauseController.recordPausedMessage({
            partnerId,
            conversationId: conversation.id,
            role: 'customer',
            text: pauseText,
          });
          this._emitRealtime('conversation.message_created', partnerId, {
            conversationId: conversation.id,
            direction: 'INBOUND',
            paused: true,
          });
        }
        if (eventKey) {
          this.queueRepository.markEventProcessed(eventKey, sessionKey);
        }
        console.log(
          `[SOFT_PAUSE] Suppressed AI reply partner=${partnerId} conv=${conversation.id} global=${isGlobalPartnerPaused} perConv=${isConversationPaused}`
        );
        return {
          ok: true,
          paused: true,
          globalPaused: isGlobalPartnerPaused,
          conversationId: conversation.id,
        };
      }

      // Audio STT failed: never silent-drop — enqueue polite fallback response immediately
      if (event.sttFailed) {
        const fallbackText =
          event.fallbackMessage || VoiceAdapter.FALLBACK_STT_MESSAGE;
        const enqueued = this.queueRepository.enqueueWithIdempotency({
          eventKey,
          sessionKey,
          channel,
          recipientId: chatId,
          payload: {
            type: 'text',
            text: fallbackText,
            readReceiptKey: event.messageKey || null,
            sttFallback: true,
          },
        });
        return {
          ok: true,
          sttFallback: true,
          enqueued: enqueued.enqueued,
          outbox: enqueued.outbox,
        };
      }

      // Debounce fragmented messages by (partnerId, chatId)
      const batchKey = MessageDebouncer.makeKey(partnerId, chatId);
      handedOffToDebouncer = true;
      return await new Promise((resolve, reject) => {
        let waiters = this._batchWaiters.get(batchKey);
        if (!waiters) {
          waiters = [];
          this._batchWaiters.set(batchKey, waiters);
        }
        waiters.push({ resolve, reject });

        const accepted = this.debouncer.enqueue(
          {
            partnerId,
            chatId,
            text: event.text,
            eventKey,
            sessionKey,
            channel,
            customerId: customer.id,
            customerPhone: customer.phone,
            clientName: customer.name || event.pushName || 'Cliente',
            conversationId: conversation.id,
            messageKey: event.messageKey || null,
          },
          async (batch) => {
            const batchWaiters = this._batchWaiters.get(batchKey) || [];
            this._batchWaiters.delete(batchKey);
            try {
              const result = await this._processConsolidatedBatch(batch);
              for (const w of batchWaiters) w.resolve(result);
            } catch (err) {
              for (const w of batchWaiters) w.reject(err);
            } finally {
              for (const ek of batch.eventKeys || []) {
                this._inFlightEventKeys.delete(ek);
              }
            }
          }
        );

        if (!accepted.accepted) {
          if (eventKey) this._inFlightEventKeys.delete(eventKey);
          this._batchWaiters.delete(batchKey);
          for (const w of waiters) w.resolve({ ok: false, reason: 'DEBOUNCER_CLOSED' });
        }
      });
    } finally {
      if (!handedOffToDebouncer && eventKey) {
        this._inFlightEventKeys.delete(eventKey);
      }
    }
  }

  /**
   * Executes AgentEngine on a consolidated debounced batch and performs
   * atomic post-commit persistence of `processed_events` + `outbox_queue`.
   * Re-checks Soft-Pause right before AgentEngine AND right before enqueuing outbox
   * to close TOCTOU windows when pause is toggled during debounce or LLM execution.
   * If AgentEngine throws, NO eventKeys are recorded in `processed_events`.
   * @private
   */
  async _processConsolidatedBatch(batch) {
    if (!this.agentEngine) {
      throw new Error('SessionManager requires agentEngine to process inbound batches');
    }

    const first = batch.items[0] || {};
    const conversationId = first.conversationId || batch.conversationId || null;
    const sessionKey = first.sessionKey || `pme:${batch.partnerId}`;
    const channel = first.channel || 'whatsapp';
    const uniqueEventKeys = Array.from(new Set((batch.eventKeys || []).filter(Boolean)));

    const checkPausedNow = () => {
      const partner = this.partnerRepository.findById(batch.partnerId);
      const globalPaused = Boolean(partner && Number(partner.is_active) === 0);
      const convPaused = conversationId
        ? this.pauseController.isPaused({
            partnerId: batch.partnerId,
            conversationId,
          })
        : false;
      return { paused: globalPaused || convPaused, globalPaused, convPaused };
    };

    const prePause = checkPausedNow();
    if (prePause.paused) {
      if (conversationId && batch.text) {
        this.pauseController.recordPausedMessage({
          partnerId: batch.partnerId,
          conversationId,
          role: 'customer',
          text: batch.text,
        });
        this._emitRealtime('conversation.message_created', batch.partnerId, {
          conversationId,
          direction: 'INBOUND',
          paused: true,
        });
      }
      for (const ek of uniqueEventKeys) {
        this.queueRepository.markEventProcessed(ek, sessionKey);
      }
      return {
        ok: true,
        paused: true,
        globalPaused: prePause.globalPaused,
        conversationId,
        consolidatedCount: batch.count,
      };
    }

    const pauseFact = this.pauseController.consumePausedContextFact({
      partnerId: batch.partnerId,
      conversationId,
      clear: true,
    });

    const inputText = pauseFact ? `${pauseFact}\n\n${batch.text}` : batch.text;

    const turnResult = await this.agentEngine.processTurn({
      partnerId: batch.partnerId,
      conversationId,
      customerId: first.customerId,
      customerPhone: first.customerPhone,
      clientName: first.clientName,
      message: inputText,
      rawUserMessage: batch.text,
    });

    const replyText = String(turnResult?.text || '').trim();

    // Post-commit atomic SQLite persistence: re-check pause + processed_events + outbox_queue
    const commitRes = this.dbManager.transaction(() => {
      const postPause = checkPausedNow();
      if (postPause.paused) {
        if (conversationId && batch.text) {
          this.pauseController.recordPausedMessage({
            partnerId: batch.partnerId,
            conversationId,
            role: 'customer',
            text: batch.text,
          });
          this._emitRealtime('conversation.message_created', batch.partnerId, {
            conversationId,
            direction: 'INBOUND',
            paused: true,
          });
        }
        for (const ek of uniqueEventKeys) {
          this.queueRepository.markEventProcessed(ek, sessionKey);
        }
        return {
          paused: true,
          globalPaused: postPause.globalPaused,
          outbox: null,
          autoPausedAfterSale: false,
          autoPausedHumanHandoff: false,
          humanHandoffReason: null,
        };
      }

      let newlyMarked = 0;
      for (const ek of uniqueEventKeys) {
        if (this.queueRepository.markEventProcessed(ek, sessionKey)) {
          newlyMarked += 1;
        }
      }
      if (uniqueEventKeys.length > 0 && newlyMarked === 0) {
        return {
          paused: false,
          duplicate: true,
          outbox: null,
          autoPausedAfterSale: false,
          autoPausedHumanHandoff: false,
          humanHandoffReason: null,
        };
      }

      if (!replyText) {
        return {
          paused: false,
          outbox: null,
          autoPausedAfterSale: false,
          autoPausedHumanHandoff: false,
          humanHandoffReason: null,
        };
      }

      const outbox = this.queueRepository.enqueueOutbox({
        sessionKey,
        channel,
        recipientId: batch.chatId,
        payload: {
          type: 'text',
          text: replyText,
          readReceiptKey: first.messageKey || null,
        },
      });

      let pausedNow = false;
      const hasHumanHandoff = Boolean(turnResult?.humanHandoff?.triggered);
      const handoffReason = turnResult?.humanHandoff?.reason || null;
      if (
        outbox &&
        turnResult?.ok === true &&
        !turnResult?.blocked &&
        hasHumanHandoff &&
        this.pauseController &&
        conversationId
      ) {
        const currentPartner = this.partnerRepository?.findById?.(batch.partnerId);
        const softPauseEnabled = currentPartner?.feature_flags?.softPause !== false;
        if (softPauseEnabled) {
          this.pauseController.pause({
            partnerId: batch.partnerId,
            conversationId,
            humanRequested: true,
          });
          pausedNow = true;
          this._emitRealtime('conversation.pause_changed', batch.partnerId, {
            conversationId,
            paused: true,
            humanRequested: true,
            reason: handoffReason,
          });
          const logFn =
            typeof this.logger?.info === 'function'
              ? this.logger.info.bind(this.logger)
              : console.log;
          if (handoffReason === 'ORDER_CONFIRMED') {
            logFn(
              `[AUTO_PAUSE_POST_SALE] partner=${batch.partnerId} conv=${conversationId} order=${turnResult.humanHandoff.orderId || ''}`
            );
          } else {
            logFn(
              `[AUTO_PAUSE_HUMAN_HANDOFF] partner=${batch.partnerId} conv=${conversationId} reason=${handoffReason || 'HUMAN_HANDOFF'}`
            );
          }
        }
      }

      return {
        paused: false,
        outbox,
        autoPausedAfterSale: Boolean(pausedNow && handoffReason === 'ORDER_CONFIRMED'),
        autoPausedHumanHandoff: Boolean(pausedNow),
        humanHandoffReason: pausedNow ? handoffReason : null,
      };
    });

    if (commitRes.paused) {
      return {
        ok: true,
        paused: true,
        globalPaused: commitRes.globalPaused,
        conversationId,
        consolidatedCount: batch.count,
      };
    }

    return {
      ok: true,
      duplicate: Boolean(commitRes.duplicate),
      turnResult,
      outbox: commitRes.outbox,
      autoPausedAfterSale: Boolean(commitRes.autoPausedAfterSale),
      autoPausedHumanHandoff: Boolean(commitRes.autoPausedHumanHandoff),
      humanHandoffReason: commitRes.humanHandoffReason || null,
      consolidatedCount: batch.count,
    };
  }

  /**
   * Handles a genuine manual reply sent by the store team directly from WhatsApp on the phone
   * (`fromMe: true`), auto-pausing the conversation (when `softPause !== false`) and recording
   * the operator interaction in `paused_context_json`.
   * @param {{
   *   sessionKey: string,
   *   partnerId?: string | null,
   *   channel?: string,
   *   chatId: string,
   *   rawChatId?: string | null,
   *   messageId?: string | null,
   *   text?: string,
   *   hasMedia?: boolean,
   *   mediaType?: string,
   *   timestampMs?: number
   * }} evt
   */
  async handleOperatorPhoneReply(evt = {}) {
    const sessionKey = String(evt.sessionKey || '');
    const parsed = sessionKey ? parseSessionKey(sessionKey) : null;
    const partnerId = evt.partnerId || parsed?.partnerId;
    const channel = String(evt.channel || 'whatsapp');
    const chatId = String(evt.chatId || '').trim();
    const rawChatId = evt.rawChatId ? String(evt.rawChatId).trim() : null;

    if (!partnerId || !chatId) {
      return { ok: false, skipped: true, reason: 'MISSING_TARGET' };
    }

    const partner = this.partnerRepository.findById(partnerId);
    if (!partner) {
      return { ok: false, skipped: true, reason: 'PARTNER_NOT_FOUND' };
    }
    if (partner.feature_flags?.softPause === false) {
      return { ok: true, skipped: true, reason: 'SOFT_PAUSE_DISABLED' };
    }

    let conv = this.conversationRepository.findByExternalChatId(
      partnerId,
      channel,
      chatId
    );
    if (!conv && rawChatId && rawChatId !== chatId) {
      conv = this.conversationRepository.findByExternalChatId(
        partnerId,
        channel,
        rawChatId
      );
    }
    if (!conv) {
      const customer = this.customerRepository.upsert({
        partnerId,
        channel,
        externalId: chatId,
      });
      conv = this.conversationRepository.upsertConversation({
        partnerId,
        customerId: customer.id,
        channel,
        externalChatId: chatId,
      });
    }

    const MEDIA_LABELS_PT = {
      image: '[Mídia enviada pela equipe: imagem]',
      audio: '[Mídia enviada pela equipe: áudio]',
      video: '[Mídia enviada pela equipe: vídeo]',
      document: '[Mídia enviada pela equipe: documento]',
      sticker: '[Mídia enviada pela equipe: figurinha]',
    };
    const trimmedText = String(evt.text || '').trim();
    const operatorText =
      trimmedText ||
      MEDIA_LABELS_PT[String(evt.mediaType || '').toLowerCase()] ||
      '[Mídia enviada pela equipe]';

    this.pauseController.recordPausedMessage({
      partnerId,
      conversationId: conv.id,
      role: 'operator',
      text: operatorText,
      ts: Number.isFinite(evt.timestampMs) ? evt.timestampMs : Date.now(),
    });

    if (Number(conv.is_paused) === 0) {
      this.pauseController.pause({
        partnerId,
        conversationId: conv.id,
        humanRequested: true,
      });
      this._emitRealtime('conversation.pause_changed', partnerId, {
        conversationId: conv.id,
        paused: true,
        humanRequested: true,
        reason: 'OPERATOR_PHONE_REPLY',
      });
      const logFn =
        typeof this.logger?.info === 'function'
          ? this.logger.info.bind(this.logger)
          : console.log;
      logFn(
        `[AUTO_PAUSE_PHONE_REPLY] partner=${partnerId} conv=${conv.id} chatId=${chatId}`
      );
      return { ok: true, paused: true, newlyPaused: true, conversationId: conv.id };
    }

    this._emitRealtime('conversation.message_created', partnerId, {
      conversationId: conv.id,
      direction: 'OUTBOUND',
      role: 'operator',
      paused: true,
    });
    return { ok: true, paused: true, newlyPaused: false, conversationId: conv.id };
  }

  /**
   * Restores previously paired sessions (those with a valid `baileys_auth/creds.json`)
   * from `this.sessionsDir` after an app restart, including partners in Soft-Pause Global
   * so their WhatsApp socket stays online while AI remains silent.
   *
   * Deduplicates sessions bound to the exact same WhatsApp phoneNumber/LID so that if a
   * number was re-paired on a newer PME account, ONLY the most recently updated session
   * is restored (preventing duplicate replies and cross-account history leakage).
   * @returns {Promise<string[]>} Restored sessionKeys
   */
  async restorePersistedSessions() {
    if (!fs.existsSync(this.sessionsDir)) return [];
    const candidates = [];
    const entries = fs.readdirSync(this.sessionsDir, { withFileTypes: true });
    for (const dirEntry of entries) {
      if (!dirEntry.isDirectory()) continue;
      const sessionDir = path.join(this.sessionsDir, dirEntry.name);
      const credsPath = path.join(sessionDir, 'baileys_auth', 'creds.json');
      const identity = readCredsIdentity(credsPath);
      if (!identity) continue;

      let meta = null;
      const metaPath = path.join(sessionDir, 'session.json');
      if (fs.existsSync(metaPath)) {
        try {
          meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        } catch {
          meta = null;
        }
      }

      if (!meta?.partnerId && dirEntry.name.startsWith('pme_')) {
        const suffix = dirEntry.name.slice(4);
        const directPartner = this.partnerRepository.findById(suffix);
        if (directPartner) {
          meta = { partnerId: directPartner.id, lineId: 'default' };
        } else {
          const allPartners = this.partnerRepository.list();
          for (const candidate of allPartners) {
            const safePid = sanitizeNtfsName(candidate.id);
            if (suffix === safePid) {
              meta = { partnerId: candidate.id, lineId: 'default' };
              break;
            }
            if (suffix.startsWith(`${safePid}_`)) {
              const inferredLine = suffix.slice(safePid.length + 1) || 'default';
              meta = { partnerId: candidate.id, lineId: inferredLine };
              break;
            }
          }
        }
      }

      if (!meta?.partnerId) continue;

      let dirMtimeMs = identity.mtimeMs;
      let sessionCreatedAtMs = Number(meta.pairedAt || meta.createdAt || 0);
      try {
        if (!sessionCreatedAtMs && fs.existsSync(metaPath)) {
          const metaStat = fs.statSync(metaPath);
          sessionCreatedAtMs = Number(metaStat.birthtimeMs || metaStat.mtimeMs || 0);
        }
        const dirStat = fs.statSync(sessionDir);
        if (dirStat.mtimeMs > dirMtimeMs) dirMtimeMs = dirStat.mtimeMs;
      } catch {
        // Ignore stat error
      }

      const partnerRow = this.partnerRepository.findById(meta.partnerId);
      const partnerCreatedAtMs = partnerRow?.created_at
        ? Date.parse(String(partnerRow.created_at).replace(' ', 'T') + 'Z') || 0
        : 0;

      candidates.push({
        partnerId: meta.partnerId,
        lineId: meta.lineId || 'default',
        sessionKey: buildSessionKey(meta.partnerId, meta.lineId || 'default'),
        phoneNumber: identity.phoneNumber,
        lidNumber: identity.lidNumber,
        mtimeMs: identity.mtimeMs,
        dirMtimeMs,
        sessionCreatedAtMs,
        partnerCreatedAtMs,
      });
    }

    // Sort newest pairing / newest partner first so Baileys key rotations on an older partner
    // never hijack ownership from a more recently paired PME account.
    candidates.sort(
      (a, b) =>
        b.sessionCreatedAtMs - a.sessionCreatedAtMs ||
        b.partnerCreatedAtMs - a.partnerCreatedAtMs ||
        b.mtimeMs - a.mtimeMs ||
        b.dirMtimeMs - a.dirMtimeMs
    );

    const seenPhones = new Set();
    const seenLids = new Set();
    const restored = [];

    for (const item of candidates) {
      if (
        (item.phoneNumber && seenPhones.has(item.phoneNumber)) ||
        (item.lidNumber && seenLids.has(item.lidNumber))
      ) {
        console.warn(
          `[SESSION_MANAGER] Skipping superseded persisted session "${item.sessionKey}" (WhatsApp ${item.phoneNumber || item.lidNumber} already claimed by a newer partner session)`
        );
        continue;
      }

      try {
        const session = await this.connectSession(item.partnerId, item.lineId, {
          allowPaused: true,
        });
        if (item.phoneNumber) seenPhones.add(item.phoneNumber);
        if (item.lidNumber) seenLids.add(item.lidNumber);
        restored.push(session.sessionKey);
      } catch {
        // Ignore missing partners or transient startup errors
      }
    }
    return restored;
  }

  /**
   * Graceful shutdown hook compatible with LifecycleManager:
   * stops debouncer, drains outbox worker, unbinds adapter, and closes sessions.
   */
  async close() {
    if (this._unsubscribeAdapter) {
      this._unsubscribeAdapter();
      this._unsubscribeAdapter = null;
    }
    await this.debouncer.close({ flushPending: false });
    await this.outboxWorker.stop();
    if (typeof this.channelAdapter.close === 'function') {
      await this.channelAdapter.close();
    } else {
      for (const key of Array.from(this._sessions.keys())) {
        await this.channelAdapter.disconnect(key).catch(() => {});
      }
    }
    this._sessions.clear();
    this._batchWaiters.clear();
    this._inFlightEventKeys.clear();
    this._partnerLocks.clear();
    this._sessionLocks.clear();
  }
}

SessionManager.DEFAULT_MAX_LINES_PER_PARTNER = DEFAULT_MAX_LINES_PER_PARTNER;
SessionManager.sanitizeNtfsName = sanitizeNtfsName;
SessionManager.buildSessionKey = buildSessionKey;
SessionManager.parseSessionKey = parseSessionKey;
SessionManager.isValidCredsFile = isValidCredsFile;
SessionManager.readCredsIdentity = readCredsIdentity;

module.exports = {
  SessionManager,
  DEFAULT_MAX_LINES_PER_PARTNER,
  sanitizeNtfsName,
  buildSessionKey,
  parseSessionKey,
  isValidCredsFile,
  readCredsIdentity,
};
