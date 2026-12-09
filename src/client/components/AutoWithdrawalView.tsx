import React, { useState } from 'react';
import { formatBtcFromSats, formatSats } from '../../shared/format.js';
import type { AutoWithdrawalPreview } from '../../shared/types.js';

interface Props {
  preview: AutoWithdrawalPreview;
  busy: boolean;
  feedback: { tone: 'ok' | 'warn' | 'err'; text: string } | null;
  onSettleAndRace: () => Promise<void>;
  onAddDestination: (label: string, address: string) => Promise<void>;
  onChangeDefaultDestination: (destinationId: string) => Promise<void>;
  onBroadcast: (id: string, confirmPinned: boolean) => Promise<void>;
  onCancel: (id: string) => Promise<void>;
  onAdvanceDays: (days: number) => Promise<void>;
  onNavigateTab: (tab: 'autowithdraw' | 'sendglobally' | 'loans') => void;
}

export const AutoWithdrawalView: React.FC<Props> = ({
  preview,
  busy,
  feedback,
  onSettleAndRace,
  onAddDestination,
  onChangeDefaultDestination,
  onBroadcast,
  onCancel,
  onAdvanceDays,
  onNavigateTab,
}) => {
  const [newLabel, setNewLabel] = useState('New Cold Wallet #3');
  const [newAddr, setNewAddr] = useState('bc1qnewvault03syntheticdelay5days0000003');

  const activeDeposit = preview.deposits.find((d) => d.status === 'PENDING');
  const defaultDest = preview.destinations.find((d) => d.id === preview.rule.defaultDestinationId);

  const bannerTone =
    preview.stateCode === 'PAUSED_DESTINATION_REVIEW' ||
    preview.stateCode === 'HELD_BY_LOAN_RESERVATION'
      ? 'err'
      : preview.stateCode === 'QUEUED_READY'
        ? 'ok'
        : 'warn';

  const handleAddDestSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newLabel.trim() || !newAddr.trim()) return;
    await onAddDestination(newLabel.trim(), newAddr.trim());
    setNewLabel('Backup Cold Wallet #4');
    setNewAddr(`bc1qnewvault${Math.floor(1000 + Math.random() * 8999)}syntheticdelay`);
  };

  return (
    <section aria-labelledby="aw-heading">
      <div className="screen-header">
        <div>
          <p className="eyebrow">Screen 1 · Self-Custody Automation (Lead Demo)</p>
          <h1 id="aw-heading" className="screen-title">
            Auto-Withdrawal Preview
          </h1>
          <p className="screen-sub">
            Separates pending deposits, keep amount, and active loan-payment holds so you can see
            why a sweep is waiting or queued, prove concurrent workers reserve only once, and pin
            destinations against silent redirection.
          </p>
        </div>

        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => onNavigateTab('loans')}
        >
          Inspect Loan Payment Hold (Screen 3)
        </button>
      </div>

      {feedback && (
        <div className={`feedback ${feedback.tone}`} role="status" aria-live="polite">
          {feedback.text}
        </div>
      )}

      {/* Balance Waterfall on Strike-Inspired Dark Panel */}
      <div className="panel-dark" style={{ marginBottom: '18px' }}>
        <div className="row" style={{ justifyContent: 'space-between', marginBottom: '12px' }}>
          <div>
            <h2 className="panel-title" style={{ color: '#FFFFFF' }}>
              BTC Balance &amp; Sweep Eligibility Breakdown
            </h2>
            <p className="panel-desc" style={{ marginBottom: 0 }}>
              Rule v{preview.rule.ruleVersion} · Threshold{' '}
              <span className="mono">{formatBtcFromSats(preview.rule.thresholdSats)}</span> · Keep{' '}
              <span className="mono">{formatBtcFromSats(preview.rule.keepAmountSats)}</span> ·
              Default destination: <strong>{defaultDest?.label ?? 'None'}</strong>
            </p>
          </div>
          <span
            className="pill"
            style={{
              background: '#1E2024',
              color: '#F7931A',
              borderColor: '#3A3224',
            }}
          >
            Integer Sat Accounting
          </span>
        </div>

        <div className="kpi-strip">
          <div className="kpi-dark-cell">
            <div className="kpi-label">Displayed Total BTC</div>
            <div className="kpi-val mono" data-testid="aw-displayed-btc">
              {formatBtcFromSats(preview.displayedTotalSats)}
            </div>
            <div className="kpi-sub mono">{formatSats(preview.displayedTotalSats)}</div>
          </div>

          <div className="kpi-dark-cell">
            <div className="kpi-label">Pending / Settling</div>
            <div className="kpi-val mono" data-testid="aw-pending-btc">
              {formatBtcFromSats(preview.pendingSats)}
            </div>
            <div className="kpi-sub">
              {activeDeposit
                ? `${activeDeposit.confirmations}/${activeDeposit.requiredConfirmations} confirmations`
                : 'All deposits settled'}
            </div>
          </div>

          <div className="kpi-dark-cell">
            <div className="kpi-label">Active Loan Hold</div>
            <div
              className="kpi-val mono"
              data-testid="aw-loan-hold-btc"
              style={{ color: preview.activeLoanHoldSats > 0 ? '#F7931A' : '#FFFFFF' }}
            >
              {formatBtcFromSats(preview.activeLoanHoldSats)}
            </div>
            <div className="kpi-sub">
              {preview.activeLoanHoldSats > 0
                ? 'Reserved by Screen 3 quote'
                : 'No active loan hold'}
            </div>
          </div>

          <div className="kpi-dark-cell">
            <div className="kpi-label">Available Settled</div>
            <div className="kpi-val mono" data-testid="aw-available-btc">
              {formatBtcFromSats(preview.availableSettledSats)}
            </div>
            <div className="kpi-sub">
              Keep: {formatBtcFromSats(preview.keepAmountSats)}
            </div>
          </div>

          <div className="kpi-dark-cell">
            <div className="kpi-label">Sweepable / Queued Hold</div>
            <div
              className="kpi-val mono"
              data-testid="aw-sweepable-btc"
              style={{ color: '#4ADE80' }}
            >
              {preview.activeAutoWithdrawHoldSats > 0
                ? formatBtcFromSats(preview.activeAutoWithdrawHoldSats)
                : formatBtcFromSats(preview.sweepableNowSats)}
            </div>
            <div className="kpi-sub">
              {preview.activeAutoWithdrawHoldSats > 0
                ? 'Reserved in auto-withdraw hold'
                : `After keep & loan holds`}
            </div>
          </div>
        </div>
      </div>

      {/* Status Explanation Banner */}
      <div className={`banner ${bannerTone}`} role="status" aria-live="polite">
        <div style={{ flex: 1, minWidth: '240px' }}>
          <span
            className={`pill ${
              bannerTone === 'ok'
                ? 'pill-ok'
                : bannerTone === 'err'
                  ? 'pill-err'
                  : 'pill-warn'
            }`}
          >
            {preview.stateCode}
          </span>
          <h2 className="banner-title tabular">{preview.headline}</h2>
          <p className="banner-copy">{preview.explanation}</p>
        </div>

        {activeDeposit && (
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy}
            onClick={onSettleAndRace}
          >
            Settle Deposit &amp; Run 2 Concurrent Workers
          </button>
        )}
      </div>

      {/* Concurrent Worker Race Proof (when triggered) */}
      {preview.lastWorkerRace && (
        <div className="panel-muted" style={{ marginBottom: '18px' }}>
          <div className="row" style={{ justifyContent: 'space-between', marginBottom: '8px' }}>
            <div>
              <h2 className="panel-title">
                Two-Worker Concurrency Proof ({preview.lastWorkerRace.settlementEventId})
              </h2>
              <p className="panel-desc" style={{ marginBottom: 0 }}>
                Two separate OS worker processes opened independent SQLite WAL connections
                simultaneously for the same settlement event.
              </p>
            </div>
            <span className="pill pill-ok mono">
              Created: {preview.lastWorkerRace.totalQueuedCreated} · Final Available:{' '}
              {formatBtcFromSats(preview.lastWorkerRace.finalAvailableSettledSats)}
            </span>
          </div>
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Worker Process</th>
                  <th>Outcome</th>
                  <th>Withdrawal ID</th>
                  <th>Detail</th>
                </tr>
              </thead>
              <tbody>
                {preview.lastWorkerRace.workers.map((w) => (
                  <tr key={w.workerId}>
                    <td className="mono">{w.workerId}</td>
                    <td>
                      <span
                        className={`pill ${
                          w.outcome === 'CREATED_RESERVATION'
                            ? 'pill-ok'
                            : w.outcome === 'IDEMPOTENT_REPLAY'
                              ? 'pill-neutral'
                              : 'pill-warn'
                        }`}
                      >
                        {w.outcome}
                      </span>
                    </td>
                    <td className="mono">{w.withdrawalId ?? '—'}</td>
                    <td>{w.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div className="grid-2">
        {/* Left: Queued & Historical Auto-Withdrawals */}
        <div className="panel">
          <h2 className="panel-title">Queued &amp; Simulated Auto-Withdrawals</h2>
          <p className="panel-desc">
            Every queued sweep snapshots its rule version, satoshi amount, and approved address.
            Changing your default address never silently redirects a queued sweep.
          </p>

          {preview.withdrawals.length === 0 ? (
            <div className="panel-muted" style={{ fontSize: '13px', color: 'var(--ink-secondary)' }}>
              No sweep queued yet because eligible settled BTC (
              <span className="mono">{formatBtcFromSats(preview.availableSettledSats)}</span>) is
              below the{' '}
              <span className="mono">{formatBtcFromSats(preview.rule.thresholdSats)}</span>{' '}
              threshold. Settle <span className="mono">dep_btc_01</span> to trigger the two-worker
              race.
            </div>
          ) : (
            <div className="stack-sm">
              {preview.withdrawals.map((wd) => {
                const pillCls =
                  wd.status === 'BROADCAST_SIMULATED'
                    ? 'pill-ok'
                    : wd.status === 'PAUSED_DESTINATION_CHANGED'
                      ? 'pill-err'
                      : wd.status === 'CANCELED'
                        ? 'pill-neutral'
                        : 'pill-warn';
                return (
                  <div
                    key={wd.id}
                    className="panel-muted"
                    data-testid={`withdrawal-card-${wd.status}`}
                  >
                    <div
                      className="row"
                      style={{ justifyContent: 'space-between', marginBottom: '6px' }}
                    >
                      <div className="row">
                        <span className={`pill ${pillCls}`}>{wd.status}</span>
                        <span className="mono" style={{ fontWeight: 650 }}>
                          {formatBtcFromSats(wd.amountSats)}
                        </span>
                      </div>
                      <span className="mono" style={{ fontSize: '11.5px', color: 'var(--ink-secondary)' }}>
                        Rule v{wd.ruleVersionSnapshot} · {wd.triggeredByWorker}
                      </span>
                    </div>

                    <div style={{ fontSize: '13px' }}>
                      <strong>Pinned Destination:</strong> {wd.destinationLabelSnapshot}
                      <div
                        className="mono"
                        style={{
                          fontSize: '11.5px',
                          color: 'var(--ink-secondary)',
                          wordBreak: 'break-all',
                        }}
                      >
                        {wd.destinationAddressSnapshot}
                      </div>
                    </div>

                    {wd.pauseReason && (
                      <div className="feedback err" style={{ marginTop: '8px', marginBottom: '8px' }}>
                        {wd.pauseReason}
                      </div>
                    )}

                    {wd.broadcastTxId && (
                      <div className="mono" style={{ fontSize: '11.5px', color: 'var(--ok-ink)', marginTop: '6px' }}>
                        Simulated TxID: {wd.broadcastTxId}
                      </div>
                    )}

                    {(wd.status === 'QUEUED' || wd.status === 'PAUSED_DESTINATION_CHANGED') && (
                      <div className="row" style={{ marginTop: '10px' }}>
                        {wd.status === 'QUEUED' ? (
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={busy}
                            onClick={() => onBroadcast(wd.id, false)}
                          >
                            Simulate On-Chain Broadcast
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={busy}
                            onClick={() => onBroadcast(wd.id, true)}
                          >
                            Confirm Pinned Destination &amp; Broadcast
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          disabled={busy}
                          onClick={() => onCancel(wd.id)}
                        >
                          Cancel &amp; Release Hold
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Right: Destinations, 5-Day Delay & Rule Settings */}
        <div className="stack-md">
          <div className="panel">
            <h2 className="panel-title">Destination Queue &amp; 5-Day Security Delay</h2>
            <p className="panel-desc">
              Switching the default destination pauses any queued sweep while keeping its original
              destination pinned. New addresses stay locked for 5 simulated days.
            </p>

            <div className="stack-sm">
              {preview.destinations.map((d) => (
                <div
                  key={d.id}
                  style={{
                    border: `1px solid ${d.isDefault ? 'var(--ink-primary)' : 'var(--border-subtle)'}`,
                    borderRadius: 'var(--radius-sm)',
                    padding: '10px 12px',
                    background: d.isDefault ? 'var(--bg-surface)' : 'var(--bg-canvas)',
                  }}
                >
                  <div className="row" style={{ justifyContent: 'space-between' }}>
                    <strong>{d.label}</strong>
                    <div className="row">
                      {d.isDefault && <span className="pill pill-neutral">Default</span>}
                      <span className={`pill ${d.isEligibleNow ? 'pill-ok' : 'pill-warn'}`}>
                        {d.isEligibleNow ? 'Eligible' : `Locked (${d.remainingDelayHours}h left)`}
                      </span>
                    </div>
                  </div>
                  <div
                    className="mono"
                    style={{
                      fontSize: '11.5px',
                      color: 'var(--ink-secondary)',
                      wordBreak: 'break-all',
                      marginTop: '3px',
                    }}
                  >
                    {d.address}
                  </div>
                  {!d.isDefault && (
                    <div style={{ marginTop: '8px' }}>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={busy}
                        onClick={() => onChangeDefaultDestination(d.id)}
                      >
                        Set as Default Destination
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>

            <form onSubmit={handleAddDestSubmit} style={{ marginTop: '14px', paddingTop: '14px', borderTop: '1px solid var(--border-subtle)' }}>
              <div className="stack-sm">
                <div className="field">
                  <label htmlFor="new-dest-label">Add New Cold-Storage Destination (Triggers 5-Day Delay)</label>
                  <input
                    id="new-dest-label"
                    className="input"
                    value={newLabel}
                    onChange={(e) => setNewLabel(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor="new-dest-addr">Synthetic Bech32 Address</label>
                  <input
                    id="new-dest-addr"
                    className="input mono"
                    value={newAddr}
                    onChange={(e) => setNewAddr(e.target.value)}
                  />
                </div>
                <div className="row">
                  <button type="submit" className="btn btn-secondary btn-sm" disabled={busy}>
                    Add Address (5-Day Delay)
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={busy}
                    onClick={() => onAdvanceDays(5)}
                  >
                    Advance Clock +5 Days
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      </div>

      {/* Separated Demo Controls */}
      <div className="demo-box" aria-label="Demo controls for Auto-Withdrawal Preview">
        <div className="demo-box-header">
          <span className="eyebrow" style={{ margin: 0 }}>
            Demo Simulation Controls (Separate from Member Actions)
          </span>
          <span style={{ fontSize: '12px', color: 'var(--ink-secondary)' }}>
            Spawns 2 independent SQLite worker processes racing on{' '}
            <span className="mono">dep_btc_01</span>.
          </span>
        </div>
        <div className="row">
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={busy}
            onClick={onSettleAndRace}
          >
            Settle dep_btc_01 &amp; Race 2 Workers
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={busy}
            onClick={() => onChangeDefaultDestination('dest_cold_02')}
          >
            Switch Default to Hardware Multisig #2
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={busy}
            onClick={() => onAdvanceDays(5)}
          >
            Fast-Forward Clock +5 Days
          </button>
        </div>
      </div>
    </section>
  );
};
