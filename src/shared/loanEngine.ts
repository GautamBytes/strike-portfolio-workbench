import {
  SATS_PER_BTC,
  computeLtvBps,
  formatBtcFromSats,
  formatLtvBps,
  formatUsdFromCents,
  satsToUsdCents,
  usdCentsToSatsCeil,
} from './format.js';
import type {
  LoanPolicyRules,
  LoanScenarioStatus,
  LoanStepOutcome,
  LoanStressReplay,
  LoanTimelineEventInput,
  LoanTimelineStep,
} from './types.js';

export const STANDARD_LOAN_POLICY: LoanPolicyRules = {
  productType: 'STANDARD',
  label: 'Standard Bitcoin-Backed Term Loan',
  maxInitialLtvBps: 5000, // 50.00%
  warningLtvBps: 6500, // 65.00%
  marginCallLtvBps: 7000, // 70.00%
  marginCallCureTargetLtvBps: 6500, // recover to <= 65.00%
  marginCallCureHours: 72, // 72 hours
  liquidationLtvBps: 8500, // 85.00% immediate partial liquidation
  missedPaymentGraceDays: 10,
};

export const VOLATILITY_PROOF_LOAN_POLICY: LoanPolicyRules = {
  productType: 'VOLATILITY_PROOF',
  label: 'Volatility-Proof Term Loan',
  maxInitialLtvBps: 4000, // 40.00%
  warningLtvBps: null,
  marginCallLtvBps: null,
  marginCallCureTargetLtvBps: null,
  marginCallCureHours: null,
  liquidationLtvBps: null,
  missedPaymentGraceDays: 10, // strict 10-day grace period before partial collateral liquidation
};

/**
 * Default deterministic replay timeline comparing Standard (50% initial LTV) and
 * Volatility-Proof (40% initial LTV) across identical dated price and payment events:
 * 1. Day 0: Origination at $100,000/BTC (2.0 BTC collateral -> $100k Standard / $80k Volatility-Proof)
 * 2. Day 5: -30% BTC price shock ($70,000/BTC) -> Standard hits 71.43% MARGIN CALL (72h window); VP stays ACTIVE
 * 3. Day 6 (+24h): Partial principal repayment ($10,000) -> Standard drops to 64.29% (<=65%) and resolves margin call
 * 4. Day 15: Monthly interest payment missed ($950 due) -> enters 10-day grace period
 * 5. Day 25 (+10 days exact): End of 10-day grace boundary (still within grace at exact 10d0h0m)
 * 6. Day 25 + 1 minute: Grace period expired -> triggers partial collateral liquidation for overdue payment
 */
export const DEFAULT_LOAN_TIMELINE_EVENTS: LoanTimelineEventInput[] = [
  {
    id: 'evt_day0_origination',
    day: 0,
    timestampIso: '2026-12-01T12:00:00Z',
    type: 'ORIGINATION',
    label: 'Day 0 — Loan Origination (BTC $100,000)',
    btcUsdCents: 10_000_000,
  },
  {
    id: 'evt_day5_price_shock',
    day: 5,
    timestampIso: '2026-12-06T12:00:00Z',
    type: 'PRICE_CHANGE',
    label: 'Day 5 — 30% BTC Price Drop (BTC $70,000)',
    btcUsdCents: 7_000_000,
  },
  {
    id: 'evt_day6_partial_repay',
    day: 6,
    timestampIso: '2026-12-07T12:00:00Z',
    type: 'PARTIAL_REPAYMENT',
    label: 'Day 6 — Partial Principal Repayment ($10,000)',
    btcUsdCents: 7_000_000,
    repaymentUsdCents: 1_000_000,
  },
  {
    id: 'evt_day15_missed_payment',
    day: 15,
    timestampIso: '2026-12-16T12:00:00Z',
    type: 'MISSED_PAYMENT',
    label: 'Day 15 — Monthly Payment Missed ($950 due)',
    btcUsdCents: 7_000_000,
    paymentDueUsdCents: 95_000,
  },
  {
    id: 'evt_day25_grace_exact',
    day: 25,
    timestampIso: '2026-12-26T12:00:00Z',
    type: 'TIME_ELAPSED',
    label: 'Day 25 (12:00 UTC) — Exact 10-Day Grace Boundary',
    btcUsdCents: 7_000_000,
  },
  {
    id: 'evt_day25_grace_expired',
    day: 25,
    timestampIso: '2026-12-26T12:01:00Z',
    type: 'TIME_ELAPSED',
    label: 'Day 25 (12:01 UTC) — Past 10-Day Grace Period',
    btcUsdCents: 7_000_000,
  },
];

interface MutableLoanState {
  collateralSats: number;
  principalUsdCents: number;
  overduePaymentUsdCents: number;
  status: LoanScenarioStatus;
  marginCallDeadlineIso: string | null;
  graceDeadlineIso: string | null;
}

function stepSingleLoan(
  policy: LoanPolicyRules,
  state: MutableLoanState,
  event: LoanTimelineEventInput
): LoanStepOutcome {
  let liquidatedSatsThisStep = 0;
  let ruleApplied = 'Policy evaluation';
  let explanation = '';

  const nowMs = Date.parse(event.timestampIso);

  // Compare principal and collateral at full precision. Even the collateral's
  // sub-cent remainder matters when the price is close to a threshold.
  const gap = (thresholdBps: number) =>
    BigInt(state.principalUsdCents) * 10_000n * BigInt(SATS_PER_BTC)
    - BigInt(thresholdBps) * BigInt(state.collateralSats) * BigInt(event.btcUsdCents);

  if (event.type === 'ORIGINATION') {
    const colUsd = satsToUsdCents(state.collateralSats, event.btcUsdCents);
    const ltvBps = computeLtvBps(state.principalUsdCents, colUsd);
    if (gap(policy.maxInitialLtvBps) > 0n) {
      throw new Error(
        `Origination LTV ${formatLtvBps(ltvBps)} exceeds ${policy.label} max initial LTV ${formatLtvBps(policy.maxInitialLtvBps)}.`
      );
    }
    state.status = 'ACTIVE';
    ruleApplied = `Max initial LTV ≤ ${formatLtvBps(policy.maxInitialLtvBps)}`;
    explanation = `Originated ${formatUsdFromCents(state.principalUsdCents)} principal against ${formatBtcFromSats(state.collateralSats)} (${formatUsdFromCents(colUsd)}) at ${formatLtvBps(ltvBps)} LTV.`;
    return {
      productType: policy.productType,
      status: state.status,
      collateralSats: state.collateralSats,
      collateralUsdCents: colUsd,
      principalUsdCents: state.principalUsdCents,
      overduePaymentUsdCents: state.overduePaymentUsdCents,
      ltvBps,
      marginCallDeadlineIso: state.marginCallDeadlineIso,
      graceDeadlineIso: state.graceDeadlineIso,
      liquidatedSatsThisStep,
      ruleApplied,
      explanation,
    };
  }

  // Apply repayment first if present
  if (event.type === 'PARTIAL_REPAYMENT' && event.repaymentUsdCents && event.repaymentUsdCents > 0) {
    let remaining = event.repaymentUsdCents;
    if (state.overduePaymentUsdCents > 0) {
      const towardOverdue = Math.min(remaining, state.overduePaymentUsdCents);
      state.overduePaymentUsdCents -= towardOverdue;
      remaining -= towardOverdue;
      if (state.overduePaymentUsdCents === 0) {
        state.graceDeadlineIso = null;
      }
    }
    if (remaining > 0) {
      state.principalUsdCents = Math.max(0, state.principalUsdCents - remaining);
    }
  }

  // Apply missed payment event
  if (event.type === 'MISSED_PAYMENT' && event.paymentDueUsdCents && event.paymentDueUsdCents > 0) {
    state.overduePaymentUsdCents += event.paymentDueUsdCents;
    if (!state.graceDeadlineIso) {
      const graceEndMs = nowMs + policy.missedPaymentGraceDays * 24 * 60 * 60 * 1000;
      state.graceDeadlineIso = new Date(graceEndMs).toISOString();
    }
  }

  let colUsd = satsToUsdCents(state.collateralSats, event.btcUsdCents);
  let ltvBps = computeLtvBps(state.principalUsdCents, colUsd);

  // 1. Check Standard Price-Triggered Rules (Volatility-Proof has NO price-triggered margin calls or liquidations)
  if (
    policy.liquidationLtvBps !== null &&
    policy.marginCallLtvBps !== null &&
    policy.marginCallCureTargetLtvBps !== null &&
    policy.warningLtvBps !== null &&
    policy.marginCallCureHours !== null
  ) {
    // Immediate partial liquidation at >= 85% LTV (sells just enough collateral to restore LTV to 65%)
    if (gap(policy.liquidationLtvBps) >= 0n) {
      // Solve: (principal - soldUsd) / (colUsd - soldUsd) = 0.65 => soldUsd = (principal - 0.65 * colUsd) / 0.35
      const targetNumerator = gap(policy.marginCallCureTargetLtvBps);
      const denom = BigInt(10000 - policy.marginCallCureTargetLtvBps) * BigInt(SATS_PER_BTC);
      const sellUsdCents = targetNumerator > 0n ? Number((targetNumerator + denom - 1n) / denom) : 0;
      const sellSats = Math.min(state.collateralSats, usdCentsToSatsCeil(sellUsdCents, event.btcUsdCents));
      const realizedUsd = satsToUsdCents(sellSats, event.btcUsdCents);
      state.collateralSats -= sellSats;
      state.principalUsdCents = Math.max(0, state.principalUsdCents - realizedUsd);
      state.marginCallDeadlineIso = null;
      liquidatedSatsThisStep = sellSats;
      colUsd = satsToUsdCents(state.collateralSats, event.btcUsdCents);
      ltvBps = computeLtvBps(state.principalUsdCents, colUsd);
      state.status = 'PARTIAL_LIQUIDATION_LTV_85';
      ruleApplied = `Standard ≥ ${formatLtvBps(policy.liquidationLtvBps)} immediate partial liquidation`;
      explanation = `LTV breached ${formatLtvBps(policy.liquidationLtvBps)} at BTC ${formatUsdFromCents(event.btcUsdCents)}. Immediately liquidated ${formatBtcFromSats(sellSats)} (${formatUsdFromCents(realizedUsd)}) to bring LTV back to ${formatLtvBps(ltvBps)}.`;
      return {
        productType: policy.productType,
        status: state.status,
        collateralSats: state.collateralSats,
        collateralUsdCents: colUsd,
        principalUsdCents: state.principalUsdCents,
        overduePaymentUsdCents: state.overduePaymentUsdCents,
        ltvBps,
        marginCallDeadlineIso: state.marginCallDeadlineIso,
        graceDeadlineIso: state.graceDeadlineIso,
        liquidatedSatsThisStep,
        ruleApplied,
        explanation,
      };
    }

    // Check existing Margin Call expiration (> 72h elapsed while LTV > 65%)
    if (state.marginCallDeadlineIso) {
      const deadlineMs = Date.parse(state.marginCallDeadlineIso);
      if (gap(policy.marginCallCureTargetLtvBps) <= 0n) {
        state.marginCallDeadlineIso = null;
        state.status = state.overduePaymentUsdCents > 0 ? 'PAYMENT_OVERDUE_GRACE' : 'ACTIVE';
        ruleApplied = `Margin call cured (LTV ≤ ${formatLtvBps(policy.marginCallCureTargetLtvBps)} within ${policy.marginCallCureHours}h)`;
        explanation = `Principal is ${formatUsdFromCents(state.principalUsdCents)}, with LTV at ${formatLtvBps(ltvBps)} (≤ ${formatLtvBps(policy.marginCallCureTargetLtvBps)}). Margin call resolved.`;
      } else if (nowMs > deadlineMs) {
        // Uncured past 72h -> partial liquidation back to 65%
        const targetNumerator = gap(policy.marginCallCureTargetLtvBps);
        const denom = BigInt(10000 - policy.marginCallCureTargetLtvBps) * BigInt(SATS_PER_BTC);
        const sellUsdCents = targetNumerator > 0n ? Number((targetNumerator + denom - 1n) / denom) : 0;
        const sellSats = Math.min(state.collateralSats, usdCentsToSatsCeil(sellUsdCents, event.btcUsdCents));
        const realizedUsd = satsToUsdCents(sellSats, event.btcUsdCents);
        state.collateralSats -= sellSats;
        state.principalUsdCents = Math.max(0, state.principalUsdCents - realizedUsd);
        state.marginCallDeadlineIso = null;
        liquidatedSatsThisStep = sellSats;
        colUsd = satsToUsdCents(state.collateralSats, event.btcUsdCents);
        ltvBps = computeLtvBps(state.principalUsdCents, colUsd);
        state.status = 'PARTIAL_LIQUIDATION_MARGIN_EXPIRED';
        ruleApplied = `Standard ${policy.marginCallCureHours}h margin call window expired`;
        explanation = `LTV remained above ${formatLtvBps(policy.marginCallCureTargetLtvBps)} past the 72h deadline. Partially liquidated ${formatBtcFromSats(sellSats)} (${formatUsdFromCents(realizedUsd)}) to restore ${formatLtvBps(ltvBps)} LTV.`;
        return {
          productType: policy.productType,
          status: state.status,
          collateralSats: state.collateralSats,
          collateralUsdCents: colUsd,
          principalUsdCents: state.principalUsdCents,
          overduePaymentUsdCents: state.overduePaymentUsdCents,
          ltvBps,
          marginCallDeadlineIso: state.marginCallDeadlineIso,
          graceDeadlineIso: state.graceDeadlineIso,
          liquidatedSatsThisStep,
          ruleApplied,
          explanation,
        };
      } else {
        state.status = 'MARGIN_CALL_70';
        ruleApplied = `Margin call active — must cure to ≤ ${formatLtvBps(policy.marginCallCureTargetLtvBps)} before ${state.marginCallDeadlineIso.slice(0, 16).replace('T', ' ')} UTC`;
        explanation = `LTV is ${formatLtvBps(ltvBps)} (still above ${formatLtvBps(policy.marginCallCureTargetLtvBps)} cure threshold). Margin call remains open until deadline.`;
      }
    } else if (gap(policy.marginCallLtvBps) >= 0n) {
      // Newly triggered 70% Margin Call
      const deadlineMs = nowMs + policy.marginCallCureHours * 60 * 60 * 1000;
      state.marginCallDeadlineIso = new Date(deadlineMs).toISOString();
      state.status = 'MARGIN_CALL_70';
      const unit = 10_000n * BigInt(SATS_PER_BTC);
      const neededRepay = Number((gap(policy.marginCallCureTargetLtvBps) + unit - 1n) / unit);
      ruleApplied = `Standard ≥ ${formatLtvBps(policy.marginCallLtvBps)} margin call (${policy.marginCallCureHours}h to ≤ ${formatLtvBps(policy.marginCallCureTargetLtvBps)})`;
      explanation = `BTC drop raised LTV to ${formatLtvBps(ltvBps)} (≥ 70%). Margin call triggered with 72h deadline (${state.marginCallDeadlineIso.slice(0, 16).replace('T', ' ')} UTC) to repay at least ${formatUsdFromCents(neededRepay)} or add collateral to reach ≤ 65%.`;
    } else if (gap(policy.warningLtvBps) >= 0n) {
      state.status = 'WARNING_65';
      ruleApplied = `Standard ≥ ${formatLtvBps(policy.warningLtvBps)} warning threshold`;
      explanation = `LTV reached ${formatLtvBps(ltvBps)} (warning band 65.00%–69.99%). Margin call triggers at 70.00%.`;
    } else if (!explanation) {
      state.status = 'ACTIVE';
      ruleApplied = 'Within healthy Standard LTV (< 65.00%)';
      explanation = `Healthy Standard LTV at ${formatLtvBps(ltvBps)} (${formatUsdFromCents(state.principalUsdCents)} principal vs ${formatUsdFromCents(colUsd)} collateral).`;
    }
  } else {
    // Volatility-Proof: NEVER triggers price-based warning, margin call, or liquidation
    if (event.type === 'PRICE_CHANGE') {
      state.status = state.overduePaymentUsdCents > 0 ? 'PAYMENT_OVERDUE_GRACE' : 'ACTIVE';
      ruleApplied = 'Volatility-Proof: no price-triggered margin calls or liquidations';
      explanation = `BTC is ${formatUsdFromCents(event.btcUsdCents)} (mark-to-market LTV ${formatLtvBps(ltvBps)}), but Volatility-Proof terms prohibit price-triggered margin calls or liquidations. Collateral stays untouched.`;
    } else if (event.type === 'PARTIAL_REPAYMENT') {
      state.status = state.overduePaymentUsdCents > 0 ? 'PAYMENT_OVERDUE_GRACE' : 'ACTIVE';
      ruleApplied = 'Principal reduced on Volatility-Proof term loan';
      explanation = `Partial repayment reduced principal to ${formatUsdFromCents(state.principalUsdCents)} (mark-to-market LTV ${formatLtvBps(ltvBps)}). Loan remains active.`;
    }
  }

  // 2. Check Payment-Default 10-Day Grace Boundary (applies to BOTH Standard and Volatility-Proof!)
  if (state.overduePaymentUsdCents > 0 && state.graceDeadlineIso) {
    const graceMs = Date.parse(state.graceDeadlineIso);
    if (nowMs > graceMs) {
      const dueCents = state.overduePaymentUsdCents;
      const sellSats = Math.min(state.collateralSats, usdCentsToSatsCeil(dueCents, event.btcUsdCents));
      const realizedUsd = satsToUsdCents(sellSats, event.btcUsdCents);
      state.collateralSats -= sellSats;
      state.overduePaymentUsdCents = Math.max(0, state.overduePaymentUsdCents - realizedUsd);
      state.graceDeadlineIso = null;
      liquidatedSatsThisStep = sellSats;
      colUsd = satsToUsdCents(state.collateralSats, event.btcUsdCents);
      ltvBps = computeLtvBps(state.principalUsdCents, colUsd);
      state.status = 'PARTIAL_LIQUIDATION_PAYMENT_DEFAULT';
      ruleApplied = `Missed payment past ${policy.missedPaymentGraceDays}-day grace period`;
      explanation = `Overdue payment (${formatUsdFromCents(dueCents)}) remained unpaid past the strict ${policy.missedPaymentGraceDays}-day grace boundary. Sold ${formatBtcFromSats(sellSats)} (${formatUsdFromCents(realizedUsd)}) of collateral to cure payment default (${policy.productType === 'VOLATILITY_PROOF' ? 'volatility-proof, not payment-proof' : 'Standard payment default'}).`;
    } else {
      const remainingMs = graceMs - nowMs;
      const remainingDays = Math.floor(remainingMs / (24 * 60 * 60 * 1000));
      const remainingHours = Math.floor((remainingMs % (24 * 60 * 60 * 1000)) / (60 * 60 * 1000));
      if (state.status !== 'MARGIN_CALL_70') {
        state.status = 'PAYMENT_OVERDUE_GRACE';
      }
      ruleApplied = `${policy.missedPaymentGraceDays}-day payment grace period active`;
      explanation =
        remainingMs === 0
          ? `Exact ${policy.missedPaymentGraceDays}-day grace boundary (${state.graceDeadlineIso.slice(0, 16).replace('T', ' ')} UTC): ${formatUsdFromCents(state.overduePaymentUsdCents)} still overdue; no liquidation yet, but any further delay triggers partial collateral sale.`
          : `Monthly payment of ${formatUsdFromCents(state.overduePaymentUsdCents)} missed. ${remainingDays}d ${remainingHours}h remaining in the ${policy.missedPaymentGraceDays}-day grace period (deadline ${state.graceDeadlineIso.slice(0, 16).replace('T', ' ')} UTC) before partial collateral sale.`;
    }
  }

  return {
    productType: policy.productType,
    status: state.status,
    collateralSats: state.collateralSats,
    collateralUsdCents: colUsd,
    principalUsdCents: state.principalUsdCents,
    overduePaymentUsdCents: state.overduePaymentUsdCents,
    ltvBps,
    marginCallDeadlineIso: state.marginCallDeadlineIso,
    graceDeadlineIso: state.graceDeadlineIso,
    liquidatedSatsThisStep,
    ruleApplied,
    explanation,
  };
}

/**
 * Pure deterministic replay engine evaluating two independent synthetic term loans
 * (Standard at 50% max initial LTV and Volatility-Proof at 40% max initial LTV)
 * across the exact same sequence of dated price and payment events.
 */
export function simulateLoanStressReplay(
  events: LoanTimelineEventInput[] = DEFAULT_LOAN_TIMELINE_EVENTS,
  opts?: {
    collateralSats?: number;
    standardPrincipalUsdCents?: number;
    volatilityProofPrincipalUsdCents?: number;
  }
): LoanStressReplay {
  const initialCollateralSats = opts?.collateralSats ?? 200_000_000; // 2.0 BTC
  const standardState: MutableLoanState = {
    collateralSats: initialCollateralSats,
    principalUsdCents: opts?.standardPrincipalUsdCents ?? 10_000_000, // $100,000 (50% of $200k)
    overduePaymentUsdCents: 0,
    status: 'ACTIVE',
    marginCallDeadlineIso: null,
    graceDeadlineIso: null,
  };
  const vpState: MutableLoanState = {
    collateralSats: initialCollateralSats,
    principalUsdCents: opts?.volatilityProofPrincipalUsdCents ?? 8_000_000, // $80,000 (40% of $200k)
    overduePaymentUsdCents: 0,
    status: 'ACTIVE',
    marginCallDeadlineIso: null,
    graceDeadlineIso: null,
  };

  const steps: LoanTimelineStep[] = [];
  for (const ev of events) {
    const standard = stepSingleLoan(STANDARD_LOAN_POLICY, standardState, ev);
    const volatilityProof = stepSingleLoan(VOLATILITY_PROOF_LOAN_POLICY, vpState, ev);
    steps.push({ event: ev, standard, volatilityProof });
  }

  return {
    policies: {
      standard: STANDARD_LOAN_POLICY,
      volatilityProof: VOLATILITY_PROOF_LOAN_POLICY,
    },
    steps,
  };
}
