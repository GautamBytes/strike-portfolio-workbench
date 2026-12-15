import React, { useCallback, useEffect, useState } from 'react';
import { formatBtcFromSats, formatUsdFromCents } from '../shared/format.js';
import type { WorkbenchSnapshot } from '../shared/types.js';
import { ApiError, api } from './api';
import { AutoWithdrawalView } from './components/AutoWithdrawalView';
import { LoanStressView } from './components/LoanStressView';
import { SendGloballyView } from './components/SendGloballyView';

type TabId = 'autowithdraw' | 'sendglobally' | 'loans';
const TABS: TabId[] = ['sendglobally', 'autowithdraw', 'loans'];
const titles = { sendglobally: 'Send Globally', autowithdraw: 'Withdrawals', loans: 'Loans' };

function readInitialTab(): TabId {
  const raw = new URLSearchParams(window.location.search).get('tab');
  if (raw === 'sendglobally' || raw === 'loans' || raw === 'autowithdraw') return raw;
  return 'sendglobally';
}

export const App: React.FC = () => {
  const [activeTab, setActiveTab] = useState<TabId>(readInitialTab);
  const [snapshot, setSnapshot] = useState<WorkbenchSnapshot | null>(null);
  const [epoch, setEpoch] = useState(0);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [showLedger, setShowLedger] = useState(false);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [awFeedback, setAwFeedback] = useState<{ tone: 'ok' | 'warn' | 'err'; text: string } | null>(null);
  const [sgFeedback, setSgFeedback] = useState<{ tone: 'ok' | 'warn' | 'err'; text: string } | null>(null);
  const [loanFeedback, setLoanFeedback] = useState<{ tone: 'ok' | 'warn' | 'err'; text: string } | null>(null);

  const loadSnapshot = useCallback(async () => {
    try {
      const snap = await api.getSnapshot();
      setSnapshot(snap);
      setGlobalError(null);
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : 'Failed to load workbench snapshot.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSnapshot();
  }, [loadSnapshot]);

  const selectTab = (tab: TabId) => {
    if (tab === activeTab) return;
    setActiveTab(tab);
    setAwFeedback(null);
    setSgFeedback(null);
    setLoanFeedback(null);
    setShowLedger(false);
    window.scrollTo(0, 0);
    const url = new URL(window.location.href);
    url.searchParams.set('tab', tab);
    window.history.replaceState({}, '', url.toString());
  };

  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const idx = TABS.indexOf(activeTab);
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      const next = TABS[(idx + 1) % TABS.length];
      selectTab(next);
      document.getElementById(`tab-${next}`)?.focus();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      const prev = TABS[(idx - 1 + TABS.length) % TABS.length];
      selectTab(prev);
      document.getElementById(`tab-${prev}`)?.focus();
    }
  };

  const handleReset = async () => {
    setBusy(true);
    setAwFeedback(null);
    setSgFeedback(null);
    setLoanFeedback(null);
    try {
      const snap = await api.resetDemo();
      setEpoch(n => n + 1);
      setShowLedger(false);
      window.scrollTo(0, 0);
      setSnapshot(snap);
      setGlobalError(null);
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : 'Reset failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleAdvanceClock = async (minutes: number) => {
    setBusy(true);
    try {
      setAwFeedback(null);
      setSgFeedback(null);
      setLoanFeedback(null);
      const snap = await api.advanceClock(minutes);
      setSnapshot(snap);
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : 'Clock advance failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleSetBtcPrice = async (cents: number) => {
    setBusy(true);
    try {
      const snap = await api.setBtcPrice(cents);
      setSnapshot(snap);
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : 'Price update failed.');
    } finally {
      setBusy(false);
    }
  };

  // Screen 1 handlers
  const handleSettleAndRace = async () => {
    setBusy(true);
    setAwFeedback(null);
    try {
      const res = await api.settleAndRace('dep_btc_01');
      setSnapshot(res.snapshot);
      setAwFeedback({
        tone: 'ok',
        text: `Settled dep_btc_01 and raced 2 separate worker processes: created ${res.raceOutcome.totalQueuedCreated} queued withdrawal; final available settled BTC = ${formatBtcFromSats(res.raceOutcome.finalAvailableSettledSats)}.`,
      });
    } catch (err) {
      setAwFeedback({
        tone: 'err',
        text: err instanceof Error ? err.message : 'Worker race failed.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleAddDestination = async (label: string, address: string) => {
    setBusy(true);
    setAwFeedback(null);
    try {
      const res = await api.addDestination(label, address);
      setSnapshot(res.snapshot);
      setAwFeedback({
        tone: 'warn',
        text: `Added "${res.destination.label}". Locked under the 5-day security delay until ${res.destination.eligibleAtIso.slice(0, 16).replace('T', ' ')} UTC.`,
      });
    } catch (err) {
      setAwFeedback({ tone: 'err', text: err instanceof Error ? err.message : 'Add destination failed.' });
    } finally {
      setBusy(false);
    }
  };

  const handleChangeDefaultDestination = async (destinationId: string) => {
    setBusy(true);
    setAwFeedback(null);
    try {
      const res = await api.updateAutoWithdrawalRule({ defaultDestinationId: destinationId });
      setSnapshot(res.snapshot);
      const paused = res.snapshot.autoWithdrawal.withdrawals.find(
        (w) => w.status === 'PAUSED_DESTINATION_CHANGED'
      );
      setAwFeedback({
        tone: paused ? 'warn' : 'ok',
        text: paused
          ? `Default destination updated. Queued withdrawal ${paused.id} was paused with its original destination (${paused.destinationLabelSnapshot}) pinned — never silently redirected.`
          : 'Default destination updated.',
      });
    } catch (err) {
      setAwFeedback({ tone: 'err', text: err instanceof Error ? err.message : 'Rule update failed.' });
    } finally {
      setBusy(false);
    }
  };

  const handleBroadcast = async (id: string, confirmPinned: boolean) => {
    setBusy(true);
    setAwFeedback(null);
    try {
      const res = await api.broadcastAutoWithdrawal(id, {
        idempotencyKey: `broadcast:${id}:${confirmPinned ? 'confirmed' : 'direct'}`,
        confirmPinnedDestination: confirmPinned,
      });
      setSnapshot(res.snapshot);
      setAwFeedback({
        tone: 'ok',
        text: `Simulated on-chain broadcast complete (${res.withdrawal.broadcastTxId}) to pinned ${res.withdrawal.destinationLabelSnapshot}.`,
      });
    } catch (err) {
      await loadSnapshot();
      setAwFeedback({
        tone: 'err',
        text: err instanceof ApiError ? `[HTTP ${err.status} ${err.code}] ${err.message}` : 'Broadcast failed.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleCancelWithdrawal = async (id: string) => {
    setBusy(true);
    setAwFeedback(null);
    try {
      const res = await api.cancelAutoWithdrawal(id, `cancel:${id}`);
      setSnapshot(res.snapshot);
      setAwFeedback({
        tone: 'ok',
        text: `Canceled ${id} and released ${formatBtcFromSats(res.withdrawal.amountSats)} hold back to available settled BTC.`,
      });
    } catch (err) {
      setAwFeedback({ tone: 'err', text: err instanceof Error ? err.message : 'Cancel failed.' });
    } finally {
      setBusy(false);
    }
  };

  // Screen 2 handlers
  const handleReconcile = async (transferId: string) => {
    setBusy(true);
    setSgFeedback(null);
    try {
      const res = await api.reconcileSendGlobally(transferId);
      setSnapshot(res.snapshot);
      setSgFeedback({
        tone: res.reconciledDisposition === 'PARTNER_STILL_SILENT_OUTCOME_UNKNOWN' ? 'warn' : 'ok',
        text: `Partner status endpoint reconciled (${res.reconciledDisposition}).`,
      });
    } catch (err) {
      setSgFeedback({ tone: 'err', text: err instanceof Error ? err.message : 'Reconcile failed.' });
    } finally {
      setBusy(false);
    }
  };

  const handleAttemptSecondPayout = async (transferId: string) => {
    setBusy(true);
    setSgFeedback(null);
    try {
      await api.attemptDuplicatePayout(transferId);
    } catch (err) {
      await loadSnapshot();
      setSgFeedback({
        tone: 'err',
        text: err instanceof ApiError ? `[HTTP ${err.status} ${err.code}] ${err.message}` : 'Second payout blocked.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleIssueRefund = async (transferId: string, expectedStatus: string) => {
    setBusy(true);
    setSgFeedback(null);
    try {
      const res = await api.refundSendGlobally(transferId, {
        idempotencyKey: `refund:${transferId}`,
        expectedStatus,
      });
      setSnapshot(res.snapshot);
      setSgFeedback({
        tone: 'ok',
        text: res.idempotentReplay
          ? `Idempotent replay: refund for ${res.transfer.supportRef} already issued once.`
          : `Issued verified refund of ${formatUsdFromCents(res.transfer.senderDebitUsdCents)} for ${res.transfer.supportRef}.`,
      });
    } catch (err) {
      await loadSnapshot();
      setSgFeedback({
        tone: 'err',
        text: err instanceof ApiError ? `[HTTP ${err.status} ${err.code}] ${err.message}` : 'Refund blocked.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handlePartnerSim = async (
    transferId: string,
    action:
      | 'late-confirm'
      | 'duplicate-confirm'
      | 'stale-pending'
      | 'invalid-signature'
      | 'failed-non-delivery'
  ) => {
    setBusy(true);
    setSgFeedback(null);
    try {
      const res = await api.triggerPartnerSim(transferId, action);
      setSnapshot(res.snapshot);
      const delivery = (res.partnerResult.webhookDelivery ?? {}) as {
        httpStatus?: number;
        body?: { disposition?: string; error?: string; message?: string };
      };
      const isErr = (delivery.httpStatus ?? 200) >= 400;
      setSgFeedback({
        tone: isErr || delivery.body?.disposition === 'PAYOUT_CONFLICT_REVIEW' ? 'err' : 'ok',
        text: isErr
          ? `Partner webhook returned HTTP ${delivery.httpStatus} (${delivery.body?.error ?? 'REJECTED'}): ${delivery.body?.message ?? 'Rejected safely with zero ledger changes.'}`
          : `Partner simulator delivered "${action}" -> ${delivery.body?.disposition ?? 'OK'}.`,
      });
    } catch (err) {
      setSgFeedback({ tone: 'err', text: err instanceof Error ? err.message : 'Partner sim failed.' });
    } finally {
      setBusy(false);
    }
  };

  // Screen 3 handlers
  const handleCreateQuote = async (usdAmountCents: number) => {
    setBusy(true);
    setLoanFeedback(null);
    try {
      const res = await api.createLoanQuote(usdAmountCents);
      setSnapshot(res.snapshot);
      setLoanFeedback({
        tone: 'ok',
        text: `Quoted ${formatUsdFromCents(res.quote.usdAmountCents)} = ${formatBtcFromSats(res.quote.requiredSats)} at BTC ${formatUsdFromCents(res.quote.btcSpotCentsSnapshot)}.`,
      });
    } catch (err) {
      setLoanFeedback({ tone: 'err', text: err instanceof Error ? err.message : 'Quote failed.' });
    } finally {
      setBusy(false);
    }
  };

  const handleReserveQuote = async (
    id: string,
    quoteHash: string,
    idempotencyKey: string
  ) => {
    setBusy(true);
    setLoanFeedback(null);
    try {
      const res = await api.reserveLoanQuote(id, { quoteHash, idempotencyKey });
      setSnapshot(res.snapshot);
      setLoanFeedback({
        tone: 'ok',
        text: `Reserved ${formatBtcFromSats(res.quote.requiredSats)} for this payment. Your available withdrawal balance has changed.`,
      });
    } catch (err) {
      await loadSnapshot();
      setLoanFeedback({
        tone: 'err',
        text: err instanceof ApiError ? `[HTTP ${err.status} ${err.code}] ${err.message}` : 'Reserve failed.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleCompleteQuote = async (id: string, idempotencyKey: string) => {
    setBusy(true);
    setLoanFeedback(null);
    try {
      const res = await api.completeLoanQuote(id, idempotencyKey);
      setSnapshot(res.snapshot);
      setLoanFeedback({
        tone: 'ok',
        text: res.idempotentReplay
          ? `Idempotent replay · Payment already completed. No additional funds moved.`
          : `Paid ${formatUsdFromCents(res.quote.usdAmountCents)} with ${formatBtcFromSats(res.quote.requiredSats)}.`,
      });
    } catch (err) {
      await loadSnapshot();
      setLoanFeedback({
        tone: 'err',
        text: err instanceof ApiError ? `[HTTP ${err.status} ${err.code}] ${err.message}` : 'Completion failed.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleReleaseQuote = async (
    id: string,
    idempotencyKey: string,
    reason: 'CANCELED' | 'EXPIRED'
  ) => {
    setBusy(true);
    setLoanFeedback(null);
    try {
      const res = await api.releaseLoanQuote(id, { idempotencyKey, reason });
      setSnapshot(res.snapshot);
      setLoanFeedback({
        tone: 'ok',
        text: `Released loan payment hold (${formatBtcFromSats(res.quote.requiredSats)}) back to available settled BTC (${reason}).`,
      });
    } catch (err) {
      setLoanFeedback({ tone: 'err', text: err instanceof Error ? err.message : 'Release failed.' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="app-shell">
      <header className="masthead">
        <div className="mast-inner">
          <div className="wordmark">
            <svg viewBox="0 0 36 36" width="36" height="36" aria-hidden="true" fill="currentColor">
              <path d="M3 9h14L8 25H0zm17 0h7L17 27h-7zm10 0h6L26 27h-6z"/>
            </svg>
            <div><strong>Strike <span>Workbench</span></strong>
              <small>Independent prototype · simulated funds</small>
            </div>
          </div>
          <nav className="nav" role="tablist" aria-label="Payment tools" onKeyDown={handleTabKeyDown}>
            {TABS.map(tab => <button type="button" role="tab" id={'tab-' + tab} key={tab}
              tabIndex={activeTab === tab ? 0 : -1}
              aria-selected={activeTab === tab} aria-controls={'panel-' + tab}
              onClick={() => selectTab(tab)}>{titles[tab]}</button>)}
          </nav>
          <div className="mast-actions">
            {snapshot && <button type="button" className="audit" aria-expanded={showLedger}
              onClick={() => setShowLedger(v => !v)}>
              <i data-balanced={snapshot.ledger.allPostingsBalanced} />
              {snapshot.ledger.allPostingsBalanced ? 'Ledger balanced' : 'Ledger error'}
            </button>}
            <button type="button" className="btn btn-secondary reset" aria-label="Reset Demo"
              disabled={busy} onClick={handleReset}>Reset demo</button>
          </div>
        </div>
      </header>

      <main className="main">
        {globalError && (
          <div className="feedback err" role="alert">
            {globalError}
          </div>
        )}

        {/* Collapsible Double-Entry Ledger Inspector */}
        {showLedger && snapshot && (
          <div className="panel-muted" style={{ marginBottom: '20px' }}>
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: '10px' }}>
              <div>
                <h2 className="panel-title">Double-Entry Ledger Per-Asset Balance Proof</h2>
                <p className="panel-desc" style={{ marginBottom: 0 }}>
                  Every posting group is balanced independently per asset (BTC sats, USD cents, PHP
                  centavos) with explicit clearing accounts for conversions.
                </p>
              </div>
              <div className="row">
                {snapshot.ledger.assetProofs.map((ap) => (
                  <span
                    key={ap.asset}
                    className={`pill ${ap.balanced ? 'pill-ok' : 'pill-err'} mono`}
                  >
                    {ap.asset}: D={ap.totalDebits.toLocaleString()} / C=
                    {ap.totalCredits.toLocaleString()}
                  </span>
                ))}
              </div>
            </div>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Category</th>
                    <th>Memo</th>
                    <th>Postings</th>
                  </tr>
                </thead>
                <tbody>
                  {snapshot.ledger.recentJournals.slice(0, 8).map((j) => (
                    <tr key={j.id}>
                      <td className="mono" style={{ whiteSpace: 'nowrap' }}>
                        {j.createdAtIso.slice(11, 16)} UTC
                      </td>
                      <td className="mono">{j.category}</td>
                      <td>{j.memo}</td>
                      <td className="mono" style={{ fontSize: '11.5px' }}>
                        {j.postings
                          .map(
                            (p) =>
                              `${p.direction[0]} ${p.accountId} ${p.amountMinor.toLocaleString()} ${p.asset}`
                          )
                          .join(' | ')}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {loading || !snapshot ? (
          <div className="panel">Loading Strike Portfolio Workbench…</div>
        ) : (
          <React.Fragment key={epoch}>
            {activeTab === 'autowithdraw' && (
              <div id="panel-autowithdraw" role="tabpanel" aria-labelledby="tab-autowithdraw">
                <AutoWithdrawalView
                  clockIso={snapshot.simulation.clockIso}
                  onAdvanceMinutes={handleAdvanceClock}
                  preview={snapshot.autoWithdrawal}
                  busy={busy}
                  feedback={awFeedback}
                  onSettleAndRace={handleSettleAndRace}
                  onAddDestination={handleAddDestination}
                  onChangeDefaultDestination={handleChangeDefaultDestination}
                  onBroadcast={handleBroadcast}
                  onCancel={handleCancelWithdrawal}
                  onAdvanceDays={(d) => handleAdvanceClock(d * 24 * 60)}
                  onNavigateTab={selectTab}
                />
              </div>
            )}

            {activeTab === 'sendglobally' && (
              <div id="panel-sendglobally" role="tabpanel" aria-labelledby="tab-sendglobally">
                <SendGloballyView
                  sendGlobally={snapshot.sendGlobally}
                  usdAvailableCents={snapshot.ledger.balances.usdAvailableCents}
                  busy={busy}
                  feedback={sgFeedback}
                  onReconcile={handleReconcile}
                  onAttemptSecondPayout={handleAttemptSecondPayout}
                  onIssueRefund={handleIssueRefund}
                  onPartnerSim={handlePartnerSim}
                  onAdvanceMinutes={handleAdvanceClock}
                />
              </div>
            )}

              <div id="panel-loans" hidden={activeTab !== 'loans'} role="tabpanel" aria-labelledby="tab-loans">
                <LoanStressView
                  loans={snapshot.loans}
                  btcUsdCents={snapshot.simulation.btcUsdCents}
                  availableSettledSats={snapshot.ledger.balances.btcAvailableSettledSats}
                  activeLoanHoldSats={snapshot.ledger.balances.btcLoanPaymentHoldSats}
                  busy={busy}
                  feedback={loanFeedback}
                  onCreateQuote={handleCreateQuote}
                  onReserveQuote={handleReserveQuote}
                  onCompleteQuote={handleCompleteQuote}
                  onReleaseQuote={handleReleaseQuote}
                  onNavigateTab={selectTab}
                />
              </div>
          </React.Fragment>
        )}
        {snapshot && <footer className="sim-tools">
          <div className="row">
            <span>Simulation</span>
            <time dateTime={snapshot.simulation.clockIso}>{snapshot.simulation.clockIso.slice(0, 16).replace('T', ' ')} UTC</time>
            {activeTab !== 'sendglobally' && [20, 60, 720, 1440].map(min =>
              <button className="btn btn-secondary btn-sm" disabled={busy} key={min}
                onClick={() => handleAdvanceClock(min)}>{min < 60 ? '+20m' : '+' + min / 60 + 'h'}</button>)}
          </div>
          <div className="row">
            <span>Payment rate</span><b>{formatUsdFromCents(snapshot.simulation.btcUsdCents)}</b>
            {[90,82,70].map(price => <button type="button" key={price}
              className="btn btn-secondary btn-sm" aria-pressed={snapshot.simulation.btcUsdCents === price * 100000}
              disabled={busy} onClick={() => handleSetBtcPrice(price * 100000)}>${price}k</button>)}
          </div>
        </footer>}
      </main>
    </div>
  );
};
