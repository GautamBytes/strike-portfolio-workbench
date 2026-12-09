import React, { useState } from 'react';
import {
  formatPhpFromCentavos,
  formatSats,
  formatUsdFromCents,
} from '../../shared/format.js';
import type { SendGloballyState } from '../../shared/types.js';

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
  const [recoveryOpen, setRecoveryOpen] = useState<boolean>(true);
  const [staleExpectedStatus, setStaleExpectedStatus] = useState<string>('ESCALATED_PARTNER_SILENT');

  const tx =
    sendGlobally.transfers.find((t) => t.id === selectedId) ?? sendGlobally.transfers[0];

  if (!tx) {
    return <div className="panel">No synthetic Send Globally transfers loaded.</div>;
  }

  const statusTone =
    tx.effectiveStatus === 'CONFIRMED_PAYOUT' || tx.effectiveStatus === 'REFUNDED'
      ? 'ok'
      : tx.effectiveStatus === 'ESCALATED_PARTNER_SILENT' ||
          tx.effectiveStatus === 'FAILED_REFUND_ELIGIBLE'
        ? 'err'
        : 'warn';

  const statusLabelMap: Record<string, string> = {
    LIGHTNING_SETTLED_DISPATCHED: 'Lightning Settled · Dispatched to Partner',
    AWAITING_PAYOUT_CONFIRMATION: 'Awaiting payout confirmation (past estimate)',
    ESCALATED_PARTNER_SILENT: 'Escalated — Partner silent > 1h past estimate',
    CONFIRMED_PAYOUT: 'Confirmed Payout (Terminal)',
    FAILED_REFUND_ELIGIBLE: 'Non-Delivery Confirmed · Refund Eligible',
    REFUNDED: 'Verified Refund Issued (Terminal)',
  };

  return (
    <section aria-labelledby="sg-heading">
      <div className="screen-header">
        <div>
          <p className="eyebrow">Screen 2 · USD → PHP Corridor · Local Partner Simulator</p>
          <h1 id="sg-heading" className="screen-title">
            Send Globally Transfer Recovery
          </h1>
          <p className="screen-sub">
            Separates sender debit, Lightning settlement, partner dispatch, and recipient payout
            confirmation. Reconciles silent partners via HMAC-SHA256 webhooks and status API without
            double-paying or premature refunds.
          </p>
        </div>

        <div className="row" role="group" aria-label="Select synthetic Send Globally transfer">
          {sendGlobally.transfers.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`btn btn-sm ${item.id === tx.id ? 'btn-primary' : 'btn-secondary'}`}
              aria-pressed={item.id === tx.id}
              onClick={() => {
                setSelectedId(item.id);
                setStaleExpectedStatus(item.effectiveStatus);
              }}
            >
              {item.supportRef} ({formatUsdFromCents(item.senderDebitUsdCents)})
            </button>
          ))}
        </div>
      </div>

      {feedback && (
        <div className={`feedback ${feedback.tone}`} role="status" aria-live="polite">
          {feedback.text}
        </div>
      )}

      {/* Transfer Receipt Header Banner */}
      <div className={`banner ${statusTone}`} role="status" aria-live="polite">
        <div style={{ flex: 1, minWidth: '250px' }}>
          <div className="row">
            <span
              className={`pill ${
                statusTone === 'ok'
                  ? 'pill-ok'
                  : statusTone === 'err'
                    ? 'pill-err'
                    : 'pill-warn'
              }`}
              data-testid="sg-effective-status"
            >
              {statusLabelMap[tx.effectiveStatus] ?? tx.effectiveStatus}
            </span>
            <span className="mono" style={{ fontSize: '12px' }}>
              Support Ref: <strong>{tx.supportRef}</strong> · Partner Ref:{' '}
              <strong>{tx.partnerRef}</strong>
            </span>
          </div>
          <h2 className="banner-title tabular">
            {formatUsdFromCents(tx.senderDebitUsdCents)} USD →{' '}
            {formatPhpFromCentavos(tx.payoutPhpCentavos)} PHP · {tx.recipientName} (
            {tx.recipientBank})
          </h2>
          <p className="banner-copy mono" style={{ fontSize: '12px' }}>
            Estimate: {tx.deliveryEstimateIso.slice(11, 16)} UTC · Escalation (+1h):{' '}
            {tx.escalationThresholdIso.slice(11, 16)} UTC · Last verified:{' '}
            {tx.lastVerifiedAtIso.slice(11, 16)} UTC · Sender USD available:{' '}
            {formatUsdFromCents(usdAvailableCents)}
          </p>
        </div>

        <button
          type="button"
          className="btn btn-primary"
          disabled={busy}
          onClick={() => onReconcile(tx.id)}
        >
          Reconcile via Partner Status API
        </button>
      </div>

      {/* 4-Stage Receipt Breakdown */}
      <div className="stage-grid" aria-label="Four-stage transfer receipt">
        <div className={`stage-card ${tx.stageSenderDebit === 'REFUNDED' ? 'warn' : 'done'}`}>
          <div className="kpi-label">1. Sender Debit</div>
          <div className="kpi-val mono">{formatUsdFromCents(tx.senderDebitUsdCents)}</div>
          <div className="kpi-sub">
            Status: <strong>{tx.stageSenderDebit}</strong>
          </div>
        </div>

        <div className="stage-card done">
          <div className="kpi-label">2. Lightning Settlement</div>
          <div className="kpi-val mono">{formatSats(tx.lightningSats)}</div>
          <div className="kpi-sub mono">SETTLED · preimage {tx.lightningPreimage.slice(0, 10)}…</div>
        </div>

        <div
          className={`stage-card ${
            tx.stagePartnerDispatch === 'CANCELLED_NON_DELIVERY' ? 'err' : 'done'
          }`}
        >
          <div className="kpi-label">3. Partner Dispatch</div>
          <div className="kpi-val mono">{tx.partnerRef}</div>
          <div className="kpi-sub">
            Status: <strong>{tx.stagePartnerDispatch}</strong>
          </div>
        </div>

        <div
          className={`stage-card ${
            tx.stageRecipientPayout === 'CONFIRMED'
              ? 'done'
              : tx.stageRecipientPayout === 'ESCALATED' ||
                  tx.stageRecipientPayout === 'NON_DELIVERY_CONFIRMED'
                ? 'err'
                : 'warn'
          }`}
        >
          <div className="kpi-label">4. Recipient Payout</div>
          <div className="kpi-val mono">{formatPhpFromCentavos(tx.payoutPhpCentavos)}</div>
          <div className="kpi-sub">
            Status: <strong>{tx.stageRecipientPayout}</strong>
          </div>
        </div>
      </div>

      <div className="grid-2">
        {/* Left: Recovery Action Guard & Refund Eligibility */}
        <div className="stack-md">
          <div className="panel">
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: '6px' }}>
              <h2 className="panel-title">Transfer Recovery &amp; Refund Guard</h2>
              <span className="pill pill-neutral mono">Terminal: {tx.terminalOutcome}</span>
            </div>
            <p className="panel-desc">
              While partner outcome is unknown, both a second payout and a premature refund are
              blocked. Refunds require authoritative non-delivery confirmation AND a funded
              recoverable balance.
            </p>

            <div className="panel-muted" style={{ marginBottom: '12px', fontSize: '13px' }}>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <span>Authoritative non-delivery confirmed:</span>
                <strong className="mono">{tx.nonDeliveryConfirmed ? 'YES' : 'NO'}</strong>
              </div>
              <div className="row" style={{ justifyContent: 'space-between', marginTop: '4px' }}>
                <span>Funded recoverable USD balance:</span>
                <strong className="mono">{formatUsdFromCents(tx.recoverableFundedUsdCents)}</strong>
              </div>
              <div className="row" style={{ justifyContent: 'space-between', marginTop: '4px' }}>
                <span>Refund eligible now:</span>
                <strong className="mono">{tx.refundEligible ? 'YES' : 'NO (BLOCKED)'}</strong>
              </div>
            </div>

            {recoveryOpen && (
              <div className="row">
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  disabled={busy}
                  onClick={() => onAttemptSecondPayout(tx.id)}
                >
                  Attempt Second Payout (Blocked)
                </button>
                <button
                  type="button"
                  className={`btn btn-sm ${tx.refundEligible ? 'btn-primary' : 'btn-danger'}`}
                  disabled={busy}
                  onClick={() => onIssueRefund(tx.id, staleExpectedStatus)}
                >
                  {tx.refundEligible
                    ? 'Issue Verified Refund'
                    : 'Attempt Refund (Blocked Until Eligible)'}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setRecoveryOpen(true)}
                >
                  Recovery Open
                </button>
              </div>
            )}
          </div>

          {/* State Transition History */}
          <div className="panel">
            <h2 className="panel-title">State Transition History</h2>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Transition</th>
                    <th>Note</th>
                  </tr>
                </thead>
                <tbody>
                  {tx.stateHistory.map((h, i) => (
                    <tr key={`${h.timestampIso}-${i}`}>
                      <td className="mono" style={{ whiteSpace: 'nowrap' }}>
                        {h.timestampIso.slice(11, 16)} UTC
                      </td>
                      <td className="mono">
                        {h.fromStatus} → <strong>{h.toStatus}</strong>
                      </td>
                      <td>{h.note}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>

        {/* Right: Inspectable Partner Webhook Event Ledger */}
        <div className="panel">
          <h2 className="panel-title">
            Signed Partner Webhook Events ({tx.partnerEvents.length})
          </h2>
          <p className="panel-desc">
            Delivered over loopback from <span className="mono">{sendGlobally.partnerBaseUrl}</span>{' '}
            with <span className="mono">HMAC-SHA256</span> verification. Duplicate IDs, invalid
            signatures, and post-terminal events never mutate the ledger.
          </p>

          {tx.partnerEvents.length === 0 ? (
            <div className="panel-muted" style={{ fontSize: '13px', color: 'var(--ink-secondary)' }}>
              No partner webhook received yet (partner silent since dispatch).
            </div>
          ) : (
            <div className="stack-sm">
              {tx.partnerEvents.map((e) => (
                <div
                  key={e.id}
                  style={{
                    border: '1px solid var(--border-subtle)',
                    borderRadius: 'var(--radius-sm)',
                    padding: '10px 12px',
                    background: 'var(--bg-surface)',
                  }}
                >
                  <div
                    className="row"
                    style={{ justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px' }}
                  >
                    <div
                      className="mono"
                      style={{ fontWeight: 600, fontSize: '12px', wordBreak: 'break-all' }}
                    >
                      {e.partnerEventId}
                    </div>
                    <span
                      className={`pill ${e.signatureValid ? 'pill-ok' : 'pill-err'}`}
                      style={{ flexShrink: 0 }}
                    >
                      {e.signatureValid ? 'Valid' : 'Invalid (401)'}
                    </span>
                  </div>
                  <div
                    className="row"
                    style={{ justifyContent: 'space-between', marginTop: '6px', gap: '8px' }}
                  >
                    <span
                      className="mono"
                      style={{ fontSize: '11.5px', color: 'var(--ink-secondary)' }}
                    >
                      {e.eventType}
                    </span>
                    <span
                      className={`pill ${
                        e.accepted
                          ? 'pill-ok'
                          : e.disposition === 'DUPLICATE_EVENT_IGNORED'
                            ? 'pill-neutral'
                            : 'pill-err'
                      }`}
                    >
                      {e.disposition}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Separated Local Partner Simulator Controls */}
      <div className="demo-box" aria-label="Local Partner Simulator controls">
        <div className="demo-box-header">
          <span className="eyebrow" style={{ margin: 0 }}>
            Local Partner Simulator Controls (Loopback HTTP + HMAC-SHA256)
          </span>
          <span className="mono" style={{ fontSize: '11.5px', color: 'var(--ink-secondary)' }}>
            Target: {tx.partnerRef} ({tx.supportRef})
          </span>
        </div>
        <div className="row">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={busy}
            onClick={() => onAdvanceMinutes(20)}
          >
            Clock +20m (Past Estimate)
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={busy}
            onClick={() => onAdvanceMinutes(60)}
          >
            Clock +60m (Escalate &gt;1h)
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={busy}
            onClick={() => onPartnerSim(tx.id, 'late-confirm')}
          >
            Partner: Emit Late PAYOUT_CONFIRMED
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={busy}
            onClick={() => onPartnerSim(tx.id, 'duplicate-confirm')}
          >
            Partner: Replay Identical Event Twice
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={busy}
            onClick={() => onPartnerSim(tx.id, 'stale-pending')}
          >
            Partner: Emit Stale PENDING
          </button>
          <button
            type="button"
            className="btn btn-danger btn-sm"
            disabled={busy}
            onClick={() => onPartnerSim(tx.id, 'invalid-signature')}
          >
            Partner: Emit Invalid HMAC Signature
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={busy}
            onClick={() => onPartnerSim(tx.id, 'failed-non-delivery')}
          >
            Partner: Confirm Non-Delivery &amp; Fund Refund
          </button>
        </div>
      </div>
    </section>
  );
};
