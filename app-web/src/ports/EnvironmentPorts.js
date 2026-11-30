'use strict';

const { IndexedDbAdapter } = require('../storage/IndexedDbAdapter');
const { CapacitorSqliteAdapter } = require('../storage/CapacitorSqliteAdapter');

/**
 * Creates unified EnvironmentPorts (Invariant 3) abstracting:
 * `storage`, `network`, `filesystem`, `secureAuth`, `clipboard`, `share`, `camera`.
 * Views and components consume ONLY these ports — zero direct runtime/Capacitor/IDB imports.
 * @param {Partial<{
 *   storage: import('../storage/StorageAdapter').StorageAdapter,
 *   network: Record<string, any>,
 *   filesystem: Record<string, any>,
 *   secureAuth: Record<string, any>,
 *   clipboard: Record<string, any>,
 *   share: Record<string, any>,
 *   camera: Record<string, any>,
 *   isNativePlatform: boolean
 * }>} [overrides]
 */
function createEnvironmentPorts(overrides = {}) {
  const isNative =
    overrides.isNativePlatform !== undefined
      ? Boolean(overrides.isNativePlatform)
      : Boolean(globalThis.Capacitor?.isNativePlatform?.());

  const storage =
    overrides.storage ||
    (isNative ? new CapacitorSqliteAdapter() : new IndexedDbAdapter());

  const networkListeners = new Set();
  const network = overrides.network || {
    isOnline() {
      if (typeof globalThis.navigator !== 'undefined' && typeof globalThis.navigator.onLine === 'boolean') {
        return globalThis.navigator.onLine;
      }
      return true;
    },
    onChange(cb) {
      networkListeners.add(cb);
      if (typeof globalThis.window?.addEventListener === 'function') {
        const onOnline = () => cb(true);
        const onOffline = () => cb(false);
        globalThis.window.addEventListener('online', onOnline);
        globalThis.window.addEventListener('offline', onOffline);
        return () => {
          networkListeners.delete(cb);
          globalThis.window.removeEventListener('online', onOnline);
          globalThis.window.removeEventListener('offline', onOffline);
        };
      }
      return () => networkListeners.delete(cb);
    },
  };

  const filesystem = overrides.filesystem || {
    async saveFile(filePath, content) {
      return storage.saveFile(filePath, content);
    },
    async readFile(filePath) {
      return storage.readFile(filePath);
    },
  };

  let memToken = null;
  const readWebStorage = (storageObj) => {
    try {
      return storageObj ? storageObj.getItem('autonmax_jwt') : null;
    } catch {
      return null;
    }
  };
  const writeWebStorage = (storageObj, val) => {
    try {
      if (storageObj) {
        storageObj.setItem('autonmax_jwt', val);
        return true;
      }
    } catch {
      return false;
    }
    return false;
  };
  const removeWebStorage = (storageObj) => {
    try {
      if (storageObj) storageObj.removeItem('autonmax_jwt');
    } catch {
      // Ignore storage quota/security errors.
    }
  };

  const secureAuth = overrides.secureAuth || {
    async getToken() {
      if (isNative && globalThis.Capacitor?.Plugins?.SecureStoragePlugin) {
        try {
          const res = await globalThis.Capacitor.Plugins.SecureStoragePlugin.get({
            key: 'autonmax_jwt',
          });
          return res?.value || null;
        } catch {
          return null;
        }
      }
      // On Web/PWA (non-native), persist across tab/browser restarts via localStorage
      // (with migration fallback from legacy sessionStorage).
      if (!isNative && typeof globalThis.localStorage !== 'undefined') {
        const persisted = readWebStorage(globalThis.localStorage);
        if (persisted) return persisted;
        const fromSession =
          typeof globalThis.sessionStorage !== 'undefined'
            ? readWebStorage(globalThis.sessionStorage)
            : null;
        if (fromSession) {
          writeWebStorage(globalThis.localStorage, fromSession);
          return fromSession;
        }
      }
      if (!isNative && typeof globalThis.sessionStorage !== 'undefined') {
        return readWebStorage(globalThis.sessionStorage);
      }
      return memToken;
    },
    async setToken(token) {
      const value = String(token);
      if (isNative && globalThis.Capacitor?.Plugins?.SecureStoragePlugin) {
        await globalThis.Capacitor.Plugins.SecureStoragePlugin.set({
          key: 'autonmax_jwt',
          value,
        });
        return;
      }
      if (!isNative && typeof globalThis.localStorage !== 'undefined') {
        if (writeWebStorage(globalThis.localStorage, value)) {
          if (typeof globalThis.sessionStorage !== 'undefined') {
            removeWebStorage(globalThis.sessionStorage);
          }
          return;
        }
      }
      if (!isNative && typeof globalThis.sessionStorage !== 'undefined') {
        if (writeWebStorage(globalThis.sessionStorage, value)) return;
      }
      memToken = value;
    },
    async clearToken() {
      if (isNative && globalThis.Capacitor?.Plugins?.SecureStoragePlugin) {
        await globalThis.Capacitor.Plugins.SecureStoragePlugin.remove({
          key: 'autonmax_jwt',
        });
        return;
      }
      if (!isNative && typeof globalThis.localStorage !== 'undefined') {
        removeWebStorage(globalThis.localStorage);
      }
      if (!isNative && typeof globalThis.sessionStorage !== 'undefined') {
        removeWebStorage(globalThis.sessionStorage);
      }
      memToken = null;
    },
  };

  const clipboard = overrides.clipboard || {
    async copy(text) {
      if (globalThis.navigator?.clipboard?.writeText) {
        await globalThis.navigator.clipboard.writeText(String(text));
        return { ok: true };
      }
      return { ok: true, copied: String(text) };
    },
  };

  const share = overrides.share || {
    async share(payload) {
      if (globalThis.navigator?.share) {
        await globalThis.navigator.share(payload);
        return { ok: true, native: true };
      }
      await clipboard.copy(payload?.text || payload?.url || '');
      return { ok: true, fallback: 'clipboard' };
    },
  };

  const camera = overrides.camera || {
    async captureOrScan() {
      return { ok: false, reason: 'CAMERA_NOT_CONFIGURED' };
    },
  };

  const media = overrides.media || {
    compressImage,
    generateQrSvgDataUrl,
  };

  return {
    isNative,
    storage,
    network,
    filesystem,
    secureAuth,
    clipboard,
    share,
    camera,
    media,
    compressImage: media.compressImage,
    generateQrSvgDataUrl: media.generateQrSvgDataUrl,
  };
}

/**
 * Client-side image compression converting File/Blob to WebP (with JPEG fallback)
 * while respecting `maxWidth`, `maxHeight`, and `quality`.
 * Passes SVG files through without rasterization when `allowSvg` is true.
 * @param {File | Blob} file
 * @param {{ maxWidth?: number, maxHeight?: number, quality?: number, allowSvg?: boolean }} [options]
 * @returns {Promise<{ dataUrl: string, mimeType: string, width: number | null, height: number | null }>}
 */
async function compressImage(file, options = {}) {
  const maxWidth = Number(options.maxWidth || 1200);
  const maxHeight = Number(options.maxHeight || 1200);
  const quality = Number(options.quality ?? 0.84);
  const allowSvg = options.allowSvg !== false;

  const readAsDataUrl = (blob) =>
    new Promise((resolve, reject) => {
      if (typeof FileReader === 'undefined') {
        reject(new Error('FileReader indisponível neste ambiente.'));
        return;
      }
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Falha ao ler arquivo de imagem.'));
      reader.readAsDataURL(blob);
    });

  if (allowSvg && file && file.type === 'image/svg+xml') {
    const dataUrl = await readAsDataUrl(file);
    return { dataUrl, mimeType: 'image/svg+xml', width: null, height: null };
  }

  const rawDataUrl = await readAsDataUrl(file);
  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    return {
      dataUrl: rawDataUrl,
      mimeType: file?.type || 'image/webp',
      width: null,
      height: null,
    };
  }

  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const srcW = img.naturalWidth || img.width || maxWidth;
        const srcH = img.naturalHeight || img.height || maxHeight;
        const scale = Math.min(1, maxWidth / srcW, maxHeight / srcH);
        const dstW = Math.max(1, Math.round(srcW * scale));
        const dstH = Math.max(1, Math.round(srcH * scale));

        const canvas = document.createElement('canvas');
        canvas.width = dstW;
        canvas.height = dstH;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve({
            dataUrl: rawDataUrl,
            mimeType: file?.type || 'image/png',
            width: srcW,
            height: srcH,
          });
          return;
        }
        ctx.drawImage(img, 0, 0, dstW, dstH);

        let outUrl = canvas.toDataURL('image/webp', quality);
        let outMime = 'image/webp';
        if (!outUrl.startsWith('data:image/webp')) {
          outUrl = canvas.toDataURL('image/jpeg', quality);
          outMime = 'image/jpeg';
        }
        resolve({ dataUrl: outUrl, mimeType: outMime, width: dstW, height: dstH });
      } catch {
        resolve({
          dataUrl: rawDataUrl,
          mimeType: file?.type || 'image/png',
          width: null,
          height: null,
        });
      }
    };
    img.onerror = () => {
      resolve({
        dataUrl: rawDataUrl,
        mimeType: file?.type || 'image/png',
        width: null,
        height: null,
      });
    };
    img.src = rawDataUrl;
  });
}

// ── Minimal ISO/IEC 18004 QR Code SVG Generator (Versions 1..8, ECC Level L) ──
const QR_GF_EXP = new Uint8Array(512);
const QR_GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    QR_GF_EXP[i] = x;
    QR_GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    QR_GF_EXP[i] = QR_GF_EXP[i - 255];
  }
})();

function qrGfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return QR_GF_EXP[QR_GF_LOG[a] + QR_GF_LOG[b]];
}

function qrRsGenPoly(ecLen) {
  let poly = [1];
  for (let i = 0; i < ecLen; i += 1) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = QR_GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= qrGfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function qrRsEncode(data, ecLen) {
  const gen = qrRsGenPoly(ecLen);
  const res = new Uint8Array(data.length + ecLen);
  res.set(data, 0);
  for (let i = 0; i < data.length; i += 1) {
    const coef = res[i];
    if (coef !== 0) {
      for (let j = 0; j < gen.length; j += 1) {
        res[i + j] ^= qrGfMul(gen[j], coef);
      }
    }
  }
  return res.slice(data.length);
}

const QR_VERSIONS_L = [
  null,
  { size: 21, totalData: 19, ecPerBlock: 7, blocks: [19], align: [] },
  { size: 25, totalData: 34, ecPerBlock: 10, blocks: [34], align: [6, 18] },
  { size: 29, totalData: 55, ecPerBlock: 15, blocks: [55], align: [6, 22] },
  { size: 33, totalData: 80, ecPerBlock: 20, blocks: [80], align: [6, 26] },
  { size: 37, totalData: 108, ecPerBlock: 26, blocks: [108], align: [6, 30] },
  { size: 41, totalData: 136, ecPerBlock: 18, blocks: [68, 68], align: [6, 34] },
  { size: 45, totalData: 156, ecPerBlock: 20, blocks: [78, 78], align: [6, 22, 38] },
  { size: 49, totalData: 194, ecPerBlock: 24, blocks: [97, 97], align: [6, 24, 42] },
];

function generateQrMatrix(text) {
  const bytes = new TextEncoder().encode(String(text || ''));
  let ver = 1;
  while (ver < QR_VERSIONS_L.length) {
    const cap = QR_VERSIONS_L[ver].totalData - 2; // 4-bit mode + 8-bit len + 4-bit term
    if (bytes.length <= cap) break;
    ver += 1;
  }
  if (ver >= QR_VERSIONS_L.length) {
    ver = QR_VERSIONS_L.length - 1;
  }
  const spec = QR_VERSIONS_L[ver];
  const maxBytes = spec.totalData - 2;
  const payload = bytes.slice(0, maxBytes);

  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i -= 1) {
      bits.push((val >>> i) & 1);
    }
  };
  pushBits(0b0100, 4); // Byte mode
  pushBits(payload.length, 8);
  for (const b of payload) pushBits(b, 8);
  const totalBits = spec.totalData * 8;
  pushBits(0, Math.min(4, totalBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (bits.length < totalBits) {
    pushBits(padBytes[padIdx % 2], 8);
    padIdx += 1;
  }

  const dataCw = new Uint8Array(spec.totalData);
  for (let i = 0; i < spec.totalData; i += 1) {
    let v = 0;
    for (let b = 0; b < 8; b += 1) v = (v << 1) | bits[i * 8 + b];
    dataCw[i] = v;
  }

  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (const blen of spec.blocks) {
    const slice = dataCw.slice(offset, offset + blen);
    offset += blen;
    dataBlocks.push(slice);
    ecBlocks.push(qrRsEncode(slice, spec.ecPerBlock));
  }

  const interleaved = [];
  const maxD = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxD; i += 1) {
    for (const blk of dataBlocks) if (i < blk.length) interleaved.push(blk[i]);
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (const blk of ecBlocks) if (i < blk.length) interleaved.push(blk[i]);
  }

  const n = spec.size;
  const mod = Array.from({ length: n }, () => new Int8Array(n).fill(-1));
  const reserved = Array.from({ length: n }, () => new Uint8Array(n));

  const setFixed = (r, c, val) => {
    if (r >= 0 && r < n && c >= 0 && c < n) {
      mod[r][c] = val ? 1 : 0;
      reserved[r][c] = 1;
    }
  };
  const placeFinder = (row, col) => {
    for (let r = -1; r <= 7; r += 1) {
      for (let c = -1; c <= 7; c += 1) {
        const rr = row + r;
        const cc = col + c;
        if (rr < 0 || rr >= n || cc < 0 || cc >= n) continue;
        const inOuter = r >= 0 && r <= 6 && c >= 0 && c <= 6;
        const onBorder = r === 0 || r === 6 || c === 0 || c === 6;
        const inInner = r >= 2 && r <= 4 && c >= 2 && c <= 4;
        setFixed(rr, cc, inOuter && (onBorder || inInner));
      }
    }
  };
  placeFinder(0, 0);
  placeFinder(0, n - 7);
  placeFinder(n - 7, 0);

  for (let i = 8; i < n - 8; i += 1) {
    setFixed(6, i, i % 2 === 0);
    setFixed(i, 6, i % 2 === 0);
  }
  setFixed(n - 8, 8, 1);

  if (spec.align.length >= 2) {
    for (const r of spec.align) {
      for (const c of spec.align) {
        if ((r === 6 && c === 6) || (r === 6 && c === n - 7) || (r === n - 7 && c === 6)) continue;
        for (let dr = -2; dr <= 2; dr += 1) {
          for (let dc = -2; dc <= 2; dc += 1) {
            const onEdge = Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0);
            setFixed(r + dr, c + dc, onEdge);
          }
        }
      }
    }
  }

  for (let i = 0; i < 9; i += 1) {
    if (i !== 6) {
      reserved[8][i] = 1;
      reserved[i][8] = 1;
    }
  }
  for (let i = 0; i < 8; i += 1) {
    reserved[8][n - 1 - i] = 1;
    if (i < 7) reserved[n - 1 - i][8] = 1;
  }
  if (ver >= 7) {
    for (let r = 0; r < 6; r += 1) {
      for (let c = 0; c < 3; c += 1) {
        reserved[r][n - 11 + c] = 1;
        reserved[n - 11 + c][r] = 1;
      }
    }
    const verBits = ver === 7 ? 0x07c94 : 0x085bc;
    for (let i = 0; i < 18; i += 1) {
      const bit = (verBits >>> i) & 1;
      const a = Math.floor(i / 3);
      const b = n - 11 + (i % 3);
      mod[a][b] = bit;
      mod[b][a] = bit;
    }
  }

  const streamBits = [];
  for (const byte of interleaved) {
    for (let b = 7; b >= 0; b -= 1) streamBits.push((byte >>> b) & 1);
  }
  let bitPtr = 0;
  let dir = -1;
  for (let col = n - 1; col > 0; col -= 2) {
    if (col === 6) col -= 1;
    for (let i = 0; i < n; i += 1) {
      const row = dir === -1 ? n - 1 - i : i;
      for (let dc = 0; dc < 2; dc += 1) {
        const c = col - dc;
        if (!reserved[row][c]) {
          const bit = bitPtr < streamBits.length ? streamBits[bitPtr] : 0;
          bitPtr += 1;
          // Use mask 0: (row + col) % 2 === 0
          mod[row][c] = (row + c) % 2 === 0 ? bit ^ 1 : bit;
        }
      }
    }
    dir = -dir;
  }

  // Format bits for ECC Level L (01) + Mask 0 (000) -> 01000 -> BCH+mask = 0x77c4 (111011111000100)
  const fmt = 0x77c4;
  for (let i = 0; i < 15; i += 1) {
    const bit = (fmt >>> (14 - i)) & 1;
    if (i < 6) mod[8][i] = bit;
    else if (i < 8) mod[8][i + 1] = bit;
    else mod[8][n - 15 + i] = bit;

    if (i < 7) mod[n - 1 - i][8] = bit;
    else if (i === 7) mod[8][8] = bit;
    else if (i === 8) mod[7][8] = bit;
    else mod[14 - i][8] = bit;
  }

  return mod;
}

/**
 * Generates an inline SVG data URL containing a scannable QR code for `text`.
 * @param {string} text
 * @returns {string}
 */
function generateQrSvgDataUrl(text) {
  if (!text) return '';
  const matrix = generateQrMatrix(text);
  const n = matrix.length;
  const quiet = 2;
  const total = n + quiet * 2;
  const rects = [];
  for (let r = 0; r < n; r += 1) {
    for (let c = 0; c < n; c += 1) {
      if (matrix[r][c] === 1) {
        rects.push(`<rect x="${c + quiet}" y="${r + quiet}" width="1" height="1"/>`);
      }
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="#ffffff"/><g fill="#0f172a">${rects.join('')}</g></svg>`;
  const base64 =
    typeof Buffer !== 'undefined'
      ? Buffer.from(svg, 'utf8').toString('base64')
      : globalThis.btoa(unescape(encodeURIComponent(svg)));
  return `data:image/svg+xml;base64,${base64}`;
}

module.exports = { createEnvironmentPorts, compressImage, generateQrSvgDataUrl };
