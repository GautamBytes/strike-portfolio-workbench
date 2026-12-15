import React, { useState } from 'react';
import { simulateLoanStressReplay } from '../../shared/loanEngine.js';
import './loan.css';
import {
  formatBtcFromSats,
  formatLtvBps,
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

const dollars = (cents: number) => formatUsdFromCents(cents).replace(/\.00$/, '');
const dayLabels = ['Start', 'Price drop', 'Repayment', 'Missed due date', '12:00 UTC', '12:01 UTC'];
type Scenario = { kind: 'replay'; index: number } | { kind: 'equal'; price: number };

function Contract({ result }: { result: LoanStepOutcome }) {
  const badge = statusPillForLoan(result.status);
  const standard = result.productType === 'STANDARD';
  const sold = result.liquidatedSatsThisStep > 0;
  return (
    <div className="ls-contract" data-testid={standard ? 'loan-standard' : 'loan-protected'}>
      <div className="ls-between">
        <h3>{standard ? 'Standard' : 'Volatility-proof'}</h3>
        <span className={badge.cls}>{badge.label}</span>
      </div>
      <div className="ls-value">
        <strong key={result.ltvBps}>{formatLtvBps(result.ltvBps)}</strong>
        <span>{sold ? 'LTV after sale' : 'Loan to value'}</span>
      </div>
      <p>{dollars(result.principalUsdCents)} principal · {dollars(result.collateralUsdCents)} collateral</p>
      <p>{sold ? formatBtcFromSats(result.liquidatedSatsThisStep) + ' sold'
        : result.overduePaymentUsdCents ? dollars(result.overduePaymentUsdCents) + ' overdue'
        : result.marginCallDeadlineIso ? 'Reduce LTV to 65% within 72 hours'
        : standard ? 'Margin call at 70% LTV' : 'No price-triggered margin call'}</p>
    </div>
  );
}

const lowPrice = 45_000;
const highPrice = 100_000;
const equalPrincipal = 8_000_000;
const collateralBtc = 2;
const thresholdY = (percent: number) => 170 - (percent - 40) * 3.2;
const chartY = (price: number) => thresholdY(equalPrincipal / (price * collateralBtc));
const thresholds = [[65, 'Warning'], [70, 'Call'], [85, 'Sale']] as const;
const curve = Array.from({ length: 111 }, (_, i) => {
  const price = lowPrice + 500 * i;
  return (i === 0 ? 'M' : 'L') + i * 5 + ' ' + chartY(price);
}).join(' ');

function PriceChart({ price, change }: { price: number; change: (price: number) => void }) {
  const x = (price - lowPrice) / 100;
  const y = chartY(price);
  return (
    <div className="ls-chart">
      <div className="ls-between">
        <span>Bitcoin price</span>
        <span>2 BTC per loan · $80,000 each</span>
      </div>
      <div className="ls-between ls-price">
        <strong>{dollars(price * 100)}</strong>
        <div className="ls-actions">
          {[100_000, 70_000, 55_000, 45_000].map(v => (
            <button key={v} type="button" aria-pressed={v === price} onClick={() => change(v)}>
              {v === highPrice ? 'Start' : '−' + (100 - v / 1000) + '%'}
            </button>
          ))}
        </div>
      </div>
      <div className="ls-plot">
        <svg viewBox="0 0 550 180" preserveAspectRatio="none" role="img"
          aria-label="Loan to value before any sale, by Bitcoin price. Lower prices increase LTV.">
          <defs>
            <linearGradient id="ls-fill" x1="0" x2="0" y1="0" y2="1">
              <stop stopColor="#f7931a" stopOpacity=".36" />
              <stop offset="1" stopColor="#f7931a" stopOpacity=".02" />
            </linearGradient>
          </defs>
          <path d={curve + ' L550 180 L0 180Z'} fill="url(#ls-fill)"/>
          {thresholds.map(([mark]) => (
            <path key={mark} d={'M0 ' + thresholdY(mark) + 'h550'}
              stroke="#838383" strokeDasharray="4 5"/>
          ))}
          <path d={curve} fill="none" stroke="#f7931a" strokeWidth="3" vectorEffect="non-scaling-stroke"/>
          <path d={'M' + x + ' 0V180'} stroke="#eee" strokeWidth="1.5" />
        </svg>
        <i style={{left: x / 5.5 + '%', top: y / 1.8 + '%'}} />
        {thresholds.map(([level, name]) => (
          <span key={level} className="ls-line" style={{top: thresholdY(level) / 1.8 + '%'}}>
            {level}% · {name}
          </span>
        ))}
      </div>
      <input type="range" aria-label="Simulated Bitcoin price" min={lowPrice} max={highPrice}
        aria-valuetext={dollars(price * 100)} step="500" value={price}
        onChange={e => change(e.currentTarget.valueAsNumber)} />
      <div className="ls-between ls-scale"><span>$45k</span><span>Pre-sale LTV · Standard thresholds</span><span>$100k</span></div>
    </div>
  );
}

export const LoanStressView: React.FC<Props> = ({
  loans, btcUsdCents, availableSettledSats, activeLoanHoldSats, busy, feedback,
  onCreateQuote, onReserveQuote, onCompleteQuote, onReleaseQuote, onNavigateTab,
}) => {
  const [scenario, setScenario] = useState<Scenario>({ kind: 'replay', index: 1 });
  const [payment, setPayment] = useState('2700');
  const steps = loans.replay.steps;
  const choosePrice = (price: number) => setScenario({kind: 'equal', price});
  const selectDay = (index: number) => setScenario({kind:'replay', index});
  const current = scenario.kind === 'replay' ? steps[scenario.index] : simulateLoanStressReplay([
    steps[0].event, {...steps[1].event, btcUsdCents: scenario.price * 100, label: 'Selected spot price'}
  ], { standardPrincipalUsdCents: 8_000_000, volatilityProofPrincipalUsdCents: 8_000_000 }).steps[1];
  const quote = loans.activeQuote;
  const cents = Math.round(Number(payment) * 100);
  const validPayment = Number.isSafeInteger(cents) && cents >= 100 &&
    cents <= loans.memberLiveLoanPrincipalUsdCents && /^\d+(\.\d{1,2})?$/.test(payment);
  const reserved = quote?.status === 'RESERVED';

  return (
    <section className="ls" aria-labelledby="loan-heading">
      <div className="scene-head">
        <div>
          <h2 id="loan-heading">Loan stress preview</h2>
          <p>Compare loan terms under the same price shock. The preview leaves your balance untouched.</p>
        </div>
        <div className="ls-mode">
          <button aria-pressed={scenario.kind === 'replay'} onClick={() => selectDay(1)}>Event replay</button>
          <button aria-pressed={scenario.kind === 'equal'} onClick={() => choosePrice(70_000)}>Equal loans</button>
        </div>
      </div>
      <div className="ls-layout">
        {scenario.kind === 'equal' ? <PriceChart price={scenario.price} change={choosePrice} /> :
          <div className="ls-replay">
            <div className="ls-between">
              <span>Bitcoin price</span>
              <span>{current.event.timestampIso.slice(0,16).replace('T',' ')} UTC</span>
            </div>
            <div className="ls-between ls-price">
              <strong>{dollars(current.event.btcUsdCents)}</strong>
              <span>{['Origination', '30% drop', '$10,000 repaid', '$950 overdue', 'Grace deadline', 'One minute later'][scenario.index]}</span>
            </div>
            <div className="ls-days" role="group" aria-label="Replay timeline events">
              {steps.map(({event}, i) => <button type="button" key={event.id}
                aria-pressed={scenario.index === i} onClick={() => selectDay(i)}>
                  <b>{i+1}. Day {event.day}</b><small>{dayLabels[i]}</small>
              </button>)}
            </div>
            <div className="ls-between ls-history">
              <span>2 BTC each at origination</span>
              <div className="ls-actions">
                <button disabled={!scenario.index} onClick={() => selectDay(scenario.index-1)}>Previous Event</button>
                <button disabled={scenario.index === steps.length-1} onClick={() => selectDay(scenario.index+1)}>Next Event</button>
              </div>
            </div>
          </div>
        }
        <div className="ls-results" aria-live="polite">
          <Contract result={current.standard}/>
          <Contract result={current.volatilityProof}/>
        </div>
      </div>
      <details className="ls-proof">
        <summary>Loan rules and calculations</summary>
        {[current.standard,current.volatilityProof].map(outcome=><div key={outcome.productType}>
          <b>{outcome.productType === 'STANDARD' ? 'Standard' : 'Volatility-proof'} · {formatBtcFromSats(outcome.collateralSats)} remaining</b>
          <p>{outcome.explanation}</p>
        </div>)}
        Both contracts can sell collateral if payments remain overdue past the 10-day grace period.
      </details>
      <section className="ls-payment" aria-label="BTC payment">
        <div className="ls-between">
          <h3>Pay with bitcoin</h3>
          <span>Separate simulated loan · {dollars(loans.memberLiveLoanPrincipalUsdCents)} due · {dollars(loans.memberLiveLoanPaidUsdCents)} paid</span>
        </div>
        <div className="ls-summary">
          <div>Payment rate<strong>{formatUsdFromCents(btcUsdCents)}</strong></div>
          <div>Available<strong>{formatBtcFromSats(availableSettledSats)}</strong></div>
          <div>Reserved<strong key={activeLoanHoldSats}>{formatBtcFromSats(activeLoanHoldSats)}</strong></div>
          <div className="ls-actions">
            <label>$ <input type="number" min="1" step="0.01" disabled={busy || reserved}
              aria-label="Simulated BTC-funded payment USD amount" value={payment}
              onChange={e => setPayment(e.currentTarget.value)}/></label>
            <button className="btn btn-primary" disabled={busy || !validPayment || reserved}
              onClick={() => void onCreateQuote(cents)}>Preview Quote</button>
          </div>
        </div>
        {!validPayment && !reserved && <p>Enter an amount between $1 and your remaining principal, with up to two decimal places.</p>}
        {quote && <div className="ls-between ls-quote">
          <span>
            <b data-testid="loan-quote-status">{quote.status === 'PREVIEW' && quote.isStaleNow ? 'STALE PREVIEW' : quote.status}</b>
            {dollars(quote.usdAmountCents)} · {formatBtcFromSats(quote.requiredSats)} at {dollars(quote.btcSpotCentsSnapshot)}
          </span>
          <div className="ls-actions">
            {quote.status === 'PREVIEW' && <>
              <button className="btn btn-primary" disabled={busy || quote.isStaleNow}
                onClick={() => onReserveQuote(quote.id, quote.quoteHash, 'reserve:'+quote.id)}>Reserve BTC Hold</button>
              <button className="btn btn-secondary" disabled={busy} onClick={() => onCreateQuote(quote.usdAmountCents)}>Refresh Quote</button>
            </>}
            {reserved && <>
              <button className="btn btn-primary" disabled={busy} onClick={() => onNavigateTab('autowithdraw')}>View withdrawal impact</button>
              <button className="btn btn-secondary" disabled={busy} onClick={() => onCompleteQuote(quote.id, quote.idempotencyKey)}>Complete payment</button>
              <button className="btn btn-secondary" disabled={busy} onClick={() => onReleaseQuote(quote.id, 'cancel:'+quote.id, 'CANCELED')}>Cancel &amp; Release Hold</button>
            </>}
            {quote.status === 'COMPLETED' && <button className="btn btn-secondary" disabled={busy}
              onClick={() => onCompleteQuote(quote.id, quote.idempotencyKey)}>Replay payment</button>}
          </div>
        </div>}
        {feedback && <p className={'ls-feedback '+feedback.tone} role="status">{feedback.text}</p>}
        {quote && <details><summary>Quote details</summary>
          <p>Quote {quote.quoteHash} · Expires {quote.expiresAtIso.slice(0,16).replace('T',' ')} UTC</p>
          {quote.isStaleNow && <p>{quote.staleReason}</p>}
        </details>}
      </section>
    </section>
  );
};
