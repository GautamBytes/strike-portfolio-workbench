import React, { useState } from 'react';
import {
  formatBtcFromSats,
  formatLtvBps,
  formatSats,
  formatUsdFromCents,
} from '../../shared/format.js';
import type { LoanStepOutcome, LoanWorkbenchState } from '../../shared/types.js';

interface Props {
  loans: LoanWorkbenchState;
  btcUsdCents: number;
  availableSettledSats: number;
  activeLoanHoldSats: number;
  busy: boolean;
  feedback: { tone: 'ok' | 'warn' | 'err'; text: string } | null;
  onCreateQuote: (usdAmountCents: number) => Promise<void>;
  onReserveQuote: (id: string, quoteHash: string, idempotencyKey: string) => Promise<void>;
  onCompleteQuote: (id: string, idempotencyKey: string) => Promise<void>;
  onReleaseQuote: (
    id: string,
    idempotencyKey: string,
    reason: 'CANCELED' | 'EXPIRED'
  ) => Promise<void>;
  onNavigateTab: (tab: 'autowithdraw' | 'sendglobally' | 'loans') => void;
}

function statusPillForLoan(status: LoanStepOutcome['status']): { cls: string; label: string } {
  switch (status) {
    case 'ACTIVE':
      return { cls: 'pill-ok', label: 'Active' };
    case 'WARNING_65':
      return { cls: 'pill-warn', label: '65% LTV Warning' };
    case 'MARGIN_CALL_70':
      return { cls: 'pill-err', label: '70% Margin Call (72h)' };
    case 'PAYMENT_OVERDUE_GRACE':
      return { cls: 'pill-warn', label: 'Missed Payment (10d Grace)' };
    case 'PARTIAL_LIQUIDATION_LTV_85':
      return { cls: 'pill-err', label: 'Partial Liquidation (≥85%)' };
    case 'PARTIAL_LIQUIDATION_MARGIN_EXPIRED':
      return { cls: 'pill-err', label: 'Partial Liquidation (72h Expired)' };
    case 'PARTIAL_LIQUIDATION_PAYMENT_DEFAULT':
      return { cls: 'pill-err', label: 'Partial Liquidation (Payment Default)' };
  }
}

const LoanScenarioCard: React.FC<{
  title: string;
  policyNote: string;
  outcome: LoanStepOutcome;
}> = ({ title, policyNote, outcome }) => {
  const pill = statusPillForLoan(outcome.status);
  const barPct = Math.min(100, Math.round(outcome.ltvBps / 100));
  const barColor =
    outcome.status === 'ACTIVE'
      ? '#0A6842'
      : outcome.status === 'WARNING_65' || outcome.status === 'PAYMENT_OVERDUE_GRACE'
        ? '#B85E00'
        : '#B42318';

  return (
    <div className="panel">
      <div className="row" style={{ justifyContent: 'space-between', marginBottom: '6px' }}>
        <div>
          <h3 className="panel-title">{title}</h3>
          <div style={{ fontSize: '12px', color: 'var(--ink-secondary)' }}>{policyNote}</div>
        </div>
        <span className={`pill ${pill.cls}`}>{pill.label}</span>
      </div>

      <div style={{ margin: '12px 0' }}>
        <div className="row" style={{ justifyContent: 'space-between', fontSize: '12.5px', marginBottom: '5px' }}>
          <span>Mark-to-Market LTV</span>
          <strong className="mono">{formatLtvBps(outcome.ltvBps)}</strong>
        </div>
        <div className="ltv-track" aria-label={`LTV ${formatLtvBps(outcome.ltvBps)}`}>
          <div className="ltv-fill" style={{ width: `${barPct}%`, background: barColor }} />
        </div>
      </div>

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
          gap: '8px',
          fontSize: '12.5px',
          marginBottom: '10px',
        }}
      >
        <div className="panel-muted" style={{ padding: '8px 10px' }}>
          <div className="kpi-label">Principal / Overdue</div>
          <div className="mono" style={{ fontWeight: 600 }}>
            {formatUsdFromCents(outcome.principalUsdCents)}
          </div>
          <div className="mono" style={{ fontSize: '11.5px', color: outcome.overduePaymentUsdCents > 0 ? 'var(--err-ink)' : 'var(--ink-secondary)' }}>
            Overdue: {formatUsdFromCents(outcome.overduePaymentUsdCents)}
          </div>
        </div>
        <div className="panel-muted" style={{ padding: '8px 10px' }}>
          <div className="kpi-label">Collateral Remaining</div>
          <div className="mono" style={{ fontWeight: 600 }}>
            {formatBtcFromSats(outcome.collateralSats)}
          </div>
          <div className="mono" style={{ fontSize: '11.5px', color: 'var(--ink-secondary)' }}>
            {formatUsdFromCents(outcome.collateralUsdCents)}
          </div>
        </div>
      </div>

      <div style={{ fontSize: '12.5px' }}>
        <div>
          <strong>Rule applied:</strong> {outcome.ruleApplied}
        </div>
        <div style={{ color: 'var(--ink-secondary)', marginTop: '4px' }}>
          {outcome.explanation}
        </div>
        {outcome.liquidatedSatsThisStep > 0 && (
          <div className="mono" style={{ color: 'var(--err-ink)', marginTop: '5px', fontWeight: 600 }}>
            Collateral sold this step: {formatBtcFromSats(outcome.liquidatedSatsThisStep)}
          </div>
        )}
      </div>
    </div>
  );
};

export const LoanStressView: React.FC<Props> = ({
  loans,
  btcUsdCents,
  availableSettledSats,
  activeLoanHoldSats,
  busy,
  feedback,
  onCreateQuote,
  onReserveQuote,
  onCompleteQuote,
  onReleaseQuote,
  onNavigateTab,
}) => {
  const [stepIndex, setStepIndex] = useState<number>(1); // Default to Day 5 -30% shock so divergence is immediately visible!
  const [paymentUsdInput, setPaymentUsdInput] = useState<string>('1800');

  const steps = loans.replay.steps;
  const currentStep = steps[Math.min(stepIndex, steps.length - 1)] ?? steps[0];
  const quote = loans.activeQuote;

  return (
    <section aria-labelledby="loan-heading">
      <div className="screen-header">
        <div>
          <p className="eyebrow">Screen 3 · Policy Replay Timeline + Live Ledger Cure</p>
          <h1 id="loan-heading" className="screen-title">
            Loan Stress Preview
          </h1>
          <p className="screen-sub">
            Replays identical dated BTC price and payment events against Standard (50% max initial
            LTV) and Volatility-Proof (40% max initial LTV) rules — kept strictly separate from the
            executable BTC-funded payment flow below.
          </p>
        </div>

        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => onNavigateTab('autowithdraw')}
        >
          View Hold Impact on Screen 1
        </button>
      </div>

      {feedback && (
        <div className={`feedback ${feedback.tone}`} role="status" aria-live="polite">
          {feedback.text}
        </div>
      )}

      {/* PART A: REPLAYABLE DUAL-LOAN STRESS TIMELINE (SEPARATE FROM LIVE LEDGER) */}
      <div className="panel-muted" style={{ marginBottom: '22px' }}>
        <div className="row" style={{ justifyContent: 'space-between', marginBottom: '10px' }}>
          <div>
            <h2 className="panel-title">
              A. Replayable Stress Timeline (Isolated Policy Sandbox — Does Not Touch Live Balances)
            </h2>
            <p className="panel-desc" style={{ marginBottom: 0 }}>
              Both loans start with ₿2.00000000 collateral at $100,000/BTC ($200,000). Step through
              each dated event to inspect why and when outcomes diverge.
            </p>
          </div>
          <div className="row">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={stepIndex <= 0}
              onClick={() => setStepIndex((i) => Math.max(0, i - 1))}
            >
              Previous Event
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={stepIndex >= steps.length - 1}
              onClick={() => setStepIndex((i) => Math.min(steps.length - 1, i + 1))}
            >
              Next Event
            </button>
          </div>
        </div>

        {/* Event Scrubber Pills */}
        <div className="row" style={{ marginBottom: '14px' }} role="group" aria-label="Replay timeline events">
          {steps.map((s, idx) => (
            <button
              key={s.event.id}
              type="button"
              className={`btn btn-sm ${idx === stepIndex ? 'btn-primary' : 'btn-secondary'}`}
              aria-pressed={idx === stepIndex}
              onClick={() => setStepIndex(idx)}
            >
              {idx + 1}. Day {s.event.day}
            </button>
          ))}
        </div>

        {currentStep && (
          <>
            <div
              className="panel"
              style={{
                marginBottom: '14px',
                padding: '12px 15px',
                background: 'var(--bg-dark)',
                color: '#FFFFFF',
                borderColor: 'var(--border-dark)',
              }}
            >
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <strong>{currentStep.event.label}</strong>
                <span className="mono" style={{ color: '#F7931A' }}>
                  Replay BTC Spot: {formatUsdFromCents(currentStep.event.btcUsdCents)} ·{' '}
                  {currentStep.event.timestampIso.slice(0, 16).replace('T', ' ')} UTC
                </span>
              </div>
            </div>

            <div className="grid-equal">
              <LoanScenarioCard
                title="Standard Term Loan (50% Initial LTV)"
                policyNote="65% warning · 70% margin call (72h to ≤65%) · 85% immediate partial liquidation"
                outcome={currentStep.standard}
              />
              <LoanScenarioCard
                title="Volatility-Proof Loan (40% Initial LTV)"
                policyNote="Zero price-triggered margin calls/liquidations · Strict 10-day missed-payment grace"
                outcome={currentStep.volatilityProof}
              />
            </div>
          </>
        )}
      </div>

      {/* PART B: EXECUTABLE BTC-FUNDED PAYMENT / MARGIN-CALL CURE (SHARED DOUBLE-ENTRY LEDGER) */}
      <div className="panel">
        <div className="row" style={{ justifyContent: 'space-between', marginBottom: '10px' }}>
          <div>
            <h2 className="panel-title">
              B. Executable BTC-Funded Payment / Cure (Connected to Shared Double-Entry Ledger)
            </h2>
            <p className="panel-desc" style={{ marginBottom: 0 }}>
              Reserving BTC here immediately creates a hold in{' '}
              <span className="mono">member:btc:hold:loan_payment</span> and reduces sweepable BTC
              on Screen 1. Quotes reject if BTC spot or available balance changes in a second tab.
            </p>
          </div>
          <span className="pill pill-neutral mono">
            Live Loan Balance: {formatUsdFromCents(loans.memberLiveLoanPrincipalUsdCents)} · Paid:{' '}
            {formatUsdFromCents(loans.memberLiveLoanPaidUsdCents)}
          </span>
        </div>

        <div className="kpi-strip-4">
          <div className="kpi-cell">
            <div className="kpi-label">Live Simulated BTC Spot</div>
            <div className="kpi-val mono">{formatUsdFromCents(btcUsdCents)}</div>
            <div className="kpi-sub">Pinned on quote preview</div>
          </div>
          <div className="kpi-cell">
            <div className="kpi-label">Available Settled BTC</div>
            <div className="kpi-val mono">{formatBtcFromSats(availableSettledSats)}</div>
            <div className="kpi-sub mono">{formatSats(availableSettledSats)}</div>
          </div>
          <div className="kpi-cell">
            <div className="kpi-label">Active Loan Payment Hold</div>
            <div className="kpi-val mono">{formatBtcFromSats(activeLoanHoldSats)}</div>
            <div className="kpi-sub">Mirrored live on Screen 1</div>
          </div>
          <div className="kpi-cell">
            <div className="kpi-label">Payment Amount (USD)</div>
            <div className="row" style={{ marginTop: '4px' }}>
              <input
                aria-label="Simulated BTC-funded payment USD amount"
                className="input mono"
                style={{ maxWidth: '110px', padding: '5px 8px' }}
                type="number"
                min={10}
                step={50}
                value={paymentUsdInput}
                onChange={(e) => setPaymentUsdInput(e.target.value)}
              />
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={busy}
                onClick={() => {
                  const dollars = Number.parseFloat(paymentUsdInput);
                  const cents = Number.isFinite(dollars) && dollars >= 1 ? Math.round(dollars * 100) : 180_000;
                  void onCreateQuote(cents);
                }}
              >
                Preview Quote
              </button>
            </div>
          </div>
        </div>

        {quote ? (
          <div className="panel-muted">
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: '8px' }}>
              <div className="row">
                <span
                  className={`pill ${
                    quote.status === 'COMPLETED'
                      ? 'pill-ok'
                      : quote.isStaleNow || quote.status === 'EXPIRED'
                        ? 'pill-err'
                        : quote.status === 'RESERVED'
                          ? 'pill-warn'
                          : 'pill-neutral'
                  }`}
                  data-testid="loan-quote-status"
                >
                  {quote.status === 'PREVIEW' && quote.isStaleNow
                    ? 'STALE PREVIEW'
                    : quote.status}
                </span>
                <strong className="mono">
                  {formatUsdFromCents(quote.usdAmountCents)} = {formatBtcFromSats(quote.requiredSats)}
                </strong>
                <span className="mono" style={{ fontSize: '12px', color: 'var(--ink-secondary)' }}>
                  @ {formatUsdFromCents(quote.btcSpotCentsSnapshot)}/BTC
                </span>
              </div>
              <span className="mono" style={{ fontSize: '11.5px', color: 'var(--ink-secondary)' }}>
                hash:{quote.quoteHash} · expires {quote.expiresAtIso.slice(11, 16)} UTC
              </span>
            </div>

            {quote.isStaleNow && quote.staleReason && (
              <div className="feedback err" style={{ marginBottom: '10px' }}>
                <strong>Quote stale:</strong> {quote.staleReason} Submitting this stale quote will
                be rejected with zero ledger mutation. Refresh the quote first.
              </div>
            )}

            <div className="row">
              {quote.status === 'PREVIEW' && (
                <>
                  <button
                    type="button"
                    className={`btn btn-sm ${quote.isStaleNow ? 'btn-danger' : 'btn-primary'}`}
                    disabled={busy}
                    onClick={() =>
                      onReserveQuote(quote.id, quote.quoteHash, `reserve:${quote.id}`)
                    }
                  >
                    {quote.isStaleNow
                      ? 'Submit Stale Quote (Rejects 409)'
                      : 'Reserve BTC Hold'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={busy}
                    onClick={() => onCreateQuote(quote.usdAmountCents)}
                  >
                    Refresh Quote
                  </button>
                </>
              )}

              {quote.status === 'RESERVED' && (
                <>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={busy}
                    onClick={() => onCompleteQuote(quote.id, quote.idempotencyKey)}
                  >
                    Complete Payment (Idempotent)
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    disabled={busy}
                    onClick={() =>
                      onReleaseQuote(quote.id, `cancel:${quote.id}`, 'CANCELED')
                    }
                  >
                    Cancel &amp; Release Hold
                  </button>
                </>
              )}

              {quote.status === 'COMPLETED' && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={busy}
                  onClick={() => onCompleteQuote(quote.id, quote.idempotencyKey)}
                >
                  Replay Complete Payment (Idempotent Check)
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="panel-muted" style={{ fontSize: '13px', color: 'var(--ink-secondary)' }}>
            Click <strong>Preview Quote</strong> to snapshot the live BTC spot price and available
            balance, test stale-quote rejection in a second tab, or reserve a hold that reduces
            sweepable BTC on Screen 1.
          </div>
        )}
      </div>
    </section>
  );
};
