import React, { useCallback, useEffect, useState } from 'react';
import { formatBtcFromSats, formatUsdFromCents } from '../shared/format.js';
import type { WorkbenchSnapshot } from '../shared/types.js';
import { ApiError, api } from './api';
import { AutoWithdrawalView } from './components/AutoWithdrawalView';
import { LoanStressView } from './components/LoanStressView';
import { SendGloballyView } from './components/SendGloballyView';

type TabId = 'autowithdraw' | 'sendglobally' | 'loans';
const TABS: TabId[] = ['autowithdraw', 'sendglobally', 'loans'];

function readInitialTab(): TabId {
  const raw = new URLSearchParams(window.location.search).get('tab');
  if (raw === 'sendglobally' || raw === 'loans' || raw === 'autowithdraw') return raw;
  return 'autowithdraw';
}

export const App: React.FC = () => {
  const [activeTab, setActiveTab] = useState<TabId>(readInitialTab);
  const [snapshot, setSnapshot] = useState<WorkbenchSnapshot | null>(null);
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
    setActiveTab(tab);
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
        tone: isErr ? 'err' : 'ok',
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
        text: `Quoted ${formatUsdFromCents(res.quote.usdAmountCents)} = ${formatBtcFromSats(res.quote.requiredSats)} at BTC ${formatUsdFromCents(res.quote.btcSpotCentsSnapshot)} (hash ${res.quote.quoteHash}).`,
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
        text: `Reserved ${formatBtcFromSats(res.quote.requiredSats)} hold for ${res.quote.id}. Check Screen 1 to see sweepable BTC reduced immediately.`,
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
          ? `Idempotent replay confirmed for ${id}: returned original completed payment with zero duplicate postings.`
          : `Completed BTC-funded payment (${formatBtcFromSats(res.quote.requiredSats)} -> ${formatUsdFromCents(res.quote.usdAmountCents)}) via clearing accounts.`,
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
      <div className="proto-strip">
        <div className="proto-strip-inner">
          <span>
            <span className="proto-badge">Independent prototype · simulated funds</span> · Strike
            Portfolio Workbench · Local SQLite WAL double-entry ledger
          </span>
          <span className="proto-meta">
            Loopback only · Zero live APIs, wallets, Lightning nodes, or bank connections
          </span>
        </div>
      </div>

      <header className="topbar">
        <div className="topbar-inner">
          <div className="topbar-row">
            <div className="brand">
              <div className="brand-mark" aria-hidden="true">
                S
              </div>
              <div>
                <p className="brand-title">Strike Portfolio Workbench</p>
                <p className="brand-sub">
                  Auto-Withdrawal Preview · Send Globally Recovery · Loan Stress Preview
                </p>
              </div>
            </div>

            <div className="topbar-controls">
              {snapshot && (
                <>
                  <span className="chip">
                    <strong>{snapshot.simulation.memberName}</strong>
                    <span className="mono">{snapshot.simulation.memberHandle}</span>
                  </span>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setShowLedger((v) => !v)}
                    aria-expanded={showLedger}
                  >
                    {snapshot.ledger.allPostingsBalanced ? 'Ledger Balanced ✓' : 'Ledger Error'}
                  </button>
                </>
              )}
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={busy}
                onClick={handleReset}
              >
                Reset Demo
              </button>
            </div>
          </div>

          <nav
            className="tab-nav"
            role="tablist"
            aria-label="Workbench screens"
            onKeyDown={handleTabKeyDown}
          >
            <button
              id="tab-autowithdraw"
              role="tab"
              type="button"
              className="tab-btn"
              aria-selected={activeTab === 'autowithdraw'}
              aria-controls="panel-autowithdraw"
              onClick={() => selectTab('autowithdraw')}
            >
              1. Auto-Withdrawal Preview
            </button>
            <button
              id="tab-sendglobally"
              role="tab"
              type="button"
              className="tab-btn"
              aria-selected={activeTab === 'sendglobally'}
              aria-controls="panel-sendglobally"
              onClick={() => selectTab('sendglobally')}
            >
              2. Send Globally Transfer Recovery
            </button>
            <button
              id="tab-loans"
              role="tab"
              type="button"
              className="tab-btn"
              aria-selected={activeTab === 'loans'}
              aria-controls="panel-loans"
              onClick={() => selectTab('loans')}
            >
              3. Loan Stress Preview
            </button>
          </nav>
        </div>
      </header>

      {/* Simulation Clock & Live Market Utility Strip */}
      {snapshot && (
        <div className="sim-bar" aria-label="Simulation clock and spot price controls">
          <div className="sim-bar-inner">
            <div className="row">
              <span className="mono">
                <strong>Sim Clock:</strong>{' '}
                {snapshot.simulation.clockIso.slice(0, 16).replace('T', ' ')} UTC
              </span>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={busy}
                onClick={() => handleAdvanceClock(20)}
              >
                +20m
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={busy}
                onClick={() => handleAdvanceClock(60)}
              >
                +1h
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={busy}
                onClick={() => handleAdvanceClock(5 * 24 * 60)}
              >
                +5d
              </button>
            </div>

            <div className="row">
              <span className="mono">
                <strong>BTC Spot:</strong> {formatUsdFromCents(snapshot.simulation.btcUsdCents)}
              </span>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={busy}
                onClick={() => handleSetBtcPrice(9_000_000)}
              >
                $90k
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={busy}
                onClick={() => handleSetBtcPrice(8_200_000)}
              >
                $82k
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={busy}
                onClick={() => handleSetBtcPrice(7_000_000)}
              >
                $70k
              </button>
            </div>
          </div>
        </div>
      )}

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
          <>
            {activeTab === 'autowithdraw' && (
              <div id="panel-autowithdraw" role="tabpanel" aria-labelledby="tab-autowithdraw">
                <AutoWithdrawalView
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

            {activeTab === 'loans' && (
              <div id="panel-loans" role="tabpanel" aria-labelledby="tab-loans">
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
            )}
          </>
        )}
      </main>
    </div>
  );
};
