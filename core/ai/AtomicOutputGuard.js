'use strict';

const { formatFriendly, formatPriceCents } = require('../domain/RegionalNormalizer');
const { formatSplitsLabel } = require('../domain/PaymentCalculator');

const QUESTION_CLAUSE_RE =
  /\b(posso|quer|deseja|gostaria|vamos|pode)\s+confirmar\b[^.!\n]*\??/gi;

const INFORMATIVE_HANDOFF_CLAUSE_RES = Object.freeze([
  /\b(?:quer|deseja|gostaria|posso|prefere|precisa)\s+(?:que\s+eu\s+)?(?:encaminhe|encaminhar|transfira|transferir|passe|passar|chame|chamar|fale|falar)\b[^.!?\n]*\??/gi,
  /\b(?:se|caso)\s+(?:voce\s+)?(?:preferir|necessit(?:e|ar)|precis(?:e|ar)|quiser|desejar)\b[^.!?\n]*?(?:atendente|humano|equipe|pessoa|pausad[oa])[^.!?\n]*/gi,
  /\b(?:basta|pode|e\s+so)\s+(?:dizer|enviar|escrever|mandar|pedir|solicitar|chamar)\s+["'“”]?atendimento\s+humano["'“”]?[^.!?\n]*/gi,
  /\bvoce\s+pode\s+(?:pedir|solicitar|falar|chamar)\s+(?:um[a]?\s+|com\s+(?:um[a]?\s+)?)?(?:atendimento\s+humano|atendente|humano|pessoa|equipe)[^.!?\n]*/gi,
  /\b(?:nossa\s+equipe(?:\s+humana)?|um\s+atendente(?:\s+humano)?)\s+pode\s+(?:ajudar|confirmar|verificar|assumir|atender)\s+se\s+(?:voce\s+)?(?:preferir|quiser|necessitar|precisar)[^.!?\n]*/gi,
  /\ba\s+qualquer\s+momento\b[^.!?\n]*?(?:atendimento\s+humano|atendente|humano|equipe)[^.!?\n]*/gi,
  /\bnao\s+(?:consegui|consigo)\s+(?:transferir|encaminhar)\b[^.!?\n]*/gi,
]);

const HUMAN_HANDOFF_CLAIM_RES = Object.freeze([
  /\b(?:encaminhei|transferi|passei|direcionei|estou\s+(?:encaminhando|transferindo|passando|direcionando)|vou\s+(?:encaminhar|transferir|passar|direcionar)|encaminharei|transferirei|passarei)\b[^.!?\n]{0,60}\b(?:equipe(?:\s+humana)?|atendente(?:\s+humano)?|humano|pessoa(?:\s+real)?|atendimento\s+humano)\b/gi,
  /\b(?:um[a]?\s+|o\s+|a\s+|noss[ao]\s+)?(?:atendente(?:\s+humano)?|equipe(?:\s+humana)?|alguem\s+da\s+equipe|humano)\s+(?:vai\s+assumir|assumira|esta\s+assumindo|assumiu|assumindo|entrara\s+em\s+contato|vai\s+entrar\s+em\s+contato|continuara\s+por\s+aqui|vai\s+continuar\s+por\s+aqui|vai\s+te\s+atender\s+por\s+aqui)\b/gi,
  /\b(?:assistente\s+automatico|atendimento\s+automatico|bot|robo|ia)\s+(?:ficara|vai\s+ficar|esta|foi|permanece|permanecera)\s+pausad[oa]\b/gi,
  /\bpausando\s+(?:o\s+|a\s+)?(?:atendimento|conversa|assistente|ia|robo|bot)\b/gi,
]);

const NEGATION_BEFORE_CLAIM_RE = /\b(?:nao|nunca|jamais|ainda\s+nao)\s+(?:vou\s+|estou\s+|foi\s+)?$/i;

/**
 * Detects whether assistant text asserts or promises an actual human handoff
 * or automatic assistant pause, ignoring conditional/informative handoff offers.
 * @param {string} text
 * @returns {boolean}
 */
function detectHumanHandoffClaim(text) {
  let normalized = String(text || '')
    .replace(/[\u200B-\u200F\u2060\uFEFF\u00AD]/g, '')
    .replace(/\u00A0/g, ' ')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return false;

  for (const re of INFORMATIVE_HANDOFF_CLAUSE_RES) {
    re.lastIndex = 0;
    normalized = normalized.replace(re, ' ');
  }
  normalized = normalized.replace(/\s+/g, ' ').trim();
  if (!normalized) return false;

  for (const re of HUMAN_HANDOFF_CLAIM_RES) {
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(normalized)) !== null) {
      const prefix = normalized.slice(Math.max(0, match.index - 20), match.index);
      if (NEGATION_BEFORE_CLAIM_RE.test(prefix)) {
        continue;
      }
      return true;
    }
  }

  return false;
}

const BOOKING_CONFIRM_CLAIM_RES = [
  /\b(agendamento|hor[aá]rio|reserva|atendimento)\s+(?:j[aá]\s+)?(?:foi\s+|est[aá]\s+)?(confirmad[oa]|agendad[oa]|marcad[oa]|anotad[oa]|registrad[oa]|conclu[ií]d[oa])\b/i,
  /\b(?:acabei\s+de\s+|j[aá]\s+)?(?:agendei|marquei|confirmei|registrei)\s+(?:o\s+seu|seu|sua|a\s+sua|o|a)\s+(?:hor[aá]rio|agendamento|consulta|atendimento|servi[cç]o)\b/i,
  /\b(?:est[aá]|ficou)\s+(?:tudo\s+)?(agendad[oa]|marcad[oa])\b/i,
];

const ORDER_CONFIRM_CLAIM_RES = [
  /\b(pedido|compra|encomenda)\s+(?:j[aá]\s+)?(?:foi\s+|est[aá]\s+)?(confirmad[oa]|anotad[oa]|registrad[oa]|conclu[ií]d[oa]|fechad[oa]|realizad[oa])\b/i,
  /\b(?:acabei\s+de\s+|j[aá]\s+)?(?:confirmei|anotei|registrei|fechei)\s+(?:o\s+seu|seu|sua|o)\s+(?:pedido|compra|encomenda)\b/i,
];

const GENERIC_CONFIRM_CLAIM_RES = [
  /^\s*(?:agendamento|pedido|reserva|hor[aá]rio)?\s*confirmad[oa]\s*[!.]/i,
  /\bconfirmad[oa]\s*(?:com\s+sucesso|para\s+(?:o\s+dia|amanh[aã]|hoje|\d)|no\s+dia|às|!)/i,
  /\b(?:est[aá]|ficou)\s+confirmad[oa]\b/i,
];

const ORIGIN_LABELS_PT = Object.freeze({
  STOREFRONT_DIRECT: 'Vitrine Online',
  WHATSAPP_ASSISTED_STOREFRONT: 'WhatsApp (via Vitrine)',
  WHATSAPP_DIRECT: 'WhatsApp Direto',
  PANEL_MANUAL: 'Painel Manual',
});

function formatOriginLabel(origin) {
  const key = String(origin || '').toUpperCase();
  return ORIGIN_LABELS_PT[key] || null;
}

function formatDeliveryLabel(deliveryType) {
  const val = String(deliveryType || '').toUpperCase();
  if (val === 'DELIVERY') return 'Entrega';
  if (val === 'PICKUP') return 'Retirada na loja';
  return deliveryType || null;
}

function formatLegacyPaymentMethod(method) {
  const upper = String(method || '').toUpperCase();
  if (upper === 'PIX') return 'Pix';
  if (upper === 'CASH') return 'Dinheiro';
  if (upper === 'DEBIT_CARD') return 'Cartão de Débito';
  if (upper === 'CREDIT_CARD') return 'Cartão de Crédito';
  return method;
}

/**
 * Adds an integer cents value to `allowed` Set when valid.
 * @param {Set<number>} allowed
 * @param {unknown} val
 */
function addCentsIfValid(allowed, val) {
  if (val === undefined || val === null || val === '') return;
  const n = Number(val);
  if (Number.isInteger(n) && n >= 0) {
    allowed.add(n);
  }
}

/**
 * Adds every valid integer cent value from an array.
 * @param {Set<number>} allowed
 * @param {unknown} arr
 */
function addWhitelistArray(allowed, arr) {
  if (!Array.isArray(arr)) return;
  for (const val of arr) {
    addCentsIfValid(allowed, val);
  }
}

/**
 * Adds authoritative monetary values from an order/quote items list.
 * @param {Set<number>} allowed
 * @param {unknown} items
 */
function addItemListCents(allowed, items) {
  if (!Array.isArray(items)) return;
  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    addCentsIfValid(allowed, it.price_cents);
    addCentsIfValid(allowed, it.base_price_cents);
    addCentsIfValid(allowed, it.promo_price_cents);
    addCentsIfValid(allowed, it.effective_price_cents);
    addCentsIfValid(allowed, it.subtotal_cents);
  }
}

/**
 * Adds authoritative monetary values from payment splits (amounts, installments, tendered, change).
 * @param {Set<number>} allowed
 * @param {unknown} splits
 */
function addSplitListCents(allowed, splits) {
  if (!Array.isArray(splits)) return;
  for (const sp of splits) {
    if (!sp || typeof sp !== 'object') continue;
    addCentsIfValid(allowed, sp.amount_cents);
    addCentsIfValid(allowed, sp.installment_value_cents);
    addCentsIfValid(allowed, sp.first_installment_cents);
    addCentsIfValid(allowed, sp.cash_tendered_cents);
    addCentsIfValid(allowed, sp.change_due_cents);
  }
}

function parseAmountToCents(rawNum) {
  let cents = null;
  if (rawNum.includes(',')) {
    const cleaned = rawNum.replace(/\./g, '');
    const [wholeStr, decStr = ''] = cleaned.split(',');
    const whole = parseInt(wholeStr, 10);
    const dec = parseInt(decStr.padEnd(2, '0').slice(0, 2), 10);
    if (!Number.isNaN(whole) && !Number.isNaN(dec)) {
      cents = whole * 100 + dec;
    }
  } else if (rawNum.includes('.')) {
    const parts = rawNum.split('.');
    const last = parts[parts.length - 1];
    if (last.length <= 2) {
      const whole = parseInt(parts.slice(0, -1).join(''), 10);
      const dec = parseInt(last.padEnd(2, '0'), 10);
      if (!Number.isNaN(whole) && !Number.isNaN(dec)) {
        cents = whole * 100 + dec;
      }
    } else {
      const whole = parseInt(parts.join(''), 10);
      if (!Number.isNaN(whole)) {
        cents = whole * 100;
      }
    }
  } else {
    const whole = parseInt(rawNum, 10);
    if (!Number.isNaN(whole)) {
      cents = whole * 100;
    }
  }
  return cents;
}

/**
 * Parses Brazilian currency mentions (`R$ 50,00`, `R$\u00A01,00`, `BRL 1,00`, `10 reais`) into integer cents.
 * Strips zero-width/invisible bypass characters before matching.
 * @param {string} text
 * @returns {Array<{ raw: string, cents: number }>}
 */
function extractBrlMentions(text) {
  const results = [];
  const normalizedText = String(text || '')
    .replace(/[\u200B-\u200F\u2060\uFEFF\u00AD]/g, '')
    .replace(/\u00A0/g, ' ');
  const re =
    /(?:(?:R\s*\$|BRL)\s*(\d+(?:[.,]\d{1,3})*(?:[.,]\d{1,2})?)|(\d+(?:[.,]\d{1,3})*(?:[.,]\d{1,2})?)\s*(?:reais|real)\b)/gi;
  let match;

  while ((match = re.exec(normalizedText)) !== null) {
    const rawNum = match[1] || match[2];
    const cents = rawNum ? parseAmountToCents(rawNum) : null;
    if (cents !== null) {
      results.push({ raw: match[0], cents });
    }
  }

  return results;
}

/**
 * Collects all authoritative prices (in integer cents) from catalog items and executed tool results,
 * including promotional/effective prices, quote/order totals, splits, installments, change, and
 * `allowedWhitelistCents` returned by `quote_order`/`create_order` (including `MISSING_CHECKOUT_FIELDS`).
 * @param {Array<Record<string, any>>} catalogItems
 * @param {Array<Record<string, any>>} toolResults
 * @returns {Set<number>}
 */
function collectAllowedCents(catalogItems = [], toolResults = []) {
  const allowed = new Set();

  for (const item of catalogItems) {
    if (!item || typeof item !== 'object') continue;
    addCentsIfValid(allowed, item.price_cents);
    if (item.promo_price_cents !== null && item.promo_price_cents !== undefined && Number(item.promo_price_cents) > 0) {
      addCentsIfValid(allowed, item.promo_price_cents);
    }
    addCentsIfValid(allowed, item.effective_price_cents);
  }

  for (const tr of toolResults) {
    const res = tr?.result;
    if (!res || typeof res !== 'object') continue;

    const candidates = [
      res.price_cents,
      res.promo_price_cents,
      res.effective_price_cents,
      res.price_cents_snapshot,
      res.subtotal_cents,
      res.total_cents,
      res.cash_tendered_cents,
      res.change_due_cents,
      res.appointment?.price_cents_snapshot,
      res.order?.subtotal_cents,
      res.order?.total_cents,
      res.order?.cash_tendered_cents,
      res.order?.change_due_cents,
      res.item?.price_cents,
      res.item?.promo_price_cents,
      res.item?.effective_price_cents,
      res.details?.totalCents,
      res.details?.requiredCashCents,
    ];
    for (const c of candidates) {
      addCentsIfValid(allowed, c);
    }

    addWhitelistArray(allowed, res.allowedWhitelistCents);
    addWhitelistArray(allowed, res.details?.allowedWhitelistCents);
    addWhitelistArray(allowed, res.payment_preview?.allowedWhitelistCents);

    addItemListCents(allowed, res.items);
    addItemListCents(allowed, res.order?.items);
    addItemListCents(allowed, res.details?.itemsSnapshot);

    addSplitListCents(allowed, res.splits);
    addSplitListCents(allowed, res.order?.payment_splits);
    addSplitListCents(allowed, res.payment_preview?.splits);
  }

  return allowed;
}

/**
 * Detects whether text asserts a completed booking or order confirmation.
 * @param {string} text
 * @returns {{ claimed: boolean, kind: 'booking' | 'order' | 'generic' | null }}
 */
function detectConfirmationClaim(text) {
  const cleaned = String(text || '').replace(QUESTION_CLAUSE_RE, ' ');

  for (const re of BOOKING_CONFIRM_CLAIM_RES) {
    if (re.test(cleaned)) {
      return { claimed: true, kind: 'booking' };
    }
  }
  for (const re of ORDER_CONFIRM_CLAIM_RES) {
    if (re.test(cleaned)) {
      return { claimed: true, kind: 'order' };
    }
  }
  for (const re of GENERIC_CONFIRM_CLAIM_RES) {
    if (re.test(cleaned)) {
      return { claimed: true, kind: 'generic' };
    }
  }

  return { claimed: false, kind: null };
}

/**
 * Programmatically builds an immutable receipt block from a persisted SQLite record.
 * Preserves all original baseline lines (`Código:`, `Cliente:`, `Itens:`, `Total:`, `Status:`)
 * while appending Doc 02 checkout details when present.
 * @param {{ type: 'appointment' | 'order', record: Record<string, any>, storefrontConfig?: Record<string, any> | null }} commit
 * @returns {string}
 */
function formatDeterministicReceipt(commit) {
  if (!commit || !commit.record) return '';

  if (commit.type === 'appointment') {
    const a = commit.record;
    return [
      '[COMPROVANTE OFICIAL DE AGENDAMENTO]',
      `Código: ${a.id}`,
      `Cliente: ${a.client_name}`,
      `Serviço: ${a.item_name_snapshot}`,
      `Data/Hora: ${formatFriendly(a.date_str, a.time_slot)}`,
      `Duração: ${a.duration_minutes_snapshot} min`,
      `Valor: ${formatPriceCents(a.price_cents_snapshot)}`,
      `Status: ${a.status}`,
    ].join('\n');
  }

  if (commit.type === 'order') {
    const o = commit.record;
    const itemLines = (o.items || []).map(
      (it) =>
        `- ${it.qty}x ${it.name} (${formatPriceCents(it.price_cents)}) = ${formatPriceCents(it.subtotal_cents ?? it.price_cents * it.qty)}`
    );

    const lines = [
      '[COMPROVANTE OFICIAL DE PEDIDO]',
      `Código: ${o.id}`,
      `Cliente: ${o.client_name}`,
    ];

    const originLabel = formatOriginLabel(o.origin);
    if (originLabel) {
      lines.push(`Origem: ${originLabel}`);
    }

    lines.push('Itens:');
    lines.push(...itemLines);

    if (o.subtotal_cents !== undefined && o.subtotal_cents !== null) {
      lines.push(`Subtotal dos Produtos: ${formatPriceCents(o.subtotal_cents)}`);
    }
    lines.push(`Total: ${formatPriceCents(o.total_cents)}`);

    const deliveryLabel = formatDeliveryLabel(o.delivery_type);
    const isDelivery = String(o.delivery_type || '').toUpperCase() === 'DELIVERY';
    if (deliveryLabel) {
      lines.push(`Modalidade: ${deliveryLabel}`);
    }
    if (isDelivery) {
      if (o.address) {
        lines.push(`Endereço: ${o.address}`);
      }
      lines.push('Taxa de entrega: A combinar com a loja');
    }

    const splits = Array.isArray(o.payment_splits) ? o.payment_splits : [];
    if (splits.length > 0) {
      lines.push(`Pagamento: ${formatSplitsLabel(splits)}`);
    } else if (o.payment_method) {
      lines.push(`Pagamento: ${formatLegacyPaymentMethod(o.payment_method)}`);
    }

    const hasChangeDue =
      o.change_due_cents !== null &&
      o.change_due_cents !== undefined &&
      Number(o.change_due_cents) > 0 &&
      o.cash_tendered_cents !== null &&
      o.cash_tendered_cents !== undefined;

    if (hasChangeDue) {
      lines.push(
        `Troco: Para ${formatPriceCents(o.cash_tendered_cents)} -> levar ${formatPriceCents(o.change_due_cents)}`
      );
      if (isDelivery) {
        lines.push(
          '*(Troco calculado sobre o valor dos produtos; eventual taxa de entrega é combinada à parte).*'
        );
      }
    }

    const hasPixPayment =
      splits.some((s) => String(s?.method || '').toUpperCase() === 'PIX') ||
      String(o.payment_method || '').toUpperCase() === 'PIX';
    const pixKey =
      commit.storefrontConfig?.pix_key || o.checkout_metadata?.pixKey || null;
    const pixKeyType =
      commit.storefrontConfig?.pix_key_type || o.checkout_metadata?.pixKeyType || null;
    const rawPixHolderName =
      commit.storefrontConfig?.pix_holder_name || o.checkout_metadata?.pixHolderName || null;
    const pixHolderName =
      rawPixHolderName && String(rawPixHolderName).trim()
        ? String(rawPixHolderName).trim()
        : null;
    if (hasPixPayment && pixKey) {
      lines.push(
        `Chave Pix da loja: ${pixKey}${pixKeyType ? ` (${pixKeyType})` : ''}`
      );
      if (pixHolderName) {
        lines.push(`Favorecido / Titular Pix: ${pixHolderName}`);
      }
    }

    if (o.notes) {
      lines.push(`Observações: ${o.notes}`);
    }

    lines.push(`Status: ${o.status}`);

    if (o.after_hours_flag === true || Number(o.after_hours_flag) === 1) {
      lines.push(
        `Aviso de Horário: Nossa loja física está fechada no momento. Seu pedido foi registrado e será atendido pela equipe a partir de ${o.next_open_label || 'nosso próximo expediente'}.`
      );
    }

    return lines.join('\n');
  }

  return '';
}

/**
 * Elo 3 post-LLM guard (< 2ms):
 * 1. Blocks phantom booking/order confirmations without a persisted SQLite COMMIT.
 * 2. Intercepts hallucinated `R$` monetary values against authoritative SQLite prices & checkout splits.
 * 3. Appends an immutable deterministic receipt for every committed transaction.
 */
class AtomicOutputGuard {
  /**
   * @param {{
   *   phantomFallbackText?: string,
   *   priceFallbackText?: string
   * }} [options]
   */
  constructor(options = {}) {
    this.phantomFallbackText =
      options.phantomFallbackText ||
      'Ainda não concluí o registro no sistema. Para confirmar, por favor me confirme os dados finais para que eu finalize agora.';
    this.priceFallbackText =
      options.priceFallbackText ||
      'Não consegui validar o valor exato informado. Por favor, consulte novamente os valores oficiais do nosso catálogo.';
    this.wrongFlowFallbackText =
      options.wrongFlowFallbackText ||
      'Ops! Produtos seguem pelo fluxo de pedidos e serviços seguem pelo fluxo de agendamentos. Pode me confirmar qual item você deseja para eu seguir pelo caminho correto?';
    this.mixedFlowFallbackText =
      options.mixedFlowFallbackText ||
      'Para evitar qualquer erro, precisamos confirmar um por vez! Você prefere confirmar primeiro o agendamento do serviço ou o pedido do produto?';
    this.handoffFallbackText =
      options.handoffFallbackText ||
      'Não consegui transferir automaticamente para nossa equipe agora. Se quiser falar com uma pessoa, envie "atendimento humano" que nossa equipe pode ajudar.';
  }

  /**
   * Validates LLM output text against authoritative catalog prices and turn commits.
   * @param {{
   *   text: string,
   *   catalogItems?: Array<Record<string, any>>,
   *   toolResults?: Array<Record<string, any>>,
   *   committedTransactions?: Array<{ type: 'appointment' | 'order', toolName: string, record: Record<string, any>, storefrontConfig?: Record<string, any> | null }>,
   *   hasHumanHandoff?: boolean,
   *   enforceHandoffBlock?: boolean
   * }} params
   */
  validate({
    text,
    catalogItems = [],
    toolResults = [],
    committedTransactions = [],
    hasHumanHandoff = false,
    enforceHandoffBlock = false,
  }) {
    const startNs = process.hrtime.bigint();
    let rawText = String(text || '').trim();
    if (
      committedTransactions.length > 0 &&
      /(passando por uma r[aá]pida instabilidade|instabilidade na nossa intelig[eê]ncia)/i.test(
        rawText
      )
    ) {
      const hasOrder = committedTransactions.some((c) => c.type === 'order');
      const hasAppt = committedTransactions.some((c) => c.type === 'appointment');
      rawText =
        hasOrder && hasAppt
          ? 'Perfeito! Sua solicitação foi confirmada com sucesso.'
          : hasOrder
            ? 'Perfeito! Seu pedido foi confirmado com sucesso.'
            : 'Perfeito! Seu agendamento foi confirmado com sucesso.';
    }
    const receipts = committedTransactions
      .map((c) => formatDeterministicReceipt(c))
      .filter(Boolean);

    // 1. Cross-Flow & Mixed-Flow Lock (never book a PRODUCT, order a SERVICE, or mix both in 1 turn)
    const hasMixedFlowBlock = toolResults.some(
      (tr) => tr?.result?.code === 'MIXED_COMMIT_BLOCKED'
    );
    const hasBothCommitTypes =
      committedTransactions.some((c) => c.type === 'appointment') &&
      committedTransactions.some((c) => c.type === 'order');
    const claim = detectConfirmationClaim(rawText);

    if (
      hasBothCommitTypes ||
      (hasMixedFlowBlock && committedTransactions.length === 0 && claim.claimed)
    ) {
      const latencyMs = Number(process.hrtime.bigint() - startNs) / 1e6;
      return {
        ok: false,
        blocked: true,
        reason: 'MIXED_FLOW_BLOCKED',
        claimKind: claim.kind,
        text: this.mixedFlowFallbackText,
        originalText: rawText,
        receipts: [],
        mismatches: [],
        allowedCents: [],
        latencyMs,
      };
    }

    const unresolvedWrongFlow = toolResults.find(
      (tr) =>
        (tr?.result?.code === 'WRONG_FLOW_USE_CREATE_ORDER' ||
          tr?.result?.code === 'WRONG_FLOW_USE_BOOK_SERVICE') &&
        committedTransactions.length === 0
    );
    const hasServices = catalogItems.some(
      (it) => String(it?.item_type || it?.type || '').toUpperCase() === 'SERVICE'
    );
    const hasProducts = catalogItems.some(
      (it) => String(it?.item_type || it?.type || '').toUpperCase() === 'PRODUCT'
    );

    if (
      (unresolvedWrongFlow && claim.claimed) ||
      (unresolvedWrongFlow?.result?.code === 'WRONG_FLOW_USE_CREATE_ORDER' &&
        /\b(agendad[oa]|hor[aá]rio\s+marcad[oa]|agenda\s+confirmada)\b/i.test(rawText)) ||
      (unresolvedWrongFlow?.result?.code === 'WRONG_FLOW_USE_BOOK_SERVICE' &&
        /\b(pedido\s+anotad[oa]|pedido\s+confirmad[oa]|compra\s+confirmada)\b/i.test(rawText)) ||
      (!hasServices && hasProducts && claim.claimed && claim.kind === 'booking') ||
      (hasServices && !hasProducts && claim.claimed && claim.kind === 'order')
    ) {
      const latencyMs = Number(process.hrtime.bigint() - startNs) / 1e6;
      return {
        ok: false,
        blocked: true,
        reason: 'WRONG_FLOW_BLOCKED',
        claimKind: claim.kind,
        text: this.wrongFlowFallbackText,
        originalText: rawText,
        receipts: [],
        mismatches: [],
        allowedCents: [],
        latencyMs,
      };
    }

    // 2. Confirmation Lock (End of Phantom Confirmation Bug)
    if (claim.claimed) {
      const hasMatchingCommit =
        claim.kind === 'booking'
          ? committedTransactions.some((c) => c.type === 'appointment')
          : claim.kind === 'order'
            ? committedTransactions.some((c) => c.type === 'order')
            : committedTransactions.length > 0;

      if (!hasMatchingCommit) {
        const latencyMs = Number(process.hrtime.bigint() - startNs) / 1e6;
        return {
          ok: false,
          blocked: true,
          reason: 'PHANTOM_CONFIRMATION',
          claimKind: claim.kind,
          text: this.phantomFallbackText,
          originalText: rawText,
          receipts: [],
          latencyMs,
        };
      }
    }

    // 3. Price Lock (R$ extraction vs authoritative SQLite catalog/tool/split cents)
    const mentionedPrices = extractBrlMentions(rawText);
    const allowedCents = collectAllowedCents(catalogItems, toolResults);
    if (mentionedPrices.length > 0 && allowedCents.size > 0) {
      const mismatches = mentionedPrices.filter((m) => !allowedCents.has(m.cents));
      if (mismatches.length > 0) {
        const latencyMs = Number(process.hrtime.bigint() - startNs) / 1e6;
        return {
          ok: false,
          blocked: true,
          reason: 'PRICE_HALLUCINATION',
          mismatches,
          allowedCents: Array.from(allowedCents),
          text: this.priceFallbackText,
          originalText: rawText,
          receipts,
          latencyMs,
        };
      }
    }

    // 3b. Phantom Human Handoff Claim Lock
    const claimedHumanHandoff = detectHumanHandoffClaim(rawText);
    if (enforceHandoffBlock === true && !hasHumanHandoff && claimedHumanHandoff) {
      const latencyMs = Number(process.hrtime.bigint() - startNs) / 1e6;
      return {
        ok: false,
        blocked: true,
        reason: 'PHANTOM_HANDOFF_CLAIM',
        text: this.handoffFallbackText,
        originalText: rawText,
        receipts: [],
        claimedHumanHandoff: true,
        latencyMs,
      };
    }

    // 4. Deterministic Receipt Attachment
    let finalText = rawText;
    if (receipts.length > 0) {
      const receiptBlock = receipts.join('\n\n');
      finalText = finalText ? `${finalText}\n\n${receiptBlock}` : receiptBlock;
    }

    const latencyMs = Number(process.hrtime.bigint() - startNs) / 1e6;
    return {
      ok: true,
      blocked: false,
      reason: null,
      text: finalText,
      receipts,
      claimedHumanHandoff,
      latencyMs,
    };
  }
}

AtomicOutputGuard.extractBrlMentions = extractBrlMentions;
AtomicOutputGuard.collectAllowedCents = collectAllowedCents;
AtomicOutputGuard.detectConfirmationClaim = detectConfirmationClaim;
AtomicOutputGuard.detectHumanHandoffClaim = detectHumanHandoffClaim;
AtomicOutputGuard.formatDeterministicReceipt = formatDeterministicReceipt;

module.exports = {
  AtomicOutputGuard,
  extractBrlMentions,
  collectAllowedCents,
  detectConfirmationClaim,
  detectHumanHandoffClaim,
  formatDeterministicReceipt,
};
