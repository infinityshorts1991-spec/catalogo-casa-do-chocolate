'use strict';

const { DomainError, formatPriceCents } = require('./RegionalNormalizer');

const VALID_PAYMENT_METHODS = new Set([
  'CASH',
  'PIX',
  'DEBIT_CARD',
  'CREDIT_CARD',
]);

const METHOD_ALIASES = Object.freeze({
  CASH: 'CASH',
  DINHEIRO: 'CASH',
  ESPECIE: 'CASH',
  PIX: 'PIX',
  DEBIT_CARD: 'DEBIT_CARD',
  DEBIT: 'DEBIT_CARD',
  DEBITO: 'DEBIT_CARD',
  CARTAO_DEBITO: 'DEBIT_CARD',
  CREDIT_CARD: 'CREDIT_CARD',
  CREDIT: 'CREDIT_CARD',
  CREDITO: 'CREDIT_CARD',
  CARTAO_CREDITO: 'CREDIT_CARD',
});

/**
 * Strictly parses an integer within safe JS bounds, rejecting booleans, arrays, objects,
 * empty/whitespace strings, floats, NaN, Infinity, and numbers outside `Number.MAX_SAFE_INTEGER`.
 * @param {unknown} raw
 * @returns {number | null}
 */
function parseStrictSafeInt(raw) {
  if (raw === null || raw === undefined || typeof raw === 'boolean' || typeof raw === 'object') {
    return null;
  }
  if (typeof raw === 'string' && raw.trim() === '') {
    return null;
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) {
    return null;
  }
  return n;
}

/**
 * Normalizes a payment method string into its canonical code or returns null.
 * @param {unknown} raw
 * @returns {'CASH' | 'PIX' | 'DEBIT_CARD' | 'CREDIT_CARD' | null}
 */
function normalizePaymentMethod(raw) {
  if (raw === null || raw === undefined) return null;
  const cleaned = String(raw)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '_');
  return METHOD_ALIASES[cleaned] || null;
}

/**
 * Formats a single computed split into human-readable PT-BR or ASCII text.
 * @param {Record<string, any>} split
 * @param {{ ascii?: boolean }} [options]
 * @returns {string}
 */
function formatSplitText(split, options = {}) {
  const ascii = Boolean(options.ascii);
  const method = String(split?.method || '').toUpperCase();
  const amount = formatPriceCents(split?.amount_cents ?? 0);

  if (method === 'CASH') {
    const label = ascii ? 'Dinheiro' : 'Dinheiro';
    const changeDue = Number(split.change_due_cents ?? 0);
    if (changeDue > 0 && split.cash_tendered_cents != null) {
      return `${label} (${amount}, troco para ${formatPriceCents(split.cash_tendered_cents)} -> levar ${formatPriceCents(changeDue)})`;
    }
    return `${label} (${amount}, sem troco)`;
  }

  if (method === 'PIX') {
    return `Pix (${amount})`;
  }

  if (method === 'DEBIT_CARD') {
    const label = ascii ? 'Cartao de Debito' : 'Cartão de Débito';
    return `${label} (${amount})`;
  }

  if (method === 'CREDIT_CARD') {
    const label = ascii ? 'Cartao de Credito' : 'Cartão de Crédito';
    const inst = Number(split.installments ?? 1);
    if (inst <= 1) {
      return `${label} 1x (${amount})`;
    }
    const baseVal = Number(split.installment_value_cents ?? Math.floor(Number(split.amount_cents || 0) / inst));
    const firstVal = Number(
      split.first_installment_cents ??
        Number(split.amount_cents || 0) - baseVal * (inst - 1)
    );
    if (firstVal === baseVal) {
      return `${label} ${inst}x de ${formatPriceCents(baseVal)} (${amount})`;
    }
    return `${label} ${inst}x (1x ${formatPriceCents(firstVal)} + ${inst - 1}x ${formatPriceCents(baseVal)}, total ${amount})`;
  }

  return `${method} (${amount})`;
}

/**
 * Formats computed split summary aligned with Doc 02 Section 2.2.
 * @param {Array<Record<string, any>>} splits
 * @returns {string}
 */
function formatCanonicalSummary(splits) {
  if (!Array.isArray(splits) || splits.length === 0) return '';
  const parts = splits.map((s) => {
    const amt = formatPriceCents(s.amount_cents);
    if (s.method === 'CASH') {
      if (Number(s.change_due_cents ?? 0) > 0 && s.cash_tendered_cents != null) {
        return `CASH (${amt}, troco para ${formatPriceCents(s.cash_tendered_cents)} -> levar ${formatPriceCents(s.change_due_cents)})`;
      }
      return `CASH (${amt})`;
    }
    if (s.method === 'CREDIT_CARD') {
      const inst = Number(s.installments ?? 1);
      if (inst > 1) {
        if (s.first_installment_cents === s.installment_value_cents) {
          return `CREDIT_CARD ${inst}x de ${formatPriceCents(s.installment_value_cents)} (${amt})`;
        }
        return `CREDIT_CARD ${inst}x (1x ${formatPriceCents(s.first_installment_cents)} + ${inst - 1}x ${formatPriceCents(s.installment_value_cents)}, ${amt})`;
      }
      return `CREDIT_CARD 1x (${amt})`;
    }
    return `${s.method} (${amt})`;
  });

  if (splits.length > 1) {
    return `HYBRID: ${parts.join(' + ')}`;
  }
  return parts[0];
}

/**
 * Formats an array of splits for customer receipts or ASCII PDFs.
 * @param {Array<Record<string, any>>} splits
 * @param {{ ascii?: boolean }} [options]
 * @returns {string}
 */
function formatSplitsLabel(splits, options = {}) {
  if (!Array.isArray(splits) || splits.length === 0) return '';
  const ascii = Boolean(options.ascii);
  const parts = splits.map((s) => formatSplitText(s, { ascii }));
  if (splits.length > 1) {
    return `${ascii ? 'Hibrido' : 'Híbrido'}: ${parts.join(' + ')}`;
  }
  return parts[0];
}

/**
 * Pure deterministic integer-cents payment engine (Doc 02 Section 2).
 * Supports CASH, PIX, DEBIT_CARD, CREDIT_CARD (exact cent installments),
 * and hybrid split combinations with 'REMAINDER' ergonomic shortcut.
 */
class PaymentCalculator {
  /**
   * Normalizes raw payment splits, resolving up to one `'REMAINDER'` / omitted amount.
   * @param {number} totalCents
   * @param {Array<Record<string, any>>} rawSplits
   * @returns {Array<Record<string, any>>}
   */
  normalizeSplits(totalCents, rawSplits) {
    const safeTotalCents = parseStrictSafeInt(totalCents);
    if (safeTotalCents === null || safeTotalCents < 0) {
      throw new DomainError(
        'INVALID_PAYMENT_SPLITS',
        `totalCents deve ser um inteiro seguro não-negativo, recebido: ${totalCents}.`,
        { totalCents },
        400
      );
    }

    if (!Array.isArray(rawSplits) || rawSplits.length === 0) {
      throw new DomainError(
        'INVALID_PAYMENT_SPLITS',
        'Informe ao menos uma forma de pagamento válida.',
        {},
        400
      );
    }

    let remainderIndex = -1;
    let knownSum = 0;
    const normalized = [];
    const seenMethods = new Set();

    for (let i = 0; i < rawSplits.length; i += 1) {
      const entry = rawSplits[i];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new DomainError(
          'INVALID_PAYMENT_SPLITS',
          'Entrada de pagamento inválida.',
          { index: i },
          400
        );
      }

      const method = normalizePaymentMethod(entry.method);
      if (!method || !VALID_PAYMENT_METHODS.has(method)) {
        throw new DomainError(
          'INVALID_PAYMENT_SPLITS',
          `Método de pagamento inválido: "${entry.method}". Aceitos: CASH, PIX, DEBIT_CARD, CREDIT_CARD.`,
          { index: i, method: entry.method },
          400
        );
      }

      if (seenMethods.has(method)) {
        throw new DomainError(
          'INVALID_PAYMENT_SPLITS',
          method === 'CASH'
            ? 'No máximo 1 pagamento em dinheiro (CASH) é permitido por pedido.'
            : `Método de pagamento duplicado no mesmo pedido: "${method}".`,
          { index: i, method },
          400
        );
      }
      seenMethods.add(method);

      const rawAmt =
        entry.amount_cents !== undefined ? entry.amount_cents : entry.amountCents;
      const isRemainder =
        rawAmt === null ||
        rawAmt === undefined ||
        (typeof rawAmt === 'string' && rawAmt.trim().toUpperCase() === 'REMAINDER');

      let amountCents = null;
      if (isRemainder) {
        if (remainderIndex !== -1) {
          throw new DomainError(
            'INVALID_PAYMENT_SPLITS',
            'Apenas 1 split de pagamento pode usar "REMAINDER" ou omitir amount_cents.',
            { index: i },
            400
          );
        }
        remainderIndex = i;
      } else {
        const parsed = parseStrictSafeInt(rawAmt);
        if (parsed === null || (safeTotalCents > 0 ? parsed <= 0 : parsed < 0)) {
          throw new DomainError(
            'INVALID_PAYMENT_SPLITS',
            `amount_cents inválido no split ${i}: ${rawAmt}.`,
            { index: i, amountCents: rawAmt },
            400
          );
        }
        if (!Number.isSafeInteger(knownSum + parsed)) {
          throw new DomainError(
            'INVALID_PAYMENT_SPLITS',
            `Soma dos valores de pagamento excede o limite numérico seguro.`,
            { index: i },
            400
          );
        }
        amountCents = parsed;
        knownSum += parsed;
      }

      const rawNeedsChange =
        entry.needs_change !== undefined ? entry.needs_change : entry.needsChange;
      const rawCashTendered =
        entry.cash_tendered_cents !== undefined
          ? entry.cash_tendered_cents
          : entry.cashTenderedCents;
      const rawInstallments = entry.installments;

      normalized.push({
        method,
        amount_cents: amountCents,
        needs_change: rawNeedsChange,
        cash_tendered_cents: rawCashTendered,
        installments: rawInstallments,
      });
    }

    if (remainderIndex !== -1) {
      const remainder = safeTotalCents - knownSum;
      if (safeTotalCents > 0 && remainder <= 0) {
        throw new DomainError(
          'PAYMENT_SUM_MISMATCH',
          'A soma dos pagamentos já atingiu ou excedeu o total do pedido, sem saldo restante válido.',
          {
            totalCents: safeTotalCents,
            sumSplitsCents: knownSum,
            diffCents: remainder,
          },
          400
        );
      }
      if (remainder < 0) {
        throw new DomainError(
          'PAYMENT_SUM_MISMATCH',
          'A soma dos pagamentos excede o total do pedido.',
          {
            totalCents: safeTotalCents,
            sumSplitsCents: knownSum,
            diffCents: remainder,
          },
          400
        );
      }
      normalized[remainderIndex].amount_cents = remainder;
    }

    return normalized;
  }

  /**
   * Validates and computes exact integer-cents splits, installments, change, and Elo 3 whitelist.
   * @param {number} totalCents
   * @param {Array<Record<string, any>>} rawSplits
   * @param {{ max_credit_installments?: number, maxCreditInstallments?: number }} [config={}]
   */
  compute(totalCents, rawSplits, config = {}) {
    const normalizedSplits = this.normalizeSplits(totalCents, rawSplits);

    const rawMaxInst =
      config?.max_credit_installments ?? config?.maxCreditInstallments ?? 1;
    const maxCreditInstallments =
      Number.isInteger(Number(rawMaxInst)) && Number(rawMaxInst) >= 1
        ? Number(rawMaxInst)
        : 1;

    const sumSplitsCents = normalizedSplits.reduce(
      (acc, s) => acc + s.amount_cents,
      0
    );
    if (sumSplitsCents !== totalCents) {
      throw new DomainError(
        'PAYMENT_SUM_MISMATCH',
        'A soma dos pagamentos não corresponde ao total do pedido.',
        {
          totalCents,
          sumSplitsCents,
          diffCents: totalCents - sumSplitsCents,
        },
        400
      );
    }

    const computedSplits = [];
    const whitelist = new Set([totalCents]);
    let cashCount = 0;
    let cashTenderedCents = null;
    let changeDueCents = null;
    let hasPix = false;

    for (let i = 0; i < normalizedSplits.length; i += 1) {
      const s = normalizedSplits[i];
      const amountCents = s.amount_cents;
      whitelist.add(amountCents);

      if (s.method === 'CASH') {
        cashCount += 1;
        if (cashCount > 1) {
          throw new DomainError(
            'INVALID_PAYMENT_SPLITS',
            'No máximo 1 pagamento em dinheiro (CASH) é permitido por pedido.',
            {},
            400
          );
        }
        if (s.installments !== undefined && s.installments !== null) {
          const cashInst = parseStrictSafeInt(s.installments);
          if (cashInst !== 1) {
            throw new DomainError(
              'INVALID_PAYMENT_SPLITS',
              'Pagamento em dinheiro (CASH) não aceita parcelamento.',
              { method: 'CASH', installments: s.installments },
              400
            );
          }
        }

        const hasTendered =
          s.cash_tendered_cents !== undefined &&
          s.cash_tendered_cents !== null &&
          s.cash_tendered_cents !== '';

        let tendered = amountCents;
        let needsChange = false;
        let changeDue = 0;

        if (hasTendered) {
          tendered = parseStrictSafeInt(s.cash_tendered_cents);
          if (tendered === null || tendered <= 0) {
            throw new DomainError(
              'INVALID_PAYMENT_SPLITS',
              `cash_tendered_cents deve ser um inteiro positivo seguro, recebido: ${s.cash_tendered_cents}.`,
              { cashTenderedCents: s.cash_tendered_cents },
              400
            );
          }
          if (tendered < amountCents) {
            throw new DomainError(
              'INSUFFICIENT_CASH_FOR_TOTAL',
              `Valor informado em dinheiro (${formatPriceCents(tendered)}) é menor que o valor a pagar em dinheiro (${formatPriceCents(amountCents)}).`,
              {
                cashTenderedCents: tendered,
                requiredCashCents: amountCents,
                shortfallCents: amountCents - tendered,
              },
              400
            );
          }
          changeDue = tendered - amountCents;
          needsChange =
            typeof s.needs_change === 'boolean' ? s.needs_change : changeDue > 0;
        } else if (s.needs_change === true) {
          throw new DomainError(
            'INVALID_PAYMENT_SPLITS',
            'Quando needs_change é true, cash_tendered_cents é obrigatório.',
            { method: 'CASH' },
            400
          );
        } else {
          needsChange = false;
          tendered = amountCents;
          changeDue = 0;
        }

        cashTenderedCents = tendered;
        changeDueCents = changeDue;
        whitelist.add(tendered);
        whitelist.add(changeDue);

        computedSplits.push({
          method: 'CASH',
          amount_cents: amountCents,
          needs_change: needsChange,
          cash_tendered_cents: tendered,
          change_due_cents: changeDue,
        });
        continue;
      }

      if (s.method === 'PIX') {
        if (
          (s.installments !== undefined && s.installments !== null && parseStrictSafeInt(s.installments) !== 1) ||
          (s.cash_tendered_cents !== undefined && s.cash_tendered_cents !== null)
        ) {
          throw new DomainError(
            'INVALID_PAYMENT_SPLITS',
            'Pagamento via PIX não aceita parcelamento nem troco.',
            { method: 'PIX' },
            400
          );
        }
        hasPix = true;
        computedSplits.push({
          method: 'PIX',
          amount_cents: amountCents,
        });
        continue;
      }

      if (s.method === 'DEBIT_CARD') {
        if (
          (s.installments !== undefined && s.installments !== null && parseStrictSafeInt(s.installments) !== 1) ||
          (s.cash_tendered_cents !== undefined && s.cash_tendered_cents !== null)
        ) {
          throw new DomainError(
            'INVALID_PAYMENT_SPLITS',
            'Pagamento em Cartão de Débito deve ser em 1x e não aceita troco.',
            { method: 'DEBIT_CARD' },
            400
          );
        }
        computedSplits.push({
          method: 'DEBIT_CARD',
          amount_cents: amountCents,
          installments: 1,
        });
        continue;
      }

      if (s.method === 'CREDIT_CARD') {
        if (s.cash_tendered_cents !== undefined && s.cash_tendered_cents !== null) {
          throw new DomainError(
            'INVALID_PAYMENT_SPLITS',
            'Pagamento em Cartão de Crédito não aceita troco em dinheiro.',
            { method: 'CREDIT_CARD' },
            400
          );
        }
        const installments =
          s.installments !== undefined && s.installments !== null
            ? parseStrictSafeInt(s.installments)
            : 1;
        if (installments === null || installments < 1) {
          throw new DomainError(
            'INVALID_PAYMENT_SPLITS',
            `Número de parcelas inválido: ${s.installments}.`,
            { method: 'CREDIT_CARD', installments: s.installments },
            400
          );
        }
        if (installments > maxCreditInstallments) {
          throw new DomainError(
            'INSTALLMENTS_EXCEED_LIMIT',
            `Parcelamento em ${installments}x excede o máximo permitido de ${maxCreditInstallments}x pela loja.`,
            {
              requested: installments,
              maxAllowed: maxCreditInstallments,
            },
            400
          );
        }

        const installmentValueCents = Math.floor(amountCents / installments);
        const firstInstallmentCents =
          amountCents - installmentValueCents * (installments - 1);

        whitelist.add(installmentValueCents);
        whitelist.add(firstInstallmentCents);

        computedSplits.push({
          method: 'CREDIT_CARD',
          amount_cents: amountCents,
          installments,
          installment_value_cents: installmentValueCents,
          first_installment_cents: firstInstallmentCents,
        });
      }
    }

    const paymentMethodCode =
      computedSplits.length > 1 ? 'HYBRID' : computedSplits[0].method;

    return {
      splits: computedSplits,
      paymentMethodSummary: formatCanonicalSummary(computedSplits),
      paymentMethodCode,
      cashTenderedCents,
      changeDueCents,
      allowedWhitelistCents: Array.from(whitelist),
      hasPix,
    };
  }

  static normalizeSplits(totalCents, rawSplits) {
    return new PaymentCalculator().normalizeSplits(totalCents, rawSplits);
  }

  static compute(totalCents, rawSplits, config = {}) {
    return new PaymentCalculator().compute(totalCents, rawSplits, config);
  }
}

PaymentCalculator.VALID_PAYMENT_METHODS = VALID_PAYMENT_METHODS;
PaymentCalculator.normalizePaymentMethod = normalizePaymentMethod;
PaymentCalculator.formatSplitsLabel = formatSplitsLabel;
PaymentCalculator.formatCanonicalSummary = formatCanonicalSummary;
PaymentCalculator.formatSplitText = formatSplitText;

module.exports = {
  PaymentCalculator,
  VALID_PAYMENT_METHODS,
  normalizePaymentMethod,
  formatSplitsLabel,
  formatCanonicalSummary,
  formatSplitText,
};
