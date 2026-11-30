'use strict';

const { addDays, nowSP } = require('./RegionalNormalizer');
const { resolveWorkingWindow } = require('./BookingService');

/**
 * Builds the standardized non-blocking after-hours notice (Doc 02 Section 3.3).
 * @param {string} nextOpenLabel
 * @returns {string}
 */
function buildWarningText(nextOpenLabel) {
  const label = nextOpenLabel || 'nosso próximo expediente';
  return `Nossa loja física está fechada no momento. Seu pedido foi registrado normalmente e será atendido pela nossa equipe a partir de ${label}.`;
}

/**
 * Finds the next opening window scanning up to 7 civil days in America/Sao_Paulo.
 * @param {Record<string, any> | null} partner
 * @param {{ dateStr: string, hh: number, mm: number }} current
 * @param {{ skipToday?: boolean }} [options]
 * @returns {string}
 */
function findNextOpenLabel(partner, current, options = {}) {
  const skipToday = Boolean(options.skipToday);
  const nowMin = current.hh * 60 + current.mm;

  for (let offset = 0; offset <= 7; offset += 1) {
    if (offset === 0 && skipToday) continue;
    const targetDate = addDays(current.dateStr, offset);
    const win = resolveWorkingWindow(partner, targetDate);
    if (!win || !win.open) continue;

    if (offset === 0) {
      if (nowMin < win.startMin) {
        return `hoje a partir das ${win.start}`;
      }
      continue;
    }

    if (offset === 1) {
      return `amanhã (${win.weekday}) a partir das ${win.start}`;
    }

    return `${win.weekday} a partir das ${win.start}`;
  }

  return 'o próximo dia útil';
}

/**
 * Unified store opening-hours evaluator in America/Sao_Paulo (Doc 02 Section 3.3).
 * Combines `storefront_configs.manual_closed_override` with `partner.working_hours`
 * (`weekly` array or legacy `{ days, startTime, endTime }`).
 * Invariant: NEVER blocks 24/7 operation of storefront, AgentEngine, or OrderService.
 */
class StoreHoursService {
  /**
   * @param {{ nowFn?: () => Date }} [options]
   */
  constructor(options = {}) {
    this.nowFn = typeof options.nowFn === 'function' ? options.nowFn : null;
  }

  /**
   * Evaluates current open/closed status for a partner in America/Sao_Paulo.
   * @param {Record<string, any> | null} partner
   * @param {Record<string, any> | null} [storefrontConfig=null]
   * @param {Date | number | null} [referenceDate=null]
   */
  evaluateNow(partner, storefrontConfig = null, referenceDate = null) {
    const ref =
      referenceDate instanceof Date
        ? referenceDate
        : referenceDate != null
          ? new Date(referenceDate)
          : this.nowFn
            ? this.nowFn()
            : new Date();

    const current = nowSP(ref);
    const nowMin = current.hh * 60 + current.mm;
    const evaluatedAt = `${current.dateStr} ${current.timeSlot}`;

    // Priority 1: Manual holiday/pause override (never blocks 24h ordering)
    if (Number(storefrontConfig?.manual_closed_override ?? 0) === 1) {
      const manualReason = storefrontConfig?.manual_closed_reason
        ? String(storefrontConfig.manual_closed_reason).trim()
        : null;
      const nextOpenLabel = findNextOpenLabel(partner, current, { skipToday: true });
      return {
        isOpen: false,
        reason: 'MANUAL_OVERRIDE',
        manualReason,
        closesAt: null,
        nextOpenLabel,
        warningText: buildWarningText(nextOpenLabel),
        evaluatedAt,
      };
    }

    // Priority 2: Configured working_hours (weekly or legacy)
    const win = resolveWorkingWindow(partner, current.dateStr);
    if (win.open && nowMin >= win.startMin && nowMin < win.endMin) {
      return {
        isOpen: true,
        reason: 'OPEN',
        manualReason: null,
        closesAt: win.end,
        nextOpenLabel: null,
        warningText: null,
        evaluatedAt,
      };
    }

    const reason = !win.open
      ? 'CLOSED_DAY'
      : nowMin < win.startMin
        ? 'BEFORE_OPEN'
        : 'AFTER_CLOSE';
    const nextOpenLabel = findNextOpenLabel(partner, current, {
      skipToday: !win.open || nowMin >= win.startMin,
    });

    return {
      isOpen: false,
      reason,
      manualReason: null,
      closesAt: null,
      nextOpenLabel,
      warningText: buildWarningText(nextOpenLabel),
      evaluatedAt,
    };
  }

  static evaluateNow(partner, storefrontConfig = null, referenceDate = null) {
    return new StoreHoursService().evaluateNow(
      partner,
      storefrontConfig,
      referenceDate
    );
  }
}

StoreHoursService.buildWarningText = buildWarningText;
StoreHoursService.findNextOpenLabel = findNextOpenLabel;

module.exports = {
  StoreHoursService,
  buildWarningText,
  findNextOpenLabel,
};
