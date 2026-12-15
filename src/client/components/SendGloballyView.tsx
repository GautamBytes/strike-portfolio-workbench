import React, { useState } from 'react';
import {
  formatPhpFromCentavos,
  formatSats,
  formatUsdFromCents,
} from '../../shared/format.js';
import type { SendGloballyState, SendGloballyStatus } from '../../shared/types.js';
import './transfer.css';

const operationMessages = {
  PARTNER_STILL_SILENT_OUTCOME_UNKNOWN: 'The partner hasn’t responded yet. No new payout or refund was issued.',
  DUPLICATE_PAYOUT_BLOCKED: 'Second payout blocked. The recipient cannot be paid twice.',
  TRANSFER_ALREADY_CONFIRMED: 'The recipient has already received the money. A refund is no longer available.',
  REFUND_NOT_ELIGIBLE: 'Refund unavailable. We need confirmed non-delivery and funds from the partner.',
  INVALID_WEBHOOK_SIGNATURE: 'We couldn’t verify this update. The transfer and balance are unchanged.',
  DUPLICATE_EVENT_IGNORED: 'Repeated confirmation ignored. The recipient was paid only once.',
  IGNORED_TERMINAL_STATE_IMMUTABLE: 'Outdated update ignored. The final result hasn’t changed.',
  PAYOUT_CONFLICT_REVIEW: 'Conflicting reports require manual review before any further settlement.',
};

interface Props {
  sendGlobally: SendGloballyState;
  usdAvailableCents: number;
  busy: boolean;
  feedback: { tone: 'ok' | 'warn' | 'err'; text: string } | null;
  onReconcile: (transferId: string) => Promise<void>;
  onAttemptSecondPayout: (transferId: string) => Promise<void>;
  onIssueRefund: (transferId: string, expectedStatus: string) => Promise<void>;
  onPartnerSim: (
    transferId: string,
    action:
      | 'late-confirm'
      | 'duplicate-confirm'
      | 'stale-pending'
      | 'invalid-signature'
      | 'failed-non-delivery'
  ) => Promise<void>;
  onAdvanceMinutes: (minutes: number) => Promise<void>;
}

export const SendGloballyView: React.FC<Props> = ({
  sendGlobally,
  usdAvailableCents,
  busy,
  feedback,
  onReconcile,
  onAttemptSecondPayout,
  onIssueRefund,
  onPartnerSim,
  onAdvanceMinutes,
}) => {
  const [selectedId, setSelectedId] = useState<string>(
    sendGlobally.transfers[0]?.id ?? 'tx_sg_01'
  );
  const [operations, setOperations] = useState(false);
  const [actionFor, setActionFor] = useState<string | null>(null);
  const tx = sendGlobally.transfers.find(t => t.id === selectedId) ?? sendGlobally.transfers[0];
  if (!tx) return <p>No transfers available.</p>;

  const { effectiveStatus: status, id } = tx;
  const usd = formatUsdFromCents(tx.senderDebitUsdCents).replace(/\.00$/, '');
  const php = formatPhpFromCentavos(tx.payoutPhpCentavos).replace(/\.00$/, '');
  const recipient = tx.recipientName.replace(' (Synthetic)', '');
  const eta = tx.deliveryEstimateIso.slice(11, 16) + ' UTC';
  const receipt = {
    LIGHTNING_SETTLED_DISPATCHED: ['On the way', 'The local partner accepted the transfer. We’re waiting for confirmation that the money arrived.', 'Lightning Settled · Dispatched to Partner'],
    AWAITING_PAYOUT_CONFIRMATION: ['Taking longer than expected', 'The delivery estimate has passed. Please don’t send the money again.', 'Awaiting payout confirmation (past estimate)'],
    ESCALATED_PARTNER_SILENT: ['Checking with the partner', 'It’s been over an hour since the estimate. Use the transfer reference to follow up with support.', 'Escalated — Partner silent > 1h past estimate'],
    CONFIRMED_PAYOUT: ['Delivered', `${recipient} received ${php}. The payout partner confirmed delivery. No further action is needed.`, 'Confirmed Payout (Terminal)'],
    FAILED_REFUND_ELIGIBLE: ['Refund ready', `The partner confirmed that ${recipient} didn’t receive the money. ${usd} is available for a refund.`, 'Non-Delivery Confirmed · Refund Eligible'],
    REFUNDED: ['Money returned', `${usd} is back in your cash balance. The recipient was not paid.`, 'Verified Refund Issued (Terminal)'],
    PAYOUT_CONFLICT_REVIEW: ['Under review', 'The partner sent conflicting updates. Both payout and refund are on hold while the transfer is reviewed.', 'Conflicting partner reports · Review required'],
  } satisfies Record<SendGloballyStatus, [string, string, string]>;
  const [title, description, detail] = receipt[status];
  const delivered = status === 'CONFIRMED_PAYOUT';
  const refunded = status === 'REFUNDED';
  const review = status === 'PAYOUT_CONFLICT_REVIEW';
  const settled = delivered || refunded;
  const latest = tx.partnerEvents[0];
  const result = actionFor === id ? feedback : null;
  const operationMessage = result && Object.entries(operationMessages)
    .find(([code]) => result.text.includes(code))?.[1];
  const time = (value: string) => value.slice(11, 16) + ' UTC';
  const act = (fn: () => Promise<void>) => {
    setActionFor(id);
    void fn();
  };
  const steps = [
    refunded ? 'Cash returned' : 'Cash sent',
    'Lightning settled',
    tx.stagePartnerDispatch === 'ACCEPTED' ? 'Partner accepted' : 'Partner canceled',
    review ? 'Under review' : delivered ? 'Delivered' : tx.nonDeliveryConfirmed ? 'Not delivered' : 'Payout pending',
  ];

  return (
    <section className="sg" aria-labelledby="sg-heading" data-finished={settled}>
      <div className="scene-head">
        <div>
          <h2 id="sg-heading">Send Globally</h2>
          <p>United States to the Philippines · {tx.supportRef}</p>
        </div>
        <div className="sg-toggle" role="group" aria-label="Transfer view">
          <button aria-pressed={!operations} onClick={() => setOperations(false)}>Customer</button>
          <button aria-pressed={operations} onClick={() => setOperations(true)}>Operations</button>
        </div>
      </div>
      <div className="sg-board">
        <div className="sg-visual">
          <div className="sg-amounts">
            <div><span>{refunded ? 'Refunded' : 'You sent'}</span><strong>{usd}<small>USD</small></strong></div>
            <div><span>{delivered ? 'Received' : refunded || tx.refundEligible ? 'Not paid' : 'Payout amount'}</span><strong>{php}<small>PHP</small></strong></div>
          </div>
          <svg className="sg-map" viewBox="0 0 640 220" role="img" aria-label={`United States to Philippines. ${title}`}>
            <defs>
              <pattern id="sg-land" width="6" height="6" patternUnits="userSpaceOnUse">
                <rect width="3.6" height="3.6" rx=".7" fill="#57585b"/>
              </pattern>
              <path id="sg-route" pathLength="100" d={refunded || tx.refundEligible ? "M123 143 Q321 -46 505 105" : "M505 105 Q321 -46 123 143"}/>
            </defs>
            <g fill="url(#sg-land)">
              <path d="M0 0H249L232 19L203 15L186 25L160 22L136 47L162 43L187 37L176 60L148 83L134 74L127 60L106 71L116 98L101 94L94 79L86 86L91 98L77 103L86 110L78 122L55 130L45 124L60 152L48 165L35 149L23 134L20 151L8 147L0 134Z M151 69L162 84L145 108L119 117L127 104L146 96Z M98 117L104 128L96 137L91 126Z M115 133L128 134L130 149L122 146L130 162L116 150Z M133 154L145 161L139 168L131 162Z M132 172L145 170L151 184L139 187L125 181Z M67 176L92 158L115 191L106 200L76 198Z M0 165L14 169L58 219L41 219L4 188Z M37 173L44 177L61 215L47 200Z M132 194L153 184L188 195L201 211L163 200L165 216L140 214Z M199 186L248 199L260 217L244 209L215 211Z"/>
              <path d="M640 0H563L528 30L537 11L519 19L492 7L466 16L444 0L390 2L346 24L359 34L327 39L354 57L381 46L401 32L429 54L454 74L462 95L454 109L468 127L471 142L494 157L485 134L501 156L538 168L547 179L559 180L556 158L548 169L530 166L521 138L535 130L553 128L565 145L561 126L576 112L577 99L609 81L591 76L614 62L632 71L627 46L607 50L582 43L599 32L620 40L640 29Z M580 0L590 15L608 18L617 2Z M571 189L597 202L612 220H585Z M574 147L599 152L617 160L585 158Z M285 120L298 127L292 131Z"/>
            </g>
            <use href="#sg-route" fill="none" stroke="#909096" strokeWidth="1.6" strokeDasharray="1 1.5" />
            <use key={id + status} className="sg-path" href="#sg-route" strokeWidth="2.4" fill="none" />
            <g transform="translate(505 105)"><circle r="13" fill="black"/><circle r="6" fill="white"/>{tx.refundEligible && <circle className="sg-signal" r="12" fill="none" stroke="currentColor"/>}</g>
            <g transform="translate(123 143)">
              <circle r="13" fill="black"/><circle r="7" fill="currentColor"/>
              {!settled && !tx.refundEligible && <circle className="sg-signal" r="12" fill="none" stroke="currentColor"/>}
            </g>
            <rect x="75" y="163" width="96" height="27" rx="13" fill="#050505"/>
            <rect x="476" y="62" width="58" height="27" rx="13" fill="#050505"/>
            <text x="123" y="182">Manila</text><text x="505" y="81">US</text>
          </svg>
          <ol className="sg-steps" aria-label="Transfer progress">
            {steps.map((label, i) => <li key={label} aria-current={i === 3 ? 'step' : undefined}>{label}</li>)}
          </ol>
        </div>
        <div className="sg-side">
          <div className="sg-summary" role="status" key={id + status}>
            <span>{operations ? 'Transfer status' : `To ${recipient}`}</span>
            <h3 data-testid="sg-title">{title}</h3>
            <p>{operations && operationMessage && !review ? operationMessage : description}</p>
          </div>
          {operations ? <>
            <div className="sg-line"><span>Delivery estimate</span><b>{eta}</b></div>
            <div className="sg-line"><span>Refund available</span><b>{tx.refundEligible ? formatUsdFromCents(tx.recoverableFundedUsdCents) : 'No'}</b></div>
            <div className="sg-group">
              <button className="btn btn-secondary" disabled={busy} aria-label="Reconcile via Partner Status API" onClick={() => act(() => onReconcile(id))}>Check partner</button>
              <button className="btn btn-secondary" disabled={busy} aria-label="Attempt Second Payout (Blocked)" onClick={() => act(() => onAttemptSecondPayout(id))}>Test second payout</button>
              <button className={tx.refundEligible ? 'btn btn-primary' : 'btn btn-secondary'} disabled={busy}
                aria-label={tx.refundEligible ? 'Issue Verified Refund' : 'Attempt Refund (Blocked Until Eligible)'}
                onClick={() => act(() => onIssueRefund(id, tx.effectiveStatus))}>
                {tx.refundEligible ? 'Issue verified refund' : 'Test refund'}
              </button>
            </div>
          </> : <>
            <div className="sg-line"><span>Destination</span><b>{tx.recipientBank}</b></div>
            <div className="sg-line"><span>Original estimate</span><b>{eta}</b></div>
            <div className="sg-line"><span>Transfer reference</span><b>{tx.supportRef}</b></div>
            <div className="sg-line"><span>Available cash</span><b>{formatUsdFromCents(usdAvailableCents)}</b></div>
          </>}
        </div>
      </div>
      <div className="sg-controls">
        <div role="group" className="sg-toggle" aria-label="Select transfer">
          {sendGlobally.transfers.map(item => (
            <button key={item.id} aria-pressed={item.id === tx.id} disabled={busy}
              aria-label={item.supportRef + ' (' + formatUsdFromCents(item.senderDebitUsdCents) + ')'}
              onClick={() => {setSelectedId(item.id);setActionFor(null);}}>
              {formatUsdFromCents(item.senderDebitUsdCents).replace(/\.00$/, '')} · {item.recipientName.split(' ')[0]}
            </button>
          ))}
        </div>
        <div className="sg-group" role="group" aria-label="Simulation controls">
          <span>Simulate</span>
          <button className="btn btn-secondary" disabled={busy} aria-label="Clock +20m (Past Estimate)" onClick={() => {setActionFor(null);void onAdvanceMinutes(20);}}>+20 min</button>
          <button className="btn btn-secondary" disabled={busy} aria-label="Clock +60m (Escalate >1h)" onClick={() => {setActionFor(null);void onAdvanceMinutes(60);}}>+1 hour</button>
          {operations && <>
            <button className="btn btn-primary" disabled={busy} aria-label="Partner: Emit Late PAYOUT_CONFIRMED" onClick={() => act(() => onPartnerSim(id, 'late-confirm'))}>Confirm payout</button>
            <button className="btn btn-secondary" disabled={busy} aria-label="Partner: Confirm Non-Delivery & Fund Refund" onClick={() => act(() => onPartnerSim(id, 'failed-non-delivery'))}>Confirm non-delivery</button>
          </>}
        </div>
      </div>
      {operations && <>
        <div className="sg-group sg-tests" role="group" aria-label="Partner simulator tests">
          <span>Partner events</span>
          <button className="btn btn-secondary" disabled={busy} aria-label="Partner: Replay Identical Event Twice" onClick={() => act(() => onPartnerSim(id, 'duplicate-confirm'))}>Replay confirmation</button>
          <button className="btn btn-secondary" disabled={busy} aria-label="Partner: Emit Stale PENDING" onClick={() => act(() => onPartnerSim(id, 'stale-pending'))}>Send stale update</button>
          <button className="btn btn-secondary" disabled={busy} aria-label="Partner: Emit Invalid HMAC Signature" onClick={() => act(() => onPartnerSim(id, 'invalid-signature'))}>Test invalid signature</button>
        </div>
        {result && <div role="status" className="sg-log" data-tone={result.tone}>{result.text}</div>}
        {latest && <div className="sg-last">
          <span>{latest.signatureValid ? 'Valid signature' : 'Invalid (401)'}</span>
          <code>{latest.disposition}</code>
        </div>}
      </>}
      <details className="sg-details">
        <summary>Transfer history and evidence</summary>
        <div data-testid="sg-effective-status">{detail}</div>
        <p>Partner {tx.partnerRef} · Estimated {eta} · Escalation after {time(tx.escalationThresholdIso)} · Last verified {time(tx.lastVerifiedAtIso)}</p>
        <p>Lightning · {formatSats(tx.lightningSats)} sats · {tx.stageLightning} · {tx.lightningPreimage}</p>
        <p>Sender {tx.stageSenderDebit} · Partner {tx.stagePartnerDispatch} · Payout {tx.stageRecipientPayout}</p>
        <p>Non-delivery confirmed · {tx.nonDeliveryConfirmed ? 'Yes' : 'No'} · Refund funding recorded · {formatUsdFromCents(tx.recoverableFundedUsdCents)}</p>
        {tx.stateHistory.map((item, i) => <p key={i}><b>{time(item.timestampIso)} · {item.actor}</b><br />{item.fromStatus} → {item.toStatus} · {item.note}</p>)}
        {operations && <>
          <h4>Signed partner events · {sendGlobally.partnerBaseUrl}</h4>
          {tx.partnerEvents.map(event => <p key={event.id}>
            <b>{event.partnerEventId} · {time(event.receivedAtIso)}</b><br/>
            {event.payloadSummary} · {event.signatureValid ? 'Verified' : 'Invalid signature'} · {event.disposition}
          </p>)}
        </>}
      </details>
    </section>
  );
};
