'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseManager } = require('../storage/DatabaseManager');
const { DomainError } = require('../domain/RegionalNormalizer');

const ALLOWED_SUBDIRS = new Set(['products', 'cover', 'logo']);
const MAX_IMAGE_BYTES = 2 * 1024 * 1024; // 2 MiB decoded
const DEFAULT_MAX_PARTNER_BYTES = 50 * 1024 * 1024; // 50 MiB per partner disk quota (Render 2 GB disk safety)
const DEFAULT_MAX_PARTNER_FILES = 200; // Max 200 media files per partner
const DEFAULT_ORPHAN_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours
const DEFAULT_ORPHAN_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
const SAFE_FILENAME_RE = /^[A-Za-z0-9_.-]+\.(webp|jpg|jpeg|png|svg)$/i;
const DATA_URL_RE =
  /^data:image\/(png|jpeg|jpg|webp|svg\+xml)(?:;charset=[^;,]+)?;base64,([A-Za-z0-9+/=\s]+)$/i;
const UNSAFE_SVG_RE =
  /<\s*script\b|<\s*\/\s*script\b|<\s*foreignobject\b|<\s*iframe\b|<\s*object\b|<\s*embed\b|\bon[a-z]+\s*=|(?:xlink:)?href\s*=\s*['"]?\s*(?:javascript:|vbscript:|data:text\/html)/i;

const MIME_BY_EXT = Object.freeze({
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
});

const EXT_TO_CANONICAL_TYPE = Object.freeze({
  jpg: 'jpeg',
  jpeg: 'jpeg',
  png: 'png',
  webp: 'webp',
  svg: 'svg',
});

/**
 * Inspects file magic bytes (or SVG XML header) to verify true content type.
 * @param {Buffer} buffer
 * @param {{ allowSvg?: boolean }} [options]
 * @returns {'jpeg' | 'png' | 'webp' | 'svg' | null}
 */
function detectMagicType(buffer, options = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return null;
  }

  // JPEG: FF D8 FF (minimum 12 bytes)
  if (
    buffer.length >= 12 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    return 'jpeg';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR chunk (minimum 24 bytes)
  if (
    buffer.length >= 24 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a &&
    buffer.subarray(12, 16).toString('ascii') === 'IHDR'
  ) {
    return 'png';
  }

  // WebP: RIFF....WEBP + VP8/VP8L/VP8X (minimum 16 bytes)
  if (
    buffer.length >= 16 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP' &&
    (buffer.subarray(12, 15).toString('ascii') === 'VP8')
  ) {
    return 'webp';
  }

  // SVG (only when explicitly allowed for logo)
  if (options.allowSvg) {
    if (buffer.includes(0)) {
      return null;
    }
    const text = buffer
      .toString('utf8')
      .replace(/^\uFEFF/, '')
      .trim();
    const strippedHeader = text
      .replace(/^(?:<\?xml[\s\S]*?\?>\s*|<!DOCTYPE[\s\S]*?>\s*|<!--[\s\S]*?-->\s*)*/i, '')
      .trim();
    if (/^<svg\b/i.test(strippedHeader) && /(<\/svg>|\/\s*>)/i.test(strippedHeader)) {
      if (UNSAFE_SVG_RE.test(text)) {
        return null;
      }
      return 'svg';
    }
  }

  return null;
}

/**
 * Checks whether a raw path segment attempts path traversal or null-byte injection.
 * @param {string} segment
 * @returns {boolean}
 */
function hasUnsafeSegment(segment) {
  if (typeof segment !== 'string' || segment.length === 0) return true;
  if (segment.includes('\0') || segment.includes('..')) return true;
  if (segment.includes('/') || segment.includes('\\')) return true;
  return false;
}

/**
 * Validates that a catalog/storefront media URL is either null, a valid HTTP(S) URL,
 * or a `/media/<partnerId>/{products,cover,logo}/<file>` owned by `partnerId`.
 * Blocks `javascript:`, `vbscript:`, `data:`, `file:`, CSS-breakout chars, and cross-tenant `/media/<other>/`.
 * @param {unknown} rawUrl
 * @param {string} partnerId
 * @param {{ findById?: (id: string) => unknown } | null} [partnerRepository=null]
 * @returns {string | null}
 */
function validateTenantMediaOrHttpUrl(rawUrl, partnerId, partnerRepository = null) {
  if (rawUrl === undefined || rawUrl === null) return null;
  const trimmed = String(rawUrl).trim();
  if (!trimmed) return null;

  if (/[\x00-\x1F\x7F"'`()<>\\]/.test(trimmed) || trimmed.startsWith('//')) {
    throw new DomainError(
      'VALIDATION_ERROR',
      'URL de mídia contém caracteres ou esquema não permitido.',
      { url: trimmed },
      400
    );
  }

  if (trimmed.startsWith('/media/')) {
    const match = trimmed.match(
      /^\/media\/([^/]+)\/(products|cover|logo)\/([A-Za-z0-9_.-]+\.(?:webp|jpg|jpeg|png|svg))$/i
    );
    if (!match || hasUnsafeSegment(match[1]) || hasUnsafeSegment(match[3])) {
      throw new DomainError(
        'VALIDATION_ERROR',
        'Caminho /media/ inválido.',
        { url: trimmed },
        400
      );
    }
    const urlPartnerSeg = DatabaseManager.sanitizeKey(match[1]);
    const expectedSeg = DatabaseManager.sanitizeKey(partnerId);
    if (urlPartnerSeg !== expectedSeg) {
      const isSyntheticDemo =
        urlPartnerSeg === 'demo' &&
        (!partnerRepository || typeof partnerRepository.findById !== 'function' || !partnerRepository.findById('demo'));
      if (!isSyntheticDemo) {
        throw new DomainError(
          'FORBIDDEN',
          'Acesso negado: URL de mídia pertence a outro parceiro.',
          { url: trimmed },
          403
        );
      }
    }
    return trimmed;
  }

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.toString();
      }
    } catch {
      // Fall through to validation error
    }
  }

  throw new DomainError(
    'VALIDATION_ERROR',
    'URL de mídia inválida. Permitido apenas /media/... ou HTTP(S).',
    { url: trimmed },
    400
  );
}

/**
 * Multi-tenant isolated media storage service (`<MEDIA_DIR>/<sanitizedPartnerId>/{products,cover,logo}`).
 * Enforces magic-bytes validation, 2 MiB decoded cap, fs.createReadStream streaming,
 * anti-path-traversal (`403`), SVG CSP sandbox headers, post-commit cleanup, and orphan collection.
 */
class MediaStorageService {
  /**
   * @param {{
   *   mediaDir?: string,
   *   maxImageBytes?: number,
   *   orphanMaxAgeMs?: number,
   *   orphanSweepIntervalMs?: number,
   *   storefrontRepository?: import('../storage/repositories/StorefrontRepository').StorefrontRepository | null,
   *   partnerRepository?: import('../storage/repositories/PartnerRepository').PartnerRepository | null,
   *   referencedUrlsProvider?: (() => Set<string>) | null
   * }} [options]
   */
  constructor(options = {}) {
    this.mediaDir = path.resolve(
      options.mediaDir ||
        process.env.MEDIA_DIR ||
        path.resolve(process.cwd(), 'workspace', 'media')
    );
    this.maxImageBytes =
      Number.isInteger(options.maxImageBytes) && options.maxImageBytes > 0
        ? options.maxImageBytes
        : MAX_IMAGE_BYTES;
    this.maxPartnerBytes =
      Number.isInteger(options.maxPartnerBytes) && options.maxPartnerBytes > 0
        ? options.maxPartnerBytes
        : DEFAULT_MAX_PARTNER_BYTES;
    this.maxPartnerFiles =
      Number.isInteger(options.maxPartnerFiles) && options.maxPartnerFiles > 0
        ? options.maxPartnerFiles
        : DEFAULT_MAX_PARTNER_FILES;
    this.orphanMaxAgeMs =
      Number.isFinite(options.orphanMaxAgeMs) && options.orphanMaxAgeMs > 0
        ? Number(options.orphanMaxAgeMs)
        : DEFAULT_ORPHAN_MAX_AGE_MS;
    this.orphanSweepIntervalMs =
      Number.isFinite(options.orphanSweepIntervalMs) && options.orphanSweepIntervalMs > 0
        ? Number(options.orphanSweepIntervalMs)
        : DEFAULT_ORPHAN_SWEEP_INTERVAL_MS;
    this.storefrontRepository = options.storefrontRepository || null;
    this.partnerRepository = options.partnerRepository || null;
    this.referencedUrlsProvider =
      typeof options.referencedUrlsProvider === 'function'
        ? options.referencedUrlsProvider
        : null;

    this._lastTimestamp = 0;
    /** @type {NodeJS.Timeout | null} */
    this._cleanupTimer = null;
  }

  /**
   * Generates a strictly monotonic timestamp so sub-ms uploads produce distinct filenames.
   * @returns {number}
   * @private
   */
  _nextTimestamp() {
    const now = Date.now();
    this._lastTimestamp = now > this._lastTimestamp ? now : this._lastTimestamp + 1;
    return this._lastTimestamp;
  }

  /**
   * Computes current disk usage (file count and bytes) inside `<MEDIA_DIR>/<sanitizedPartnerId>`.
   * @param {string} partnerDir
   * @returns {{ fileCount: number, totalBytes: number }}
   */
  _getPartnerDiskUsage(partnerDir) {
    if (!fs.existsSync(partnerDir)) return { fileCount: 0, totalBytes: 0 };
    let fileCount = 0;
    let totalBytes = 0;
    for (const sub of ALLOWED_SUBDIRS) {
      const subDir = path.join(partnerDir, sub);
      if (!fs.existsSync(subDir)) continue;
      for (const entry of fs.readdirSync(subDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        try {
          const stat = fs.statSync(path.join(subDir, entry.name));
          fileCount += 1;
          totalBytes += stat.size;
        } catch {
          // Ignore concurrent unlink
        }
      }
    }
    return { fileCount, totalBytes };
  }

  /**
   * Validates, decodes, checks magic bytes, enforces per-partner disk quota,
   * and writes a base64 data URL image into `<MEDIA_DIR>/<sanitizedPartnerId>/<subdir>/<filename>`.
   * @param {string} partnerId
   * @param {'products' | 'cover' | 'logo'} subdir
   * @param {string} dataUrl
   * @returns {{ url: string, filePath: string, mimeType: string, bytes: number, ext: string, partnerId: string, subdir: string, fileName: string }}
   */
  saveDataUrlImage(partnerId, subdir, dataUrl) {
    if (!partnerId || typeof partnerId !== 'string') {
      throw new DomainError('VALIDATION_ERROR', 'partnerId é obrigatório para upload de mídia.', {}, 400);
    }
    const cleanSubdir = String(subdir || '').trim().toLowerCase();
    if (!ALLOWED_SUBDIRS.has(cleanSubdir)) {
      throw new DomainError(
        'VALIDATION_ERROR',
        `Subdiretório de mídia inválido: "${subdir}". Esperado products, cover ou logo.`,
        { subdir },
        400
      );
    }
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
      throw new DomainError('INVALID_MEDIA_FORMAT', 'Data URL de imagem inválida.', {}, 400);
    }

    const match = DATA_URL_RE.exec(dataUrl.trim());
    if (!match) {
      throw new DomainError(
        'INVALID_MEDIA_TYPE',
        'Formato não suportado. Envie WebP, PNG ou JPEG' +
          (cleanSubdir === 'logo' ? ' (ou SVG para logo).' : '.'),
        { subdir: cleanSubdir },
        400
      );
    }

    const rawMimeType = match[1].toLowerCase();
    const allowSvg = cleanSubdir === 'logo';
    if (rawMimeType === 'svg+xml' && !allowSvg) {
      throw new DomainError(
        'INVALID_MEDIA_TYPE',
        'SVG é permitido apenas para upload de logo.',
        { subdir: cleanSubdir },
        400
      );
    }

    const b64Clean = match[2].replace(/\s+/g, '');
    if (!b64Clean) {
      throw new DomainError('INVALID_MEDIA_FORMAT', 'Conteúdo base64 vazio.', {}, 400);
    }

    const buffer = Buffer.from(b64Clean, 'base64');
    if (!buffer.length) {
      throw new DomainError('INVALID_MEDIA_FORMAT', 'Imagem vazia ou inválida.', {}, 400);
    }
    if (buffer.length > this.maxImageBytes) {
      throw new DomainError(
        'PAYLOAD_TOO_LARGE',
        `A imagem excede o limite de ${Math.round(this.maxImageBytes / (1024 * 1024))} MiB decodificado.`,
        { maxBytes: this.maxImageBytes, actualBytes: buffer.length },
        413
      );
    }

    const ext =
      rawMimeType === 'jpeg' ? 'jpg' : rawMimeType === 'svg+xml' ? 'svg' : rawMimeType;
    const expectedMagic = EXT_TO_CANONICAL_TYPE[ext];
    const detectedMagic = detectMagicType(buffer, { allowSvg });

    if (!detectedMagic || detectedMagic !== expectedMagic) {
      throw new DomainError(
        'INVALID_MEDIA_MAGIC_BYTES',
        'Assinatura de arquivo (magic bytes) inválida ou incompatível com o tipo de imagem declarado.',
        { declaredType: expectedMagic, detectedType: detectedMagic },
        400
      );
    }

    const sanitizedPartnerId = DatabaseManager.sanitizeKey(partnerId);
    if (!sanitizedPartnerId) {
      throw new DomainError('VALIDATION_ERROR', 'partnerId inválido para armazenamento.', {}, 400);
    }

    const partnerDir = path.resolve(this.mediaDir, sanitizedPartnerId);
    const targetDir = path.resolve(partnerDir, cleanSubdir);
    const safeRoot = this.mediaDir + path.sep;
    if (!targetDir.startsWith(safeRoot)) {
      throw new DomainError('FORBIDDEN', 'Caminho de destino inválido.', {}, 403);
    }

    const usage = this._getPartnerDiskUsage(partnerDir);
    if (
      usage.fileCount >= this.maxPartnerFiles ||
      usage.totalBytes + buffer.length > this.maxPartnerBytes
    ) {
      throw new DomainError(
        'MEDIA_QUOTA_EXCEEDED',
        'Cota de armazenamento de mídia do parceiro excedida. Remova itens ou mídias antigas antes de enviar novas imagens.',
        {
          fileCount: usage.fileCount,
          maxPartnerFiles: this.maxPartnerFiles,
          totalBytes: usage.totalBytes,
          maxPartnerBytes: this.maxPartnerBytes,
        },
        413
      );
    }

    fs.mkdirSync(targetDir, { recursive: true });

    const ts = this._nextTimestamp();
    let fileName;
    if (cleanSubdir === 'cover') {
      fileName = `current-${ts}.${ext}`;
    } else if (cleanSubdir === 'logo') {
      fileName = `brand-${ts}.${ext}`;
    } else {
      fileName = `${ts}-${crypto.randomBytes(6).toString('hex')}.${ext}`;
    }

    const fullPath = path.resolve(targetDir, fileName);
    if (!fullPath.startsWith(targetDir + path.sep)) {
      throw new DomainError('FORBIDDEN', 'Caminho de arquivo inválido.', {}, 403);
    }

    fs.writeFileSync(fullPath, buffer);

    return {
      url: `/media/${sanitizedPartnerId}/${cleanSubdir}/${fileName}`,
      filePath: fullPath,
      mimeType: MIME_BY_EXT[`.${ext}`] || 'application/octet-stream',
      bytes: buffer.length,
      ext,
      partnerId: sanitizedPartnerId,
      subdir: cleanSubdir,
      fileName,
    };
  }

  /**
   * Resolves a media request path safely with anti-path-traversal enforcement (`403`).
   * @param {string} rawPartnerId
   * @param {string} rawSubdir
   * @param {string} rawFilename
   */
  resolveMediaFilePath(rawPartnerId, rawSubdir, rawFilename) {
    const rawInputs = [rawPartnerId, rawSubdir, rawFilename].map((v) => String(v || ''));
    if (rawInputs.some((v) => /%25(?:2e|2f|5c)|%2e|%2f|%5c/i.test(v))) {
      return {
        ok: false,
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Acesso negado.',
      };
    }

    let partnerId;
    let subdir;
    let filename;
    try {
      partnerId = decodeURIComponent(String(rawPartnerId || ''));
      subdir = decodeURIComponent(String(rawSubdir || ''));
      filename = decodeURIComponent(String(rawFilename || ''));
    } catch {
      return {
        ok: false,
        statusCode: 400,
        code: 'BAD_REQUEST',
        message: 'URL de mídia inválida.',
      };
    }

    if (
      hasUnsafeSegment(partnerId) ||
      hasUnsafeSegment(subdir) ||
      hasUnsafeSegment(filename)
    ) {
      return {
        ok: false,
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Acesso negado.',
      };
    }

    const sanitizedPartnerId = DatabaseManager.sanitizeKey(partnerId);
    if (!sanitizedPartnerId || sanitizedPartnerId !== partnerId) {
      // Allow sanitized key equivalence only if partnerId itself has no traversal chars;
      // still map strictly inside sanitized folder.
    }

    if (!ALLOWED_SUBDIRS.has(subdir) || !SAFE_FILENAME_RE.test(filename)) {
      return {
        ok: false,
        statusCode: 404,
        code: 'MEDIA_NOT_FOUND',
        message: 'Mídia não encontrada.',
      };
    }

    const safeRoot = this.mediaDir + path.sep;
    const partnerRoot = path.resolve(this.mediaDir, sanitizedPartnerId) + path.sep;
    const target = path.resolve(this.mediaDir, sanitizedPartnerId, subdir, filename);

    if (!target.startsWith(safeRoot) || !target.startsWith(partnerRoot)) {
      return {
        ok: false,
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Acesso negado.',
      };
    }

    if (!fs.existsSync(target)) {
      return {
        ok: false,
        statusCode: 404,
        code: 'MEDIA_NOT_FOUND',
        message: 'Mídia não encontrada.',
      };
    }

    const stat = fs.statSync(target);
    if (!stat.isFile()) {
      return {
        ok: false,
        statusCode: 404,
        code: 'MEDIA_NOT_FOUND',
        message: 'Mídia não encontrada.',
      };
    }

    const realPartnerRoot = fs.realpathSync(path.resolve(this.mediaDir, sanitizedPartnerId)) + path.sep;
    const realTarget = fs.realpathSync(target);
    if (!realTarget.startsWith(realPartnerRoot)) {
      return {
        ok: false,
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Acesso negado.',
      };
    }

    const ext = path.extname(filename).toLowerCase();
    return {
      ok: true,
      target,
      ext,
      size: stat.size,
      contentType: MIME_BY_EXT[ext] || 'application/octet-stream',
      isSvg: ext === '.svg',
    };
  }

  /**
   * Streams a validated media file directly via `fs.createReadStream` with immutable caching
   * and sandboxed CSP headers for SVG logos.
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {{ partnerId: string, subdir: string, filename: string }} params
   */
  streamMedia(req, res, params) {
    const resolved = this.resolveMediaFilePath(
      params?.partnerId,
      params?.subdir,
      params?.filename
    );

    if (!resolved.ok) {
      if (!res.writableEnded) {
        res.writeHead(resolved.statusCode, {
          'Content-Type': 'application/json; charset=utf-8',
        });
        res.end(
          JSON.stringify({
            ok: false,
            error: { code: resolved.code, message: resolved.message },
          })
        );
      }
      return false;
    }

    const headers = {
      'Content-Type': resolved.contentType,
      'Content-Length': resolved.size,
      'Cache-Control': 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
    };

    if (resolved.isSvg) {
      headers['Content-Security-Policy'] =
        "sandbox; default-src 'none'; style-src 'unsafe-inline'";
    }

    res.writeHead(200, headers);
    if (req.method === 'HEAD') {
      res.end();
      return true;
    }

    const stream = fs.createReadStream(resolved.target);
    stream.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            ok: false,
            error: { code: 'MEDIA_STREAM_ERROR', message: 'Falha ao ler mídia.' },
          })
        );
      } else if (!res.writableEnded) {
        res.end();
      }
    });
    stream.pipe(res);
    return true;
  }

  /**
   * Safely deletes an old media file by its `/media/<partnerId>/<subdir>/<filename>` URL.
   * When `expectedPartnerId` is given, enforces strict tenant ownership.
   * @param {string | null | undefined} mediaUrl
   * @param {string | null} [expectedPartnerId=null]
   * @returns {boolean}
   */
  deleteByUrl(mediaUrl, expectedPartnerId = null) {
    if (!mediaUrl || typeof mediaUrl !== 'string') return false;
    const cleanUrl = mediaUrl.split('?')[0].trim();
    const match = cleanUrl.match(
      /^\/media\/([^/]+)\/(products|cover|logo)\/([A-Za-z0-9_.-]+\.(?:webp|jpg|jpeg|png|svg))$/i
    );
    if (!match) return false;

    const [, urlPartnerId, subdir, filename] = match;
    if (
      hasUnsafeSegment(urlPartnerId) ||
      hasUnsafeSegment(subdir) ||
      hasUnsafeSegment(filename)
    ) {
      return false;
    }

    const sanitizedUrlPartner = DatabaseManager.sanitizeKey(urlPartnerId);
    if (expectedPartnerId) {
      const sanitizedExpected = DatabaseManager.sanitizeKey(expectedPartnerId);
      if (sanitizedUrlPartner !== sanitizedExpected) {
        return false;
      }
    }

    const safeRoot = this.mediaDir + path.sep;
    const partnerRoot = path.resolve(this.mediaDir, sanitizedUrlPartner) + path.sep;
    const target = path.resolve(this.mediaDir, sanitizedUrlPartner, subdir, filename);

    if (!target.startsWith(safeRoot) || !target.startsWith(partnerRoot)) {
      return false;
    }

    if (fs.existsSync(target)) {
      try {
        fs.unlinkSync(target);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  /**
   * Collects all referenced media URLs across partners (stripped of query strings).
   * @returns {Set<string> | null}
   * @private
   */
  _gatherReferencedUrls() {
    const normalizeUrl = (u) => String(u || '').split('?')[0].trim();

    if (this.referencedUrlsProvider) {
      const raw = this.referencedUrlsProvider();
      const set = new Set();
      if (raw) {
        for (const u of raw) {
          const norm = normalizeUrl(u);
          if (norm) set.add(norm);
        }
      }
      return set;
    }

    if (this.storefrontRepository && this.partnerRepository) {
      const set = new Set();
      const partners = this.partnerRepository.list();
      for (const partner of partners) {
        const refs = this.storefrontRepository.listReferencedMediaUrls(partner.id);
        for (const u of refs) {
          const norm = normalizeUrl(u);
          if (norm) set.add(norm);
        }
      }
      return set;
    }

    return null;
  }

  /**
   * Scans `<MEDIA_DIR>` and deletes unreferenced files older than `maxAgeMs` (default 24h).
   * @param {{ maxAgeMs?: number, nowMs?: number }} [options]
   * @returns {{ scanned: number, deleted: number, skipped: boolean }}
   */
  collectOrphans(options = {}) {
    const referenced = this._gatherReferencedUrls();
    if (!referenced || !fs.existsSync(this.mediaDir)) {
      return { scanned: 0, deleted: 0, skipped: !referenced };
    }

    const maxAgeMs =
      Number.isFinite(options.maxAgeMs) && options.maxAgeMs >= 0
        ? Number(options.maxAgeMs)
        : this.orphanMaxAgeMs;
    const nowMs =
      Number.isFinite(options.nowMs) ? Number(options.nowMs) : Date.now();

    let scanned = 0;
    let deleted = 0;

    for (const partnerEntry of fs.readdirSync(this.mediaDir, { withFileTypes: true })) {
      if (!partnerEntry.isDirectory()) continue;
      const partnerSlug = partnerEntry.name;
      const partnerDir = path.join(this.mediaDir, partnerSlug);

      for (const subEntry of fs.readdirSync(partnerDir, { withFileTypes: true })) {
        if (!subEntry.isDirectory() || !ALLOWED_SUBDIRS.has(subEntry.name)) continue;
        const subDirPath = path.join(partnerDir, subEntry.name);

        for (const fileEntry of fs.readdirSync(subDirPath, { withFileTypes: true })) {
          if (!fileEntry.isFile()) continue;
          scanned += 1;
          const fileUrl = `/media/${partnerSlug}/${subEntry.name}/${fileEntry.name}`;
          if (referenced.has(fileUrl)) continue;

          const filePath = path.join(subDirPath, fileEntry.name);
          try {
            const stat = fs.statSync(filePath);
            if (nowMs - stat.mtimeMs > maxAgeMs) {
              fs.unlinkSync(filePath);
              deleted += 1;
            }
          } catch {
            // Ignore race on concurrent unlink
          }
        }
      }
    }

    return { scanned, deleted, skipped: false };
  }

  /**
   * Starts periodic orphan media cleanup with `.unref()` timer so it never blocks shutdown.
   * @returns {boolean}
   */
  startOrphanCleanupTimer() {
    if (this._cleanupTimer) return false;
    this._cleanupTimer = setInterval(() => {
      try {
        this.collectOrphans();
      } catch {
        // Non-fatal background sweep
      }
    }, this.orphanSweepIntervalMs);
    if (typeof this._cleanupTimer.unref === 'function') {
      this._cleanupTimer.unref();
    }
    return true;
  }

  /**
   * Stops the orphan cleanup timer cleanly.
   */
  stop() {
    if (this._cleanupTimer) {
      clearInterval(this._cleanupTimer);
      this._cleanupTimer = null;
    }
  }

  close() {
    this.stop();
  }
}

MediaStorageService.ALLOWED_SUBDIRS = ALLOWED_SUBDIRS;
MediaStorageService.MAX_IMAGE_BYTES = MAX_IMAGE_BYTES;
MediaStorageService.DEFAULT_ORPHAN_MAX_AGE_MS = DEFAULT_ORPHAN_MAX_AGE_MS;
MediaStorageService.MIME_BY_EXT = MIME_BY_EXT;
MediaStorageService.detectMagicType = detectMagicType;

module.exports = {
  MediaStorageService,
  ALLOWED_SUBDIRS,
  MAX_IMAGE_BYTES,
  DEFAULT_ORPHAN_MAX_AGE_MS,
  MIME_BY_EXT,
  detectMagicType,
  validateTenantMediaOrHttpUrl,
};
