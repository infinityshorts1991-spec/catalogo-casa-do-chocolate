'use strict';

const fs = require('node:fs');
const path = require('node:path');

const STATIC_ASSET_MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
});

/**
 * Escapes HTML special characters to neutralize XSS inside title/meta tags.
 * @param {unknown} raw
 * @returns {string}
 */
function escapeHtml(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/\u2028/g, '&#8232;')
    .replace(/\u2029/g, '&#8233;');
}

/**
 * Serializes JSON safely for inline `<script>` embedding (escapes `<`, `>`, `&`, U+2028, U+2029).
 * @param {unknown} data
 * @returns {string}
 */
function safeJsonForScript(data) {
  return JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Checks whether an HTTP `If-None-Match` header matches the target ETag.
 * @param {string | string[] | undefined} headerValue
 * @param {string} targetEtag
 * @returns {boolean}
 */
function etagMatches(headerValue, targetEtag) {
  if (!headerValue || !targetEtag) return false;
  const raw = Array.isArray(headerValue) ? headerValue.join(',') : String(headerValue);
  const normalize = (tag) => tag.trim().replace(/^W\//i, '');
  const cleanTarget = normalize(targetEtag);
  return raw.split(',').some((candidate) => {
    const clean = normalize(candidate);
    return clean === '*' || clean === cleanTarget;
  });
}

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const SAFE_HOST_RE = /^(?:[a-zA-Z0-9.-]+|\[[0-9a-fA-F:]+\])(?::\d{1,5})?$/;

/**
 * Sanitizes an incoming Host / Proto header pair to prevent Host/Proto injection in OG tags.
 * @param {string | string[] | undefined} protoHeader
 * @param {string | string[] | undefined} hostHeader
 * @returns {string}
 */
function sanitizeRequestOrigin(protoHeader, hostHeader) {
  const rawProto = String(Array.isArray(protoHeader) ? protoHeader[0] : protoHeader || 'http')
    .split(',')[0]
    .trim()
    .toLowerCase();
  const proto = rawProto === 'https' ? 'https' : 'http';

  const rawHost = String(Array.isArray(hostHeader) ? hostHeader[0] : hostHeader || 'localhost')
    .split(',')[0]
    .trim();
  const safeHost = SAFE_HOST_RE.test(rawHost) ? rawHost : 'localhost';
  return `${proto}://${safeHost}`;
}

/**
 * Checks whether a URL is safe for HTML `og:image` / `og:url` attributes (http/https or safe relative path).
 * Blocks `javascript:`, `vbscript:`, `data:`, `file:`, protocol-relative `//`, quotes, parens, and control chars.
 * @param {unknown} raw
 * @returns {string | null}
 */
function sanitizePublicUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\x00-\x1F\x7F"'`()<>\\]/.test(trimmed)) return null;
  if (trimmed.startsWith('//')) return null;
  if (/^\/(?:media|storefront|assets|loja)\/[A-Za-z0-9_./-]+$/i.test(trimmed)) {
    if (trimmed.includes('..')) return null;
    return trimmed;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.toString();
      }
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Resolves an absolute URL for Open Graph `og:image` / `og:url`.
 * @param {string | null | undefined} maybeRelative
 * @param {string} baseUrl
 * @returns {string | null}
 */
function resolveAbsoluteUrl(maybeRelative, baseUrl) {
  const safe = sanitizePublicUrl(maybeRelative);
  if (!safe) return null;
  if (/^https?:\/\//i.test(safe)) return safe;
  const cleanBase = String(baseUrl || '').replace(/\/+$/, '');
  if (!cleanBase) return safe;
  return safe.startsWith('/') ? `${cleanBase}${safe}` : `${cleanBase}/${safe}`;
}

/**
 * Builds the Open Graph `<meta>` block + `window.__STOREFRONT_BOOT__` inline script.
 * @param {Record<string, any>} publicConfig
 * @param {string} requestOriginBase
 * @returns {{ titleTag: string, headInject: string }}
 */
function buildHeadInjection(publicConfig, requestOriginBase) {
  const title = publicConfig.title || 'Vitrine Digital';
  const rawDesc =
    publicConfig.subtitle ||
    publicConfig.heroText ||
    'Confira nosso catálogo digital e peça direto pelo WhatsApp.';
  const description = String(rawDesc).trim().slice(0, 220);
  const ogUrl =
    sanitizePublicUrl(publicConfig.publicUrl) ||
    `${requestOriginBase}/loja/${encodeURIComponent(String(publicConfig.slug || ''))}`;
  const ogImage = resolveAbsoluteUrl(
    publicConfig.coverUrl || publicConfig.logoUrl || null,
    requestOriginBase
  );
  const themeColor = HEX_COLOR_RE.test(String(publicConfig.colorPrimary || '').trim())
    ? String(publicConfig.colorPrimary).trim()
    : '#4a2511';

  const metaLines = [
    `<meta property="og:type" content="website">`,
    `<meta property="og:title" content="${escapeHtml(title)}">`,
    `<meta property="og:description" content="${escapeHtml(description)}">`,
    `<meta property="og:url" content="${escapeHtml(ogUrl)}">`,
  ];
  if (ogImage) {
    metaLines.push(`<meta property="og:image" content="${escapeHtml(ogImage)}">`);
  }
  metaLines.push(
    `<meta name="theme-color" content="${escapeHtml(themeColor)}">`
  );
  metaLines.push(
    `<script>window.__STOREFRONT_BOOT__ = ${safeJsonForScript(publicConfig)};</script>`
  );

  return {
    titleTag: `<title>${escapeHtml(title)} — Catálogo Digital</title>`,
    headInject: metaLines.join('\n  '),
  };
}

/**
 * Renders the storefront HTML page from `storefront-web/index.html` (or minimal shell fallback
 * before Onda 4 creates `storefront-web/`), injecting escaped Open Graph metadata and boot JSON.
 * Uses callback replacers so `$` sequences in store metadata never corrupt HTML/script tags.
 * @param {string} storefrontWebDir
 * @param {Record<string, any>} publicConfig
 * @param {string} requestOriginBase
 * @returns {string}
 */
function renderStorefrontHtml(storefrontWebDir, publicConfig, requestOriginBase) {
  const { titleTag, headInject } = buildHeadInjection(publicConfig, requestOriginBase);
  const indexHtmlPath = path.join(storefrontWebDir, 'index.html');

  if (fs.existsSync(indexHtmlPath) && fs.statSync(indexHtmlPath).isFile()) {
    let html = fs.readFileSync(indexHtmlPath, 'utf8');
    if (/<title>[\s\S]*?<\/title>/i.test(html)) {
      html = html.replace(/<title>[\s\S]*?<\/title>/i, () => titleTag);
    } else {
      html = html.replace(/<\/head>/i, () => `  ${titleTag}\n</head>`);
    }

    if (html.includes('<!-- STOREFRONT_HEAD_INJECT -->')) {
      html = html.replace('<!-- STOREFRONT_HEAD_INJECT -->', () => headInject);
    } else if (/<\/head>/i.test(html)) {
      html = html.replace(/<\/head>/i, () => `  ${headInject}\n</head>`);
    } else {
      html = `${headInject}\n${html}`;
    }
    return html;
  }

  return `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  ${titleTag}
  ${headInject}
  <link rel="stylesheet" href="/storefront/css/store.css">
</head>
<body>
  <div id="storeHero"></div>
  <main id="catalogo"></main>
  <script src="/storefront/js/store.js"></script>
</body>
</html>`;
}

/**
 * Duplicates each `GET` route definition to also handle `HEAD` identically (zero body).
 * @param {Array<Record<string, any>>} routes
 */
function withGetAndHead(routes) {
  const expanded = [];
  for (const r of routes) {
    expanded.push(r);
    if (r.method === 'GET') {
      expanded.push({ ...r, method: 'HEAD' });
    }
  }
  return expanded;
}

/**
 * Registers Public Storefront & Isolated Media routes (all `exempt: true`, `GET`/`HEAD` only,
 * protected by `PublicRateLimiter`):
 * - `GET /loja/:slug`
 * - `GET /storefront/:assetPath*`
 * - `GET /api/v1/public/store/:slug/config`
 * - `GET /api/v1/public/store/:slug/catalog`
 * - `GET /media/:partnerId/:subdir/:filename`
 *
 * @param {{
 *   storefrontService: import('../../domain/StorefrontService').StorefrontService,
 *   mediaStorageService: import('../MediaStorageService').MediaStorageService,
 *   publicRateLimiter?: import('../middlewares/PublicRateLimiter').PublicRateLimiter | null,
 *   storefrontWebDir?: string
 * }} deps
 */
function createPublicStorefrontRoutes(deps) {
  const { storefrontService, mediaStorageService, publicRateLimiter } = deps;
  const storefrontWebDir = path.resolve(
    deps.storefrontWebDir || path.resolve(__dirname, '../../../storefront-web')
  );

  const checkRateLimit = (req, res, bucket) => {
    if (!publicRateLimiter) return true;
    return publicRateLimiter.enforce(req, res, bucket);
  };

  const baseRoutes = [
    {
      method: 'GET',
      path: '/loja/:slug',
      exempt: true,
      handler: async ({ req, res, params, sendError }) => {
        if (!checkRateLimit(req, res, 'storefront')) return;

        let slug;
        try {
          slug = decodeURIComponent(String(params.slug || '')).trim().toLowerCase();
        } catch {
          return sendError(400, 'BAD_REQUEST', 'Slug inválido.');
        }

        const publicConfig = await storefrontService.getPublicConfigBySlug(slug);
        if (!publicConfig) {
          return sendError(
            404,
            'STOREFRONT_NOT_FOUND',
            'Vitrine não encontrada ou não publicada.'
          );
        }

        const requestOriginBase = sanitizeRequestOrigin(
          req.headers['x-forwarded-proto'],
          req.headers['x-forwarded-host'] || req.headers.host
        );

        const html = renderStorefrontHtml(storefrontWebDir, publicConfig, requestOriginBase);
        const bodyBuf = Buffer.from(html, 'utf8');

        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': bodyBuf.length,
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'SAMEORIGIN',
          'Referrer-Policy': 'strict-origin-when-cross-origin',
        });
        if (req.method === 'HEAD') {
          res.end();
        } else {
          res.end(bodyBuf);
        }
      },
    },
    {
      method: 'GET',
      path: '/storefront/:assetPath*',
      exempt: true,
      handler: async ({ req, res, params, sendError }) => {
        if (!checkRateLimit(req, res, 'storefront')) return;

        const rawParam = String(params.assetPath || '');
        if (/%25(?:2e|2f|5c)|%2e|%2f|%5c/i.test(rawParam)) {
          return sendError(403, 'FORBIDDEN', 'Acesso negado.');
        }

        let decoded;
        try {
          decoded = decodeURIComponent(rawParam);
        } catch {
          return sendError(400, 'BAD_REQUEST', 'Caminho de asset inválido.');
        }

        if (
          !decoded ||
          decoded.includes('\0') ||
          decoded.includes('..') ||
          decoded.includes('\\')
        ) {
          return sendError(403, 'FORBIDDEN', 'Acesso negado.');
        }

        if (!fs.existsSync(storefrontWebDir)) {
          return sendError(404, 'ASSET_NOT_FOUND', 'Asset da vitrine não encontrado.');
        }

        const cleanRel = decoded.replace(/^\/+/, '');
        const candidate = path.resolve(storefrontWebDir, cleanRel);
        if (!candidate.startsWith(storefrontWebDir + path.sep)) {
          return sendError(403, 'FORBIDDEN', 'Acesso negado.');
        }

        if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
          return sendError(404, 'ASSET_NOT_FOUND', 'Asset da vitrine não encontrado.');
        }

        const realRoot = fs.realpathSync(storefrontWebDir) + path.sep;
        const realCandidate = fs.realpathSync(candidate);
        if (!realCandidate.startsWith(realRoot)) {
          return sendError(403, 'FORBIDDEN', 'Acesso negado.');
        }

        const ext = path.extname(candidate).toLowerCase();
        const contentType = STATIC_ASSET_MIME_TYPES[ext] || 'application/octet-stream';
        const stat = fs.statSync(candidate);

        const headers = {
          'Content-Type': contentType,
          'Content-Length': stat.size,
          'Cache-Control': 'public, max-age=300',
          'X-Content-Type-Options': 'nosniff',
        };
        if (ext === '.svg') {
          headers['Content-Security-Policy'] =
            "sandbox; default-src 'none'; style-src 'unsafe-inline'";
        }

        res.writeHead(200, headers);
        if (req.method === 'HEAD') {
          res.end();
          return;
        }

        const stream = fs.createReadStream(candidate);
        stream.on('error', () => {
          if (!res.headersSent) res.writeHead(500);
          if (!res.writableEnded) res.end();
        });
        stream.pipe(res);
      },
    },
    {
      method: 'GET',
      path: '/api/v1/public/store/:slug/config',
      exempt: true,
      handler: async ({ req, res, params, sendOk, sendError }) => {
        if (!checkRateLimit(req, res, 'storefront')) return;

        let slug;
        try {
          slug = decodeURIComponent(String(params.slug || '')).trim().toLowerCase();
        } catch {
          return sendError(400, 'BAD_REQUEST', 'Slug inválido.');
        }

        const publicConfig = await storefrontService.getPublicConfigBySlug(slug);
        if (!publicConfig) {
          return sendError(
            404,
            'STOREFRONT_NOT_FOUND',
            'Vitrine não encontrada ou não publicada.'
          );
        }

        res.setHeader('Cache-Control', 'no-cache, must-revalidate');
        return sendOk(publicConfig);
      },
    },
    {
      method: 'GET',
      path: '/api/v1/public/store/:slug/catalog',
      exempt: true,
      handler: async ({ req, res, params, sendOk, sendError }) => {
        if (!checkRateLimit(req, res, 'storefront')) return;

        let slug;
        try {
          slug = decodeURIComponent(String(params.slug || '')).trim().toLowerCase();
        } catch {
          return sendError(400, 'BAD_REQUEST', 'Slug inválido.');
        }

        const snapshot = storefrontService.getPublicCatalogBySlug(slug);
        if (!snapshot) {
          return sendError(
            404,
            'STOREFRONT_NOT_FOUND',
            'Vitrine não encontrada ou não publicada.'
          );
        }

        if (etagMatches(req.headers['if-none-match'], snapshot.etag)) {
          res.writeHead(304, {
            ETag: snapshot.etag,
            'Cache-Control': 'public, max-age=30, must-revalidate',
          });
          res.end();
          return;
        }

        res.setHeader('ETag', snapshot.etag);
        res.setHeader('Cache-Control', 'public, max-age=30, must-revalidate');
        return sendOk(snapshot.payload);
      },
    },
    {
      method: 'GET',
      path: '/media/:partnerId/:subdir/:filename',
      exempt: true,
      handler: async ({ req, res, params }) => {
        if (!checkRateLimit(req, res, 'media')) return;
        mediaStorageService.streamMedia(req, res, {
          partnerId: params.partnerId,
          subdir: params.subdir,
          filename: params.filename,
        });
      },
    },
  ];

  return withGetAndHead(baseRoutes);
}

module.exports = {
  createPublicStorefrontRoutes,
  escapeHtml,
  safeJsonForScript,
  etagMatches,
  renderStorefrontHtml,
  sanitizeRequestOrigin,
  sanitizePublicUrl,
};
