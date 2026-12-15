import React, { useState } from 'react';
import { formatBtcFromSats as btc, formatSats } from '../../shared/format.js';
import type { AutoWithdrawalPreview, WorkerRaceOutcome } from '../../shared/types.js';
import './withdrawal.css';

interface Props {
  preview: AutoWithdrawalPreview;
  clockIso: string;
  busy: boolean;
  feedback: { tone: 'ok' | 'warn' | 'err'; text: string } | null;
  onSettleAndRace: () => Promise<void>;
  onAddDestination: (label: string, address: string) => Promise<void>;
  onChangeDefaultDestination: (destinationId: string) => Promise<void>;
  onBroadcast: (id: string, confirmPinned: boolean) => Promise<void>;
  onCancel: (id: string) => Promise<void>;
  onAdvanceDays: (days: number) => Promise<void>;
  onAdvanceMinutes: (minutes: number) => Promise<void>;
  onNavigateTab: (tab: 'autowithdraw' | 'sendglobally' | 'loans') => void;
}

const statusNames: Record<AutoWithdrawalPreview['stateCode'], string> = {
  WAITING_FOR_SETTLEMENT: 'Waiting for settlement',
  WAITING_BELOW_THRESHOLD: 'Below the threshold',
  WAITING_DESTINATION_DELAY: 'Address on hold',
  QUEUED_READY: 'Withdrawal queued',
  PAUSED_DESTINATION_REVIEW: 'Withdrawal paused',
  HELD_BY_LOAN_RESERVATION: 'Reserved for a loan',
  ELIGIBLE: 'Ready to withdraw',
};

const workerLabels: Record<WorkerRaceOutcome['workers'][number]['outcome'], string> = {
  CREATED_RESERVATION: 'Reserved once',
  IDEMPOTENT_REPLAY: 'Duplicate skipped',
  SKIPPED_BELOW_THRESHOLD: 'No reservation',
  ERROR: 'Worker error',
};

const compact = (sats: number) => btc(sats).replace(/0+$/, '').replace(/\.$/, '');
const duration = (mins: number) => [mins >= 60 && Math.floor(mins / 60) + 'h', mins % 60 > 0 && mins % 60 + 'm'].filter(Boolean).join(' ');

export const AutoWithdrawalView: React.FC<Props> = ({
  preview, clockIso, busy, feedback, onSettleAndRace, onAddDestination,
  onChangeDefaultDestination, onBroadcast, onCancel, onAdvanceDays, onAdvanceMinutes, onNavigateTab,
}) => {
  const [newLabel, setNewLabel] = useState('New Cold Wallet #3');
  const [newAddr, setNewAddr] = useState('bc1qnewvault03syntheticdelay5days0000003');
  const { displayedTotalSats, availableSettledSats, pendingSats, activeLoanHoldSats,
    activeAutoWithdrawHoldSats, keepAmountSats, sweepableNowSats, stateCode, lastWorkerRace: race } = preview;
  const { thresholdSats } = preview.rule;
  const active = preview.withdrawals.find(w => w.status === 'QUEUED' || w.status === 'PAUSED_DESTINATION_CHANGED');
  const paused = active?.status === 'PAUSED_DESTINATION_CHANGED';
  const deposit = preview.deposits.find(d => d.status === 'PENDING');
  const destination = preview.destinations.find(d => d.isDefault);
  const alternate = preview.destinations.find(d => d.id === 'dest_cold_02' && !d.isDefault);
  const remaining = (deadline: string) => Math.max(0, Math.ceil((Date.parse(deadline) - Date.parse(clockIso)) / 60_000));
  const cancelMinutes = active ? remaining(active.cancelUntilIso) : 0;
  const broadcastMinutes = active ? remaining(active.broadcastByIso) : 0;
  const shortfall = Math.max(0, thresholdSats - availableSettledSats);
  const projected = availableSettledSats + pendingSats;
  const afterSettlement = projected >= thresholdSats ? projected - keepAmountSats : 0;
  const scale = Math.max(displayedTotalSats, thresholdSats);
  const segments = [
    { label: 'Available', sats: availableSettledSats, id: 'available' },
    { label: 'Pending', sats: pendingSats, id: 'pending' },
    { label: 'Loan hold', sats: activeLoanHoldSats, id: 'loan-hold' },
    { label: 'Withdrawal hold', sats: activeAutoWithdrawHoldSats, id: 'reserved' },
  ];

  const reasons: Record<AutoWithdrawalPreview['stateCode'], string> = {
    WAITING_FOR_SETTLEMENT: `Your deposit has ${deposit?.confirmations} of ${deposit?.requiredConfirmations} confirmations. You need ${compact(shortfall)} more in settled funds.`,
    WAITING_BELOW_THRESHOLD: `Another ${compact(shortfall)} must settle before your next withdrawal.`,
    WAITING_DESTINATION_DELAY: `Your new destination unlocks in ${destination?.remainingDelayHours}h. No transfer can go there yet.`,
    QUEUED_READY: `We reserved ${compact(activeAutoWithdrawHoldSats)} for ${active?.destinationLabelSnapshot}. The funds stay here until broadcast.`,
    PAUSED_DESTINATION_REVIEW: `Your default changed to ${destination?.label}. This withdrawal still points to ${active?.destinationLabelSnapshot}.`,
    HELD_BY_LOAN_RESERVATION: `Your loan payment reserved ${compact(activeLoanHoldSats)}. That leaves your available balance ${compact(shortfall)} below the threshold.`,
    ELIGIBLE: `Your available balance meets the threshold. The next withdrawal will leave ${compact(keepAmountSats)} here.`,
  };

  async function addAddress(event: React.FormEvent) {
    event.preventDefault();
    if (!newLabel.trim() || !newAddr.trim()) return;
    await onAddDestination(newLabel.trim(), newAddr.trim());
    const n = preview.destinations.length + 2;
    setNewLabel(`Backup Cold Wallet #${n}`);
    setNewAddr(`bc1qnewvault${n}syntheticdelay`);
  }

  return (
    <section className="aw" aria-labelledby="aw-heading">
      <div className="scene-head">
        <div>
          <h2 id="aw-heading">Auto-withdrawals</h2>
          <p>Move bitcoin to your wallet when the available balance reaches {compact(thresholdSats)}.</p>
        </div>
        <button type="button" className="btn btn-secondary" onClick={() => onNavigateTab('loans')}>
          {activeLoanHoldSats ? 'Return to loan payment' : 'View loans'}
        </button>
      </div>
      <div className="aw-board">
        <div className="aw-funds">
          <div className="aw-line"><span>Bitcoin balance</span><small>{formatSats(displayedTotalSats)}</small></div>
          <strong className="aw-total" data-testid="aw-displayed-btc">{btc(displayedTotalSats)}</strong>
          <div className="aw-scale" aria-hidden="true">
            <div className="aw-track">
              {segments.map(s => <span key={s.id} data-kind={s.id} style={{width: (100 * s.sats / scale) + '%'}} />)}
            </div>
            <div className="aw-tick" style={{left: 100 * thresholdSats / scale + '%'}}>
              <span>{compact(thresholdSats)} threshold</span>
            </div>
          </div>
          <div className="aw-breakdown">
            {segments.map(s => (
              <div key={s.id} data-kind={s.id}>
                <span>{s.label}</span>
                <strong key={s.sats} data-testid={`aw-${s.id}-btc`}>{btc(s.sats)}</strong>
              </div>
            ))}
          </div>
        </div>

        <div className="aw-status" data-testid="aw-status" data-state={stateCode} aria-live="polite">
          <h3>{statusNames[stateCode]}</h3>
          <p>{reasons[stateCode]}</p>
          <div className="aw-line">
            <span>Eligible for a new withdrawal</span>
            <strong data-testid="aw-sweepable-btc">{btc(sweepableNowSats)}</strong>
          </div>
          {active ? (
            <div data-testid={`withdrawal-card-${active.status}`}>
              <div className="aw-line"><span>Original wallet</span><strong>{active.destinationLabelSnapshot}</strong></div>
              <div className="aw-line">
                <span>{paused ? 'Manual review' : 'Scheduled broadcast'}</span>
                <strong data-testid="aw-broadcast-countdown">{paused ? 'On hold' : 'In ' + duration(broadcastMinutes)}</strong>
              </div>
              <div className="aw-line">
                <span>{cancelMinutes > 0 ? 'Earliest broadcast in' : 'Broadcast'}</span>
                <strong data-testid="aw-cancel-countdown">{cancelMinutes > 0 ? duration(cancelMinutes) : paused ? 'Confirm original wallet' : 'Available now'}</strong>
              </div>
              <div className="aw-actions">
                {alternate && !paused && (
                  <button className="btn btn-primary" disabled={busy}
                    aria-label="Switch Default to Hardware Multisig #2"
                    onClick={() => onChangeDefaultDestination(alternate.id)}>Switch to {alternate.label}</button>
                )}
                {(paused || cancelMinutes > 0) && (
                  <button className={`btn ${paused ? 'btn-primary' : 'btn-secondary'}`} disabled={busy}
                    aria-label="Cancel & Release Hold" onClick={() => onCancel(active.id)}>Cancel &amp; release hold</button>
                )}
                {!cancelMinutes && (
                  <button className="btn btn-secondary" disabled={busy} onClick={() => onBroadcast(active.id, paused)}>
                    {paused ? 'Confirm original wallet & broadcast' : 'Simulate broadcast'}
                  </button>
                )}
              </div>
            </div>
          ) : (
            <>
              <div className="aw-line"><span>Keep on Strike</span><strong>{btc(keepAmountSats)}</strong></div>
              {deposit && <div className="aw-line">
                <span>Available after keep amount</span>
                <strong data-testid="aw-after-keep">{btc(Math.max(0, availableSettledSats - keepAmountSats))}</strong>
              </div>}
              {deposit && destination?.isEligibleNow && (
                <div className="aw-line"><span>After settlement</span><strong data-testid="aw-projected">{btc(afterSettlement)}</strong></div>
              )}
              <div className="aw-line"><span>Default wallet</span><strong>{destination?.label}</strong></div>
              <div className="aw-actions">
                {deposit ? (
                  <button className="btn btn-primary" disabled={busy}
                    aria-label="Settle Deposit & Run 2 Concurrent Workers" onClick={onSettleAndRace}>
                    Settle deposit &amp; run two workers
                  </button>
                ) : activeLoanHoldSats ? (
                  <button className="btn btn-primary" onClick={() => onNavigateTab('loans')}>Review reserved payment</button>
                ) : (
                  <a className="btn btn-secondary" href="#aw-wallets">Manage wallets</a>
                )}
              </div>
            </>
          )}
        </div>
      </div>
      {feedback?.tone === 'err' && <p className="aw-error" role="alert">{feedback.text}</p>}

      {race && (
        <div className="aw-race" data-testid="aw-race">
          <div><span>Settlement event</span><strong>1 deposit</strong></div>
          {['split','merge'].map((direction,i) => (
            <React.Fragment key={direction}>
              <svg aria-hidden="true" className={'aw-' + direction} viewBox="0 0 110 80" preserveAspectRatio="none">
                <path d="M0 40 H25 C60 40 48 19 86 19 H110 M0 40 H25 C60 40 48 61 86 61 H110" />
              </svg>
              {!i && (
                <div className="aw-workers">
                  {race.workers.map((worker,index) => (
                    <div key={worker.workerId} className="aw-line" title={worker.workerId}>
                      <span>Worker {index+1}</span>
                      <b data-outcome={worker.outcome}>{workerLabels[worker.outcome]}</b>
                    </div>
                  ))}
                </div>
              )}
            </React.Fragment>
          ))}
          <div><span>Created at settlement</span><strong data-testid="aw-created">
            {race.totalQueuedCreated} withdrawal{race.totalQueuedCreated === 1 ? '' : 's'}
          </strong></div>
        </div>
      )}

      {active && (
        <div className="aw-actions aw-time">
          <span>{paused ? 'Automatic broadcast paused. You can still cancel.' : cancelMinutes > 0
            ? `Cancel within ${duration(cancelMinutes)}. Timings use the simulation clock.` : 'The cancellation window has closed.'}</span>
          {cancelMinutes > 0 && <button className="btn btn-secondary" disabled={busy}
            onClick={() => onAdvanceMinutes(cancelMinutes)}>Advance to 12h</button>}
          {!paused && broadcastMinutes > 0 && <button className="btn btn-secondary" disabled={busy}
            onClick={() => onAdvanceMinutes(broadcastMinutes)}>Advance to 24h</button>}
        </div>
      )}

      <div id="aw-wallets" className="aw-wallets">
        <div>
          <h3>Destination wallets</h3>
          {preview.destinations.map(d => (
            <div className="aw-wallet" key={d.id}>
              <div>
                <strong>{d.label}</strong>
                <span>{d.isEligibleNow ? 'Eligible' : `Locked (${d.remainingDelayHours}h left)`}</span>
                <code>{d.address}</code>
              </div>
              {d.isDefault ? <small>Default</small> : <button className="btn btn-secondary"
                disabled={busy} onClick={() => onChangeDefaultDestination(d.id)}>Set as default</button>}
            </div>
          ))}
        </div>
        <form onSubmit={addAddress}>
          <h3>Add a simulated wallet</h3>
          <label>Wallet name<input required value={newLabel} onChange={e => setNewLabel(e.target.value)} /></label>
          <label>Test address<input required value={newAddr} onChange={e => setNewAddr(e.target.value)} /></label>
          <div className="aw-actions">
            <button type="submit" className="btn btn-secondary" disabled={busy}
              aria-label="Add Address (5-Day Delay)">Add address · 5-day wait</button>
            <button type="button" className="btn btn-secondary" disabled={busy}
              aria-label="Fast-Forward Clock +5 Days" onClick={() => onAdvanceDays(5)}>Advance 5 days</button>
          </div>
        </form>
      </div>
      {preview.withdrawals.map(w => (
        <details key={w.id} className="aw-history"
          data-testid={active?.id === w.id ? undefined : `withdrawal-card-${w.status}`}>
          <summary>{w.destinationLabelSnapshot} · {btc(w.amountSats)} · {w.status.replaceAll('_', ' ').toLowerCase()}</summary>
          <p>Rule v{w.ruleVersionSnapshot} · {w.triggeredByWorker} · {w.createdAtIso}</p>
          <code>{w.destinationAddressSnapshot}</code>
          {w.pauseReason && <p>{w.pauseReason}</p>}
          {w.broadcastTxId && <code>{w.broadcastTxId}</code>}
        </details>
      ))}
      <details className="aw-history">
        <summary>Eligibility and worker details</summary>
        <p>{preview.stateCode} · {preview.explanation}</p>
        {race && <p>{race.settlementEventId} · Available after settlement {btc(race.finalAvailableSettledSats)}</p>}
        {race?.workers.map(w => <p key={w.workerId}>{w.workerId} · {w.outcome} · {w.withdrawalId} · {w.detail}</p>)}
      </details>
    </section>
  );
};
