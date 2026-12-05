'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { formatPriceCents, formatFriendly } = require('./RegionalNormalizer');
const { formatSplitsLabel } = require('./PaymentCalculator');

const MAX_LINE_WIDTH = 85;
const LINES_PER_PAGE = 48;

const ORIGIN_LABELS_ASCII = Object.freeze({
  STOREFRONT_DIRECT: 'Vitrine Online',
  WHATSAPP_ASSISTED_STOREFRONT: 'WhatsApp (via Vitrine)',
  WHATSAPP_DIRECT: 'WhatsApp Direto',
  PANEL_MANUAL: 'Painel Manual',
});

function formatOriginAscii(origin) {
  const key = String(origin || 'WHATSAPP_DIRECT').toUpperCase();
  return ORIGIN_LABELS_ASCII[key] || key;
}

function formatDeliveryAscii(deliveryType) {
  const val = String(deliveryType || '').toUpperCase();
  if (val === 'DELIVERY') return 'Entrega';
  if (val === 'PICKUP') return 'Retirada na loja';
  return val || 'Nao informado';
}

function formatOrderPaymentAscii(ord) {
  const splits = Array.isArray(ord?.payment_splits) ? ord.payment_splits : [];
  if (splits.length > 0) {
    return formatSplitsLabel(splits, { ascii: true });
  }
  const method = String(ord?.payment_method || '').trim();
  if (!method) return 'Nao informado';
  const upper = method.toUpperCase();
  if (upper === 'PIX') return 'Pix';
  if (upper === 'CASH') return 'Dinheiro';
  if (upper === 'DEBIT_CARD') return 'Cartao de Debito';
  if (upper === 'CREDIT_CARD') return 'Cartao de Credito';
  return method;
}

/**
 * Native PDF 1.4 generator without Puppeteer or headless browsers.
 * Supports in-memory Buffer generation and optional filesystem export.
 * Enforces pure ASCII (0x20-0x7E) without emoji `?` artifacts.
 */
class PdfService {
  /**
   * @param {{ reportsDir?: string }} [options]
   */
  constructor(options = {}) {
    this.reportsDir = options.reportsDir || null;
  }

  /**
   * Collapses newlines and control characters inside single-line metadata fields
   * so user-supplied values (client_name, address, notes) cannot forge PDF lines.
   * @param {unknown} s
   * @returns {string}
   */
  static sanitizeField(s) {
    return String(s ?? '')
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/[\x00-\x1F\x7F]/g, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }

  /**
   * Normalizes text to pure ASCII-safe PDF string literals (0x20-0x7E, zero emoji `?`).
   * @param {string} s
   * @returns {string}
   */
  static escapePdfText(s) {
    const normalized = String(s || '')
      .replace(/[\u2014\u2013]/g, '-')
      .replace(/\u2192/g, '->')
      .replace(/\u2022/g, '-')
      .replace(/\p{Extended_Pictographic}/gu, '')
      .replace(/[\uFE0E\uFE0F\u200D]/g, '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
    return normalized
      .replace(/\\/g, '\\\\')
      .replace(/\(/g, '\\(')
      .replace(/\)/g, '\\)')
      .replace(/[^\x20-\x7E]/g, '');
  }

  /**
   * Wraps and flattens content into printable lines.
   * @param {string} content
   * @param {number} [maxWidth=85]
   * @returns {string[]}
   */
  static wrapLines(content, maxWidth = MAX_LINE_WIDTH) {
    const lines = [];
    for (const ln of String(content || '').split(/\r?\n/)) {
      if (ln.length === 0) {
        lines.push('');
        continue;
      }
      for (let i = 0; i < ln.length; i += maxWidth) {
        lines.push(ln.slice(i, i + maxWidth));
      }
    }
    return lines;
  }

  /**
   * Generates a valid PDF 1.4 Buffer in memory (zero headless browser dependency).
   * @param {{ title: string, content: string, author?: string, type?: string, generatedAt?: string }} payload
   * @returns {Buffer}
   */
  generatePdfBuffer({
    title,
    content,
    author = 'Autonmax vNext',
    type = 'RELATORIO',
    generatedAt = new Date().toISOString(),
  }) {
    const headerLines = [
      String(title || 'Relatorio').slice(0, 80),
      `Autor: ${author}`,
      `Tipo: ${type}`,
      `Data: ${generatedAt}`,
      '',
    ];
    const allLines = [...headerLines, ...PdfService.wrapLines(content)];

    const pages = [];
    for (let i = 0; i < allLines.length; i += LINES_PER_PAGE) {
      pages.push(allLines.slice(i, i + LINES_PER_PAGE));
    }
    if (pages.length === 0) {
      pages.push(['']);
    }

    // Object 1: Catalog, Object 2: Pages, Object 3: Font F1, then pairs of (Page, ContentStream)
    const pageObjIds = [];
    const bodyObjects = [];
    let nextId = 4;

    for (const pageLines of pages) {
      const pageId = nextId++;
      const streamId = nextId++;
      pageObjIds.push(pageId);

      const ops = ['BT', '/F1 11 Tf', '50 750 Td'];
      pageLines.forEach((ln, idx) => {
        const escaped = PdfService.escapePdfText(ln);
        if (idx === 0) {
          ops.push(`(${escaped}) Tj`);
        } else {
          ops.push('0 -14 Td');
          ops.push(`(${escaped}) Tj`);
        }
      });
      ops.push('ET');
      const streamContent = ops.join('\n');

      bodyObjects.push(
        `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${streamId} 0 R /Resources << /Font << /F1 3 0 R >> >> >>\nendobj\n`
      );
      bodyObjects.push(
        `${streamId} 0 obj\n<< /Length ${Buffer.byteLength(streamContent, 'utf8')} >>\nstream\n${streamContent}\nendstream\nendobj\n`
      );
    }

    const objects = [
      '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
      `2 0 obj\n<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageObjIds.length} >>\nendobj\n`,
      '3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
      ...bodyObjects,
    ];

    let pdf = '%PDF-1.4\n';
    const offsets = [0];
    for (const obj of objects) {
      offsets.push(Buffer.byteLength(pdf, 'utf8'));
      pdf += obj;
    }

    const xrefPos = Buffer.byteLength(pdf, 'utf8');
    pdf += `xref\n0 ${objects.length + 1}\n`;
    pdf += '0000000000 65535 f \n';
    for (let i = 1; i < offsets.length; i += 1) {
      pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
    }
    pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;

    return Buffer.from(pdf, 'utf8');
  }

  /**
   * Generates a PDF and optionally persists it to `outputDir` / `this.reportsDir`.
   * @param {{ title: string, content: string, author?: string, type?: string, outputDir?: string, filename?: string }} options
   */
  generatePdfReport(options) {
    const buffer = this.generatePdfBuffer(options);
    const rawName = options.filename ? path.basename(String(options.filename)) : '';
    const safeName = rawName.replace(/[^A-Za-z0-9_.-]/g, '_').replace(/^\.+/, '') || `report_${Date.now()}.pdf`;
    const filename = safeName.toLowerCase().endsWith('.pdf') ? safeName : `${safeName}.pdf`;
    const targetDir = options.outputDir || this.reportsDir;
    let filePath = null;

    if (targetDir) {
      const resolvedDir = path.resolve(targetDir);
      fs.mkdirSync(resolvedDir, { recursive: true });
      filePath = path.resolve(resolvedDir, filename);
      if (!filePath.startsWith(resolvedDir + path.sep)) {
        throw new Error('Invalid PDF output path');
      }
      fs.writeFileSync(filePath, buffer);
    }

    return {
      filename,
      filePath,
      sizeBytes: buffer.length,
      buffer,
      createdAt: new Date().toISOString(),
    };
  }

  /**
   * Builds a daily appointments PDF buffer.
   * @param {{ partnerName: string, dateStr: string, appointments: Array<Record<string, any>> }} params
   */
  buildAppointmentsPdf({ partnerName, dateStr, appointments = [] }) {
    const safePartner = PdfService.sanitizeField(partnerName) || 'Estabelecimento';
    const safeDate = PdfService.sanitizeField(dateStr);
    const title = `Agenda Diaria - ${safePartner} (${safeDate})`;
    const lines = [
      `Data: ${formatFriendly(safeDate)}`,
      `Total de agendamentos: ${appointments.length}`,
      '------------------------------------------------------------',
    ];

    for (const appt of appointments) {
      lines.push(
        `${PdfService.sanitizeField(appt.time_slot)} | ${PdfService.sanitizeField(appt.item_name_snapshot)} (${Number(appt.duration_minutes_snapshot || 0)} min) | ${PdfService.sanitizeField(appt.client_name)} | ${formatPriceCents(appt.price_cents_snapshot)} | ${PdfService.sanitizeField(appt.status)}`
      );
    }

    if (appointments.length === 0) {
      lines.push('Nenhum agendamento registrado para esta data.');
    }

    const content = lines.join('\n');
    const buffer = this.generatePdfBuffer({
      title,
      content,
      type: 'AGENDA_DIARIA',
    });

    return { title, content, buffer };
  }

  /**
   * Builds a daily product orders PDF buffer in pure ASCII (Doc 02 Section 5.2).
   * Multi-line blocks include origin, phone, delivery mode, address, payment splits/change,
   * notes, and after-hours flag.
   * @param {{ partnerName: string, dateStr: string, orders: Array<Record<string, any>> }} params
   */
  buildOrdersPdf({ partnerName, dateStr, orders = [] }) {
    const safePartner = PdfService.sanitizeField(partnerName) || 'Estabelecimento';
    const safeDate = dateStr ? PdfService.sanitizeField(dateStr) : '';
    const title = `Pedidos - ${safePartner} (${safeDate || 'Geral'})`;
    let totalConfirmedCents = 0;
    const lines = [
      safeDate ? `Data: ${formatFriendly(safeDate)}` : 'Periodo: Geral',
      `Total de pedidos: ${orders.length}`,
      '------------------------------------------------------------',
    ];

    if (orders.length === 0) {
      lines.push('Nenhum pedido registrado para este periodo.');
    }

    for (const ord of orders) {
      if (ord.status !== 'CANCELLED') {
        totalConfirmedCents += Number(ord.total_cents || 0);
      }
      const idShort = PdfService.sanitizeField(ord.id).slice(0, 8);
      const phoneLabel = ord.customer_phone ? PdfService.sanitizeField(ord.customer_phone) : 'Sem telefone';
      const originLabel = formatOriginAscii(ord.origin);
      const deliveryLabel = formatDeliveryAscii(ord.delivery_type);
      const paymentLabel = formatOrderPaymentAscii(ord);
      const itemsSummary = (ord.items || [])
        .map((it) => `${Number(it.qty || 0)}x ${PdfService.sanitizeField(it.name)}`)
        .join(', ');

      lines.push(
        `#${idShort} | ${PdfService.sanitizeField(ord.client_name)} | ${phoneLabel} | ${formatPriceCents(ord.total_cents)} | ${PdfService.sanitizeField(ord.status)} | ${originLabel}`
      );
      lines.push(`Itens: ${itemsSummary || '-'}`);
      lines.push(`Modalidade: ${deliveryLabel} | Pagamento: ${paymentLabel}`);

      if (ord.address) {
        lines.push(`Endereco: ${PdfService.sanitizeField(ord.address)}`);
        if (String(ord.delivery_type || '').toUpperCase() === 'DELIVERY') {
          lines.push('Taxa de entrega: A combinar com a loja');
        }
      }
      if (
        ord.change_due_cents !== null &&
        ord.change_due_cents !== undefined &&
        Number(ord.change_due_cents) > 0 &&
        ord.cash_tendered_cents != null
      ) {
        lines.push(
          `Troco: Para ${formatPriceCents(ord.cash_tendered_cents)} -> levar ${formatPriceCents(ord.change_due_cents)}`
        );
      }
      if (ord.notes) {
        lines.push(`Obs: ${PdfService.sanitizeField(ord.notes)}`);
      }
      if (ord.after_hours_flag === true || Number(ord.after_hours_flag) === 1) {
        lines.push(
          `Fora do horario: atendimento a partir de ${PdfService.sanitizeField(ord.next_open_label) || 'proximo expediente'}`
        );
      }
      lines.push('');
    }

    lines.push('------------------------------------------------------------');
    lines.push(`Total financeiro (nao cancelados): ${formatPriceCents(totalConfirmedCents)}`);

    const content = lines.join('\n');
    const buffer = this.generatePdfBuffer({
      title,
      content,
      type: 'PEDIDOS_DIARIOS',
    });

    return { title, content, buffer };
  }

  /**
   * Builds a deterministic receipt PDF in pure ASCII for a confirmed appointment or order.
   * @param {{ kind: 'appointment' | 'order', partnerName: string, record: Record<string, any>, storefrontConfig?: Record<string, any> | null }} params
   */
  buildReceiptPdf({ kind, partnerName, record, storefrontConfig = null }) {
    const safePartner = PdfService.sanitizeField(partnerName) || 'Estabelecimento';
    const lines = [`Estabelecimento: ${safePartner}`];
    let title = 'Comprovante';

    if (kind === 'appointment') {
      title = `Comprovante de Agendamento - ${PdfService.sanitizeField(record.id)}`;
      lines.push(`Cliente: ${PdfService.sanitizeField(record.client_name)}`);
      if (record.customer_phone) {
        lines.push(`Telefone: ${PdfService.sanitizeField(record.customer_phone)}`);
      }
      lines.push(`Servico: ${PdfService.sanitizeField(record.item_name_snapshot)}`);
      lines.push(`Data/Hora: ${formatFriendly(record.date_str, record.time_slot)}`);
      lines.push(`Duracao: ${Number(record.duration_minutes_snapshot || 0)} min`);
      lines.push(`Valor: ${formatPriceCents(record.price_cents_snapshot)}`);
      lines.push(`Status: ${PdfService.sanitizeField(record.status)}`);
    } else {
      title = `Comprovante de Pedido - ${PdfService.sanitizeField(record.id)}`;
      lines.push(`Cliente: ${PdfService.sanitizeField(record.client_name)}`);
      if (record.customer_phone) {
        lines.push(`Telefone: ${PdfService.sanitizeField(record.customer_phone)}`);
      }
      lines.push(`Origem: ${formatOriginAscii(record.origin)}`);
      lines.push('Itens:');
      for (const item of record.items || []) {
        lines.push(
          `- ${Number(item.qty || 0)}x ${PdfService.sanitizeField(item.name)} (${formatPriceCents(item.price_cents)} cada) = ${formatPriceCents(item.subtotal_cents ?? item.price_cents * item.qty)}`
        );
      }
      if (record.subtotal_cents !== undefined && record.subtotal_cents !== null) {
        lines.push(`Subtotal dos Produtos: ${formatPriceCents(record.subtotal_cents)}`);
      }
      lines.push(`Total: ${formatPriceCents(record.total_cents)}`);

      if (record.delivery_type) {
        lines.push(`Modalidade: ${formatDeliveryAscii(record.delivery_type)}`);
      }
      if (String(record.delivery_type || '').toUpperCase() === 'DELIVERY') {
        if (record.address) {
          lines.push(`Endereco: ${PdfService.sanitizeField(record.address)}`);
        }
        lines.push('Taxa de entrega: A combinar com a loja');
      }

      const paymentText = formatOrderPaymentAscii(record);
      if (paymentText && paymentText !== 'Nao informado') {
        lines.push(`Pagamento: ${PdfService.sanitizeField(paymentText)}`);
      }

      if (
        record.change_due_cents !== null &&
        record.change_due_cents !== undefined &&
        Number(record.change_due_cents) > 0 &&
        record.cash_tendered_cents != null
      ) {
        lines.push(
          `Troco: Para ${formatPriceCents(record.cash_tendered_cents)} -> levar ${formatPriceCents(record.change_due_cents)}`
        );
      }

      const hasPixSplit =
        (Array.isArray(record.payment_splits) &&
          record.payment_splits.some((s) => String(s?.method || '').toUpperCase() === 'PIX')) ||
        String(record.payment_method || '').toUpperCase() === 'PIX';
      const pixKey =
        storefrontConfig?.pix_key || record.checkout_metadata?.pixKey || null;
      const pixKeyType =
        storefrontConfig?.pix_key_type || record.checkout_metadata?.pixKeyType || null;
      const rawPixHolderName =
        storefrontConfig?.pix_holder_name || record.checkout_metadata?.pixHolderName || null;
      const pixHolderName =
        rawPixHolderName && String(rawPixHolderName).trim()
          ? String(rawPixHolderName).trim()
          : null;
      if (hasPixSplit && pixKey) {
        lines.push(
          `Chave Pix da loja: ${PdfService.sanitizeField(pixKey)}${pixKeyType ? ` (${PdfService.sanitizeField(pixKeyType)})` : ''}`
        );
        if (pixHolderName) {
          lines.push(
            `Favorecido / Titular Pix: ${PdfService.sanitizeField(pixHolderName)}`
          );
        }
      }

      if (record.notes) {
        lines.push(`Observacoes: ${PdfService.sanitizeField(record.notes)}`);
      }
      lines.push(`Status: ${PdfService.sanitizeField(record.status)}`);

      if (record.after_hours_flag === true || Number(record.after_hours_flag) === 1) {
        lines.push(
          `Aviso de Horario: Nossa loja fisica esta fechada no momento. Seu pedido foi registrado e sera atendido a partir de ${PdfService.sanitizeField(record.next_open_label) || 'nosso proximo expediente'}.`
        );
      }
    }

    const content = lines.join('\n');
    const buffer = this.generatePdfBuffer({
      title,
      content,
      type: kind === 'appointment' ? 'RECIBO_AGENDAMENTO' : 'RECIBO_PEDIDO',
    });

    return { title, content, buffer };
  }
}

module.exports = { PdfService };
