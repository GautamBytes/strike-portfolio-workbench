import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app.js';
import {
  DEFAULT_PARTNER_WEBHOOK_SECRET,
  DomainError,
  StrikeWorkbenchStore,
  signPartnerWebhookPayload,
} from '../src/server/db.js';
import {
  DEFAULT_LOAN_TIMELINE_EVENTS,
  STANDARD_LOAN_POLICY,
  VOLATILITY_PROOF_LOAN_POLICY,
  simulateLoanStressReplay,
} from '../src/server/loanEngine.js';
import {
  type LocalPartnerSimulatorHandle,
  startLocalPartnerSimulator,
} from '../src/server/partnerSimulator.js';

const execFileAsync = promisify(execFile);
const PROJECT_ROOT = path.resolve(import.meta.dirname, '..');

const tempDirs: string[] = [];

function createTempDbPath(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `strike-wb-${name}-`));
  tempDirs.push(dir);
  return path.join(dir, 'workbench.sqlite');
}

function assertLedgerBalanced(store: StrikeWorkbenchStore): void {
  const ledger = store.getLedgerSnapshot();
  expect(ledger.allPostingsBalanced).toBe(true);
  for (const proof of ledger.assetProofs) {
    expect(proof.totalDebits).toBe(proof.totalCredits);
    expect(proof.balanced).toBe(true);
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Shared double-entry SQLite WAL ledger & idempotency', () => {
  it('initializes SQLite in WAL mode with isolated DB path, per-asset balanced postings, and deterministic reset', () => {
    const dbPath = createTempDbPath('ledger');
    const store = new StrikeWorkbenchStore(dbPath);
    try {
      const modeRow = store.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
      expect(modeRow.journal_mode.toLowerCase()).toBe('wal');

      const snap = store.getSnapshot();
      expect(snap.ledger.allPostingsBalanced).toBe(true);
      expect(snap.ledger.assetProofs.map((p) => p.asset)).toEqual(['BTC', 'PHP', 'USD']);
      expect(snap.ledger.balances.btcDisplayedTotalSats).toBe(12_500_000);
      expect(snap.ledger.balances.btcPendingSats).toBe(4_000_000);
      expect(snap.ledger.balances.btcAvailableSettledSats).toBe(8_500_000);
      expect(snap.ledger.balances.btcAutoWithdrawHoldSats).toBe(0);
      expect(snap.ledger.balances.btcLoanPaymentHoldSats).toBe(0);

      // Mutate state then reset deterministically
      store.settlePendingDeposit('dep_btc_01');
      expect(store.getAccountBalance('member:btc:settled', 'BTC')).toBe(12_500_000);
      store.resetDemo();
      expect(store.getAccountBalance('member:btc:settled', 'BTC')).toBe(8_500_000);
      expect(store.getAccountBalance('member:btc:pending', 'BTC')).toBe(4_000_000);
      assertLedgerBalanced(store);
    } finally {
      store.close();
    }
  });

  it('replays identical idempotency keys without duplicate postings and rejects key reuse with a different payload', () => {
    const dbPath = createTempDbPath('idempotency');
    const store = new StrikeWorkbenchStore(dbPath);
    try {
      const q1 = store.createLoanPaymentQuote({ usdAmountCents: 180_000 }).quote; // 2,000,000 sats at $90k

      const first = store.reserveLoanPaymentQuote(q1.id, {
        quoteHash: q1.quoteHash,
        idempotencyKey: 'shared-idem-key-1',
      });
      expect(first.idempotentReplay).toBe(false);
      expect(store.getAccountBalance('member:btc:hold:loan_payment', 'BTC')).toBe(2_000_000);

      // Identical replay returns original result without creating a second hold
      const replay = store.reserveLoanPaymentQuote(q1.id, {
        quoteHash: q1.quoteHash,
        idempotencyKey: 'shared-idem-key-1',
      });
      expect(replay.idempotentReplay).toBe(true);
      expect(store.getAccountBalance('member:btc:hold:loan_payment', 'BTC')).toBe(2_000_000);
      expect(store.getAccountBalance('member:btc:settled', 'BTC')).toBe(6_500_000);

      // Create a second quote and try reusing same key with a DIFFERENT payload -> must fail 409 IDEMPOTENCY_KEY_CONFLICT
      const q2 = store.createLoanPaymentQuote({ usdAmountCents: 90_000 }).quote; // 1,000,000 sats at $90k
      let conflictErr: unknown = null;
      try {
        store.reserveLoanPaymentQuote(q2.id, {
          quoteHash: q2.quoteHash,
          idempotencyKey: 'shared-idem-key-1',
        });
      } catch (err) {
        conflictErr = err;
      }
      expect(conflictErr).toBeInstanceOf(DomainError);
      expect((conflictErr as DomainError).statusCode).toBe(409);
      expect((conflictErr as DomainError).code).toBe('IDEMPOTENCY_KEY_CONFLICT');
      assertLedgerBalanced(store);
    } finally {
      store.close();
    }
  });
});

describe('Screen 1 — Auto-Withdrawal Preview, worker concurrency race, pinning, and 5-day delay', () => {
  it('starts above threshold on displayed balance while eligible settled BTC waits, then proves two real OS worker processes create exactly one queued sweep and one hold', async () => {
    const dbPath = createTempDbPath('aw-race');
    const store = new StrikeWorkbenchStore(dbPath);
    try {
      const initial = store.getAutoWithdrawalPreview();
      expect(initial.displayedTotalSats).toBe(12_500_000);
      expect(initial.availableSettledSats).toBe(8_500_000);
      expect(initial.pendingSats).toBe(4_000_000);
      expect(initial.rule.thresholdSats).toBe(10_000_000);
      expect(initial.stateCode).toBe('WAITING_FOR_SETTLEMENT');

      // Settle pending deposit so settled BTC rises to 12,500,000 sats
      store.settlePendingDeposit('dep_btc_01');
      expect(store.getAccountBalance('member:btc:settled', 'BTC')).toBe(12_500_000);

      // Run TWO separate OS worker processes concurrently against the same SQLite WAL database
      const builtWorker = path.join(PROJECT_ROOT, 'dist', 'server', 'server', 'workerCli.js');
      const useBuilt = fs.existsSync(builtWorker);
      const cmd = useBuilt ? process.execPath : path.join(PROJECT_ROOT, 'node_modules', '.bin', 'tsx');
      const argsPrefix = useBuilt
        ? [builtWorker]
        : [path.join(PROJECT_ROOT, 'src', 'server', 'workerCli.ts')];

      const runWorker = async (workerId: string) => {
        const { stdout } = await execFileAsync(cmd, [...argsPrefix, 'dep_btc_01', workerId], {
          cwd: PROJECT_ROOT,
          env: { ...process.env, STRIKE_WORKBENCH_DB: dbPath },
          timeout: 15_000,
        });
        return JSON.parse(stdout.trim()) as {
          workerId: string;
          outcome: string;
          withdrawalId: string | null;
          amountSats: number;
        };
      };

      const [w1, w2] = await Promise.all([runWorker('worker-alpha'), runWorker('worker-beta')]);
      const outcomes = [w1.outcome, w2.outcome].sort();
      expect(outcomes).toEqual(['CREATED_RESERVATION', 'IDEMPOTENT_REPLAY']);
      expect(w1.withdrawalId).toBeTruthy();
      expect(w1.withdrawalId).toBe(w2.withdrawalId);

      // Verify SQLite persisted rows & exact balances (zero negative balance, single reservation)
      const wdCount = store.db
        .prepare('SELECT COUNT(*) AS c FROM auto_withdrawals')
        .get() as { c: number };
      expect(wdCount.c).toBe(1);
      expect(store.getAccountBalance('member:btc:hold:autowithdraw', 'BTC')).toBe(10_000_000);
      expect(store.getAccountBalance('member:btc:settled', 'BTC')).toBe(2_500_000);
      assertLedgerBalanced(store);
    } finally {
      store.close();
    }
  });

  it('pins destination snapshot when default changes, enforces 5-day new-address delay, and releases canceled hold exactly once', () => {
    const dbPath = createTempDbPath('aw-pin-delay');
    const store = new StrikeWorkbenchStore(dbPath);
    try {
      store.settlePendingDeposit('dep_btc_01');
      const created = store.processSettlementForAutoWithdrawal('dep_btc_01', 'worker-alpha');
      expect(created.outcome).toBe('CREATED_RESERVATION');
      const wdId = created.withdrawalId!;

      store.updateAutoWithdrawalRule({ defaultDestinationId: 'dest_cold_02' });
      // Add a new hardware address -> unavailable until exact 5-day (7200 min) delay passes
      const added = store.addDestination('Coldcard Q Backup', 'bc1q0newbackupaddress999888777666555444333');
      expect(added.destination.isEligibleNow).toBe(false);
      expect(added.destination.remainingDelayHours).toBe(120);

      // Advance 5 days minus 1 minute (7199m) -> still ineligible
      store.advanceClock(7199);
      let dest = store
        .getAutoWithdrawalPreview()
        .destinations.find((d) => d.id === added.destination.id)!;
      expect(dest.isEligibleNow).toBe(false);

      // Advance final 1 minute -> exact 5 days -> eligible!
      store.advanceClock(1);
      dest = store
        .getAutoWithdrawalPreview()
        .destinations.find((d) => d.id === added.destination.id)!;
      expect(dest.isEligibleNow).toBe(true);

      // A paused withdrawal stays pinned even after its original broadcast deadline.
      const preview = store.getAutoWithdrawalPreview();
      const wd = preview.withdrawals.find((w) => w.id === wdId)!;
      expect(wd.status).toBe('PAUSED_DESTINATION_CHANGED');
      expect(wd.destinationIdSnapshot).toBe('dest_cold_01'); // Original destination pinned!
      expect(wd.ruleVersionSnapshot).toBe(1);
      expect(preview.rule.ruleVersion).toBe(2);
      expect(preview.stateCode).toBe('PAUSED_DESTINATION_REVIEW');

      // Broadcast without explicit confirmation fails 409
      expect(() =>
        store.broadcastAutoWithdrawal(wdId, {
          idempotencyKey: 'bcast-unconfirmed',
          confirmPinnedDestination: false,
        })
      ).toThrowError(DomainError);

      // Cancel releases hold ONCE (idempotent replay does not double-credit!)
      const cancel1 = store.cancelAutoWithdrawal(wdId, 'cancel-key-1');
      expect(cancel1.idempotentReplay).toBe(false);
      expect(store.getAccountBalance('member:btc:hold:autowithdraw', 'BTC')).toBe(0);
      expect(store.getAccountBalance('member:btc:settled', 'BTC')).toBe(12_500_000);

      const cancel2 = store.cancelAutoWithdrawal(wdId, 'cancel-key-1');
      expect(cancel2.idempotentReplay).toBe(true);
      expect(store.getAccountBalance('member:btc:settled', 'BTC')).toBe(12_500_000);
      assertLedgerBalanced(store);
    } finally {
      store.close();
    }
  });

  it('rechecks destination eligibility and hold funds before simulated broadcast, and blocks sweeping to an unmatured address', () => {
    const dbPath = createTempDbPath('aw-broadcast-recheck');
    const store = new StrikeWorkbenchStore(dbPath);
    try {
      store.settlePendingDeposit('dep_btc_01');
      // Add new address (in 5-day lock) and switch default to it before settling/processing -> worker must hold off!
      const newDest = store.addDestination('Fresh Hardware Key', 'bc1qfreshkey0000000000000000000000000001');
      store.updateAutoWithdrawalRule({ defaultDestinationId: newDest.destination.id });

      const blocked = store.processSettlementForAutoWithdrawal('dep_btc_01', 'worker-alpha');
      expect(blocked.withdrawalId).toBeNull();
      expect(blocked.detail).toMatch(/5-day security delay/);
      expect(store.getAccountBalance('member:btc:hold:autowithdraw', 'BTC')).toBe(0);

      // Switch back to matured dest_cold_01, queue sweep, then broadcast idempotently once
      store.updateAutoWithdrawalRule({ defaultDestinationId: 'dest_cold_01' });
      const created = store.processSettlementForAutoWithdrawal('dep_btc_01', 'worker-alpha');
      expect(created.outcome).toBe('CREATED_RESERVATION');
      const wdId = created.withdrawalId!;

      store.advanceClock(720);
      const b1 = store.broadcastAutoWithdrawal(wdId, {
        idempotencyKey: 'bcast-valid-1',
        confirmPinnedDestination: false,
      });
      expect(b1.idempotentReplay).toBe(false);
      expect(b1.withdrawal.status).toBe('BROADCAST_SIMULATED');
      expect(store.getAccountBalance('member:btc:hold:autowithdraw', 'BTC')).toBe(0);
      expect(store.getAccountBalance('system:btc:onchain_outbox', 'BTC')).toBe(10_000_000);

      // Replaying broadcast returns original result without double-sending
      const b2 = store.broadcastAutoWithdrawal(wdId, {
        idempotencyKey: 'bcast-valid-1',
        confirmPinnedDestination: false,
      });
      expect(b2.idempotentReplay).toBe(true);
      expect(store.getAccountBalance('system:btc:onchain_outbox', 'BTC')).toBe(10_000_000);
      assertLedgerBalanced(store);
    } finally {
      store.close();
    }
  });
});

describe('Screen 2 — Send Globally Transfer Recovery & local HMAC-SHA256 partner simulator', () => {
  async function startTestServers(dbPath: string): Promise<{
    store: StrikeWorkbenchStore;
    apiUrl: string;
    partner: LocalPartnerSimulatorHandle;
    closeAll: () => Promise<void>;
  }> {
    const store = new StrikeWorkbenchStore(dbPath);
    let partnerRef: LocalPartnerSimulatorHandle | null = null;
    const app = createApp(store, {
      webhookSecret: DEFAULT_PARTNER_WEBHOOK_SECRET,
      onResetPartner: () => partnerRef?.reset(),
    });
    const apiServer = http.createServer(app);
    await new Promise<void>((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
    const apiPort = (apiServer.address() as { port: number }).port;
    const apiUrl = `http://127.0.0.1:${apiPort}`;

    const partner = await startLocalPartnerSimulator({
      port: 0,
      webhookTargetUrl: `${apiUrl}/api/webhooks/partner`,
      webhookSecret: DEFAULT_PARTNER_WEBHOOK_SECRET,
    });
    partnerRef = partner;
    store.partnerBaseUrl = partner.baseUrl;

    return {
      store,
      apiUrl,
      partner,
      closeAll: async () => {
        await partner.close();
        await new Promise<void>((resolve) => apiServer.close(() => resolve()));
        store.close();
      },
    };
  }

  it('enforces exact estimate/escalation boundaries, blocks premature refund and second payout, rejects forged HMAC, handles late/duplicate/stale webhooks, and proves verified refund path', async () => {
    const dbPath = createTempDbPath('sg-recovery');
    const { store, apiUrl, partner, closeAll } = await startTestServers(dbPath);
    try {
      // 1. Exact time boundaries on tx_sg_01 (clock starts 10:00Z, delivery estimate = 10:05Z (+5m), escalation = 11:05Z (+65m))
      expect(
        store.getSendGloballyState().transfers.find((t) => t.id === 'tx_sg_01')!.effectiveStatus
      ).toBe('LIGHTNING_SETTLED_DISPATCHED');

      store.advanceClock(5); // 10:05Z exact estimate boundary -> still dispatched
      expect(
        store.getSendGloballyState().transfers.find((t) => t.id === 'tx_sg_01')!.effectiveStatus
      ).toBe('LIGHTNING_SETTLED_DISPATCHED');

      store.advanceClock(1); // 10:06Z (+6m) -> Awaiting payout confirmation
      expect(
        store.getSendGloballyState().transfers.find((t) => t.id === 'tx_sg_01')!.effectiveStatus
      ).toBe('AWAITING_PAYOUT_CONFIRMATION');

      store.advanceClock(59); // 11:05Z (+65m exact escalation boundary) -> still awaiting
      expect(
        store.getSendGloballyState().transfers.find((t) => t.id === 'tx_sg_01')!.effectiveStatus
      ).toBe('AWAITING_PAYOUT_CONFIRMATION');

      store.advanceClock(1); // 11:06Z (+66m) -> Escalated past estimate + 1h
      expect(
        store.getSendGloballyState().transfers.find((t) => t.id === 'tx_sg_01')!.effectiveStatus
      ).toBe('ESCALATED_PARTNER_SILENT');

      // 2. While outcome is unknown: reconcile via real partner GET endpoint, block 2nd payout and premature refund
      const recResp = await fetch(`${apiUrl}/api/send-globally/tx_sg_01/reconcile`, {
        method: 'POST',
      });
      expect(recResp.status).toBe(200);
      const recJson = (await recResp.json()) as { reconciledDisposition: string };
      expect(recJson.reconciledDisposition).toBe('PARTNER_STILL_SILENT_OUTCOME_UNKNOWN');

      const dupPayoutResp = await fetch(`${apiUrl}/api/send-globally/tx_sg_01/duplicate-payout`, {
        method: 'POST',
      });
      expect(dupPayoutResp.status).toBe(409);

      const prematureRefundResp = await fetch(`${apiUrl}/api/send-globally/tx_sg_01/refund`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idempotencyKey: 'premature-refund-1' }),
      });
      expect(prematureRefundResp.status).toBe(409);

      // 3. Invalid HMAC-SHA256 signature rejected with 401 and zero ledger mutation
      const phpBefore = store.getAccountBalance('recipient:ph:confirmed_payout', 'PHP');
      const invalidResp = await fetch(
        `${partner.baseUrl}/partner/v1/payouts/PH-PAY-9012/emit-invalid-signature`,
        { method: 'POST' }
      );
      const invalidJson = (await invalidResp.json()) as {
        webhookDelivery: { httpStatus: number };
      };
      expect(invalidJson.webhookDelivery.httpStatus).toBe(401);
      expect(store.getAccountBalance('recipient:ph:confirmed_payout', 'PHP')).toBe(phpBefore);

      // 4. Late valid PAYOUT_CONFIRMED arrives while recovery action is open
      const lateConfirmResp = await fetch(
        `${partner.baseUrl}/partner/v1/payouts/PH-PAY-9012/emit-confirmed`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }
      );
      const lateConfirmJson = (await lateConfirmResp.json()) as {
        webhookDelivery: { httpStatus: number; body: { disposition: string } };
      };
      expect(lateConfirmJson.webhookDelivery.httpStatus).toBe(200);
      expect(lateConfirmJson.webhookDelivery.body.disposition).toBe('APPLIED_CONFIRMED_PAYOUT');
      expect(store.getAccountBalance('recipient:ph:confirmed_payout', 'PHP')).toBe(2_900_000);

      // Stale refund action attempted after late confirmation fails 409 without ledger mutation
      const usdBefore = store.getAccountBalance('member:usd:settled', 'USD');
      const staleRefundResp = await fetch(`${apiUrl}/api/send-globally/tx_sg_01/refund`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idempotencyKey: 'stale-refund-after-confirm' }),
      });
      expect(staleRefundResp.status).toBe(409);
      expect(store.getAccountBalance('member:usd:settled', 'USD')).toBe(usdBefore);

      // 5. Identical PAYOUT_CONFIRMED delivered twice -> ignored idempotently, zero duplicate PHP payout
      const dupEventResp = await fetch(
        `${partner.baseUrl}/partner/v1/payouts/PH-PAY-9012/emit-confirmed`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ replayDuplicate: true }),
        }
      );
      const dupEventJson = (await dupEventResp.json()) as {
        webhookDelivery: { httpStatus: number; body: { disposition: string } };
      };
      expect(dupEventJson.webhookDelivery.httpStatus).toBe(200);
      expect(dupEventJson.webhookDelivery.body.disposition).toBe('DUPLICATE_EVENT_IGNORED');
      expect(store.getAccountBalance('recipient:ph:confirmed_payout', 'PHP')).toBe(2_900_000);

      // 6. Stale PAYOUT_PENDING arriving after CONFIRMED_PAYOUT cannot regress terminal state
      const stalePendingResp = await fetch(
        `${partner.baseUrl}/partner/v1/payouts/PH-PAY-9012/emit-stale-pending`,
        { method: 'POST' }
      );
      const stalePendingJson = (await stalePendingResp.json()) as {
        webhookDelivery: { httpStatus: number; body: { disposition: string } };
      };
      expect(stalePendingJson.webhookDelivery.httpStatus).toBe(200);
      expect(stalePendingJson.webhookDelivery.body.disposition).toBe(
        'IGNORED_TERMINAL_STATE_IMMUTABLE'
      );
      const tx1Final = store.getSendGloballyState().transfers.find((t) => t.id === 'tx_sg_01')!;
      expect(tx1Final.status).toBe('CONFIRMED_PAYOUT');
      expect(tx1Final.terminalOutcome).toBe('CONFIRMED_PAYOUT');

      // 7. Dedicated Refund Path on tx_sg_02 ($250 -> ₱14,500)
      const prematureTx2 = await fetch(`${apiUrl}/api/send-globally/tx_sg_02/refund`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idempotencyKey: 'tx2-premature' }),
      });
      expect(prematureTx2.status).toBe(409);

      // Authoritative non-delivery + funded recoverable balance via partner webhook
      const failResp = await fetch(
        `${partner.baseUrl}/partner/v1/payouts/PH-PAY-9019/emit-failed-non-delivery`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }
      );
      const failJson = (await failResp.json()) as {
        webhookDelivery: { httpStatus: number; body: { disposition: string } };
      };
      expect(failJson.webhookDelivery.httpStatus).toBe(200);
      expect(failJson.webhookDelivery.body.disposition).toBe('APPLIED_FAILED_REFUND_ELIGIBLE');

      const usdBeforeRefund = store.getAccountBalance('member:usd:settled', 'USD');
      const refundResp = await fetch(`${apiUrl}/api/send-globally/tx_sg_02/refund`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idempotencyKey: 'tx2-verified-refund' }),
      });
      expect(refundResp.status).toBe(200);
      expect(store.getAccountBalance('member:usd:settled', 'USD')).toBe(usdBeforeRefund + 25_000);

      // Late confirmation after REFUNDED must NOT regress terminal REFUNDED state!
      const rawLateAfterRefund = JSON.stringify({
        partnerEventId: 'evt_late_after_refund',
        partnerRef: 'PH-PAY-9019',
        eventType: 'PAYOUT_CONFIRMED',
        note: 'Impossible late confirm after refund',
      });
      const sig = signPartnerWebhookPayload(rawLateAfterRefund, DEFAULT_PARTNER_WEBHOOK_SECRET);
      const resAfterRefund = store.processPartnerWebhook(
        rawLateAfterRefund,
        sig,
        DEFAULT_PARTNER_WEBHOOK_SECRET
      );
      expect(resAfterRefund.disposition).toBe('IGNORED_TERMINAL_STATE_IMMUTABLE');
      expect(
        store.getSendGloballyState().transfers.find((t) => t.id === 'tx_sg_02')!.terminalOutcome
      ).toBe('REFUNDED');
      assertLedgerBalanced(store);
    } finally {
      await closeAll();
    }
  });

  it('blocks refund when partner reports non-delivery without a funded recoverable balance', () => {
    const dbPath = createTempDbPath('sg-unfunded-refund');
    const store = new StrikeWorkbenchStore(dbPath);
    try {
      const rawBody = JSON.stringify({
        partnerEventId: 'evt_unfunded_fail_01',
        partnerRef: 'PH-PAY-9019',
        eventType: 'PAYOUT_FAILED_NON_DELIVERY',
        nonDeliveryConfirmed: true,
        recoverableFunded: false,
        note: 'Non-delivery reported but partner recoverable settlement not yet funded',
      });
      const sig = signPartnerWebhookPayload(rawBody, DEFAULT_PARTNER_WEBHOOK_SECRET);
      const res = store.processPartnerWebhook(rawBody, sig, DEFAULT_PARTNER_WEBHOOK_SECRET);
      expect(res.accepted).toBe(false);
      expect(res.disposition).toBe('HELD_UNVERIFIED_NON_DELIVERY_OR_UNFUNDED');

      const tx2 = store.getSendGloballyState().transfers.find((t) => t.id === 'tx_sg_02')!;
      expect(tx2.recoverableFundedUsdCents).toBe(0);
      expect(tx2.refundEligible).toBe(false);

      expect(() =>
        store.issueSendGloballyRefund('tx_sg_02', { idempotencyKey: 'unfunded-refund-1' })
      ).toThrowError(DomainError);
      assertLedgerBalanced(store);
    } finally {
      store.close();
    }
  });
});

describe('Screen 3 — Loan Stress Preview boundaries, stale quote rejection, and cross-screen hold', () => {
  it('verifies Standard (50%/65%/70%/72h/85%) vs Volatility-Proof (40%/no price liquidation/10d grace) exact boundaries', () => {
    // 1. Default deterministic replay scenario
    const replay = simulateLoanStressReplay(DEFAULT_LOAN_TIMELINE_EVENTS);
    expect(replay.policies.standard.maxInitialLtvBps).toBe(5000);
    expect(replay.policies.volatilityProof.maxInitialLtvBps).toBe(4000);

    // Day 0 origination
    expect(replay.steps[0].standard.ltvBps).toBe(5000);
    expect(replay.steps[0].volatilityProof.ltvBps).toBe(4000);

    // Day 5: -30% BTC price shock -> Standard hits 71.43% MARGIN_CALL_70, VP stays ACTIVE (57.14%)
    expect(replay.steps[1].standard.status).toBe('MARGIN_CALL_70');
    expect(replay.steps[1].standard.ltvBps).toBe(7143);
    expect(replay.steps[1].standard.marginCallDeadlineIso).toBe('2026-12-09T12:00:00.000Z');
    expect(replay.steps[1].volatilityProof.status).toBe('ACTIVE');
    expect(replay.steps[1].volatilityProof.ltvBps).toBe(5714);

    // Day 6: $10,000 partial principal repayment cures Standard margin call (64.29% <= 65.00%)
    expect(replay.steps[2].standard.status).toBe('ACTIVE');
    expect(replay.steps[2].standard.ltvBps).toBe(6429);
    expect(replay.steps[2].standard.marginCallDeadlineIso).toBeNull();

    // Day 15: Missed payment -> 10-day grace
    expect(replay.steps[3].volatilityProof.status).toBe('PAYMENT_OVERDUE_GRACE');
    expect(replay.steps[3].volatilityProof.graceDeadlineIso).toBe('2026-12-26T12:00:00.000Z');

    // Day 25 exact 10d 0h 0m -> still within grace!
    expect(replay.steps[4].volatilityProof.status).toBe('PAYMENT_OVERDUE_GRACE');
    expect(replay.steps[4].volatilityProof.liquidatedSatsThisStep).toBe(0);

    // Day 25 + 1m -> grace expired -> partial collateral liquidation!
    expect(replay.steps[5].volatilityProof.status).toBe('PARTIAL_LIQUIDATION_PAYMENT_DEFAULT');
    expect(replay.steps[5].volatilityProof.liquidatedSatsThisStep).toBeGreaterThan(0);

    // 2. Exact 65% warning, 70% margin call, 72h exact vs 72h+1m expiration, and 85% immediate partial liquidation
    const boundaryReplay = simulateLoanStressReplay(
      [
        {
          id: 'orig',
          day: 0,
          timestampIso: '2026-12-01T00:00:00Z',
          type: 'ORIGINATION',
          label: 'Originate at $100k',
          btcUsdCents: 10_000_000,
        },
        {
          // Standard principal $100k, collateral 2 BTC. Just above the 65% warning threshold
          id: 'warn65',
          day: 1,
          timestampIso: '2026-12-02T00:00:00Z',
          type: 'PRICE_CHANGE',
          label: 'Just above 65% LTV',
          btcUsdCents: 7_692_307,
        },
        {
          // At $71,428.57 => collateral $142,857.14 => LTV = 70.00%
          id: 'mc70',
          day: 2,
          timestampIso: '2026-12-03T00:00:00Z',
          type: 'PRICE_CHANGE',
          label: 'Exact 70% Margin Call',
          btcUsdCents: 7_142_857,
        },
        {
          // Exact 72h later -> still in cure window
          id: 'mc72h_exact',
          day: 5,
          timestampIso: '2026-12-06T00:00:00Z',
          type: 'TIME_ELAPSED',
          label: 'Exact 72h boundary',
          btcUsdCents: 7_142_857,
        },
        {
          // 72h + 1m later -> margin call expires -> partial liquidation
          id: 'mc72h_expired',
          day: 5,
          timestampIso: '2026-12-06T00:01:00Z',
          type: 'TIME_ELAPSED',
          label: '72h + 1m expired',
          btcUsdCents: 7_142_857,
        },
      ],
      { standardPrincipalUsdCents: 10_000_000, volatilityProofPrincipalUsdCents: 8_000_000 }
    );
    expect(boundaryReplay.steps[1].standard.ltvBps).toBe(6500);
    expect(boundaryReplay.steps[1].standard.status).toBe('WARNING_65');
    expect(boundaryReplay.steps[2].standard.ltvBps).toBe(7000);
    expect(boundaryReplay.steps[2].standard.status).toBe('MARGIN_CALL_70');
    expect(boundaryReplay.steps[3].standard.status).toBe('MARGIN_CALL_70');
    expect(boundaryReplay.steps[4].standard.status).toBe('PARTIAL_LIQUIDATION_MARGIN_EXPIRED');
    expect(boundaryReplay.steps[4].standard.ltvBps).toBeLessThanOrEqual(6500);

    // 3. Exact 85% immediate partial liquidation on Standard while Volatility-Proof survives extreme crash
    const crashReplay = simulateLoanStressReplay([
      {
        id: 'orig',
        day: 0,
        timestampIso: '2026-12-01T00:00:00Z',
        type: 'ORIGINATION',
        label: 'Originate',
        btcUsdCents: 10_000_000,
      },
      {
        // At $58,823.52 => collateral $117,647.04 => Standard LTV = 85.00%; VP LTV = 68.00%
        id: 'liq85',
        day: 1,
        timestampIso: '2026-12-02T00:00:00Z',
        type: 'PRICE_CHANGE',
        label: '85% crash',
        btcUsdCents: 5_882_352,
      },
      {
        // Even at $40,000 (-60%), Volatility-Proof has ZERO price-triggered liquidation
        id: 'crash60',
        day: 2,
        timestampIso: '2026-12-03T00:00:00Z',
        type: 'PRICE_CHANGE',
        label: '-60% crash',
        btcUsdCents: 4_000_000,
      },
    ]);
    expect(crashReplay.steps[1].standard.status).toBe('PARTIAL_LIQUIDATION_LTV_85');
    expect(crashReplay.steps[1].standard.liquidatedSatsThisStep).toBeGreaterThan(0);
    expect(crashReplay.steps[1].standard.ltvBps).toBeLessThanOrEqual(6500);
    expect(crashReplay.steps[1].volatilityProof.status).toBe('ACTIVE');
    expect(crashReplay.steps[2].volatilityProof.status).toBe('ACTIVE');
    expect(crashReplay.steps[2].volatilityProof.liquidatedSatsThisStep).toBe(0);
    expect(STANDARD_LOAN_POLICY.liquidationLtvBps).toBe(8500);
    expect(VOLATILITY_PROOF_LOAN_POLICY.liquidationLtvBps).toBeNull();

    // 4. Reject origination exceeding 50% (Standard) or 40% (Volatility-Proof) max initial LTV
    expect(() =>
      simulateLoanStressReplay(DEFAULT_LOAN_TIMELINE_EVENTS, {
        standardPrincipalUsdCents: 10_200_000, // 51% LTV > 50% max
      })
    ).toThrowError(/exceeds Standard Bitcoin-Backed Term Loan max initial LTV/);
    expect(() =>
      simulateLoanStressReplay(DEFAULT_LOAN_TIMELINE_EVENTS, {
        volatilityProofPrincipalUsdCents: 8_200_000, // 41% LTV > 40% max
      })
    ).toThrowError(/exceeds Volatility-Proof Term Loan max initial LTV/);
  });

  it('rejects stale quotes on price or balance change, mirrors loan hold live on Screen 1, executes once, and releases canceled/expired holds cleanly', () => {
    const dbPath = createTempDbPath('loan-exec-hold');
    const store = new StrikeWorkbenchStore(dbPath);
    try {
      // Settle deposit first so member has 12,500,000 sats settled (above 10,000,000 threshold)
      store.settlePendingDeposit('dep_btc_01');
      expect(store.getAutoWithdrawalPreview().sweepableNowSats).toBe(10_000_000);

      // 1. Stale quote due to BTC spot price change in another tab -> 409 + zero mutation
      const qPrice = store.createLoanPaymentQuote({ usdAmountCents: 270_000 }).quote; // $2,700 = 3,000,000 sats at $90k
      store.setBtcSpotPrice(8_200_000); // $82k
      expect(() =>
        store.reserveLoanPaymentQuote(qPrice.id, {
          quoteHash: qPrice.quoteHash,
          idempotencyKey: 'stale-price-key',
        })
      ).toThrowError(/Stale quote rejected: BTC spot price moved/);
      expect(store.getAccountBalance('member:btc:hold:loan_payment', 'BTC')).toBe(0);

      // Reset to test stale quote due to available balance change (simulate Screen 1 sweep mutating settled BTC while quote is open!)
      store.resetDemo();
      const qBal = store.createLoanPaymentQuote({ usdAmountCents: 180_000 }).quote; // snapshotted at 8,500,000 settled sats
      store.settlePendingDeposit('dep_btc_01'); // available settled BTC jumps from 8.5M -> 12.5M while qBal is still PREVIEW!
      expect(() =>
        store.reserveLoanPaymentQuote(qBal.id, {
          quoteHash: qBal.quoteHash,
          idempotencyKey: 'stale-bal-key',
        })
      ).toThrowError(/Stale quote rejected: available settled BTC changed/);
      expect(store.getAccountBalance('member:btc:hold:loan_payment', 'BTC')).toBe(0);

      // 2. Refresh quote ($2,700 = 3,000,000 sats), reserve hold -> verify immediate Screen 1 impact!
      const qFresh = store.createLoanPaymentQuote({ usdAmountCents: 270_000 }).quote;
      expect(qFresh.requiredSats).toBe(3_000_000);
      store.reserveLoanPaymentQuote(qFresh.id, {
        quoteHash: qFresh.quoteHash,
        idempotencyKey: 'reserve-fresh-1',
      });

      const awPreview = store.getAutoWithdrawalPreview();
      expect(awPreview.activeLoanHoldSats).toBe(3_000_000);
      expect(awPreview.availableSettledSats).toBe(9_500_000); // Below 10,000,000 threshold!
      expect(awPreview.sweepableNowSats).toBe(0);
      expect(awPreview.stateCode).toBe('HELD_BY_LOAN_RESERVATION');

      // 3. Complete payment TWICE with same idempotency key -> executes ONCE!
      const comp1 = store.completeLoanPaymentQuote(qFresh.id, 'complete-fresh-1');
      expect(comp1.idempotentReplay).toBe(false);
      expect(comp1.quote.status).toBe('COMPLETED');
      expect(store.getAccountBalance('member:btc:hold:loan_payment', 'BTC')).toBe(0);
      expect(store.getAccountBalance('loan:usd:repayments', 'USD')).toBe(270_000);
      expect(store.getAccountBalance('clearing:fx:btc_usd', 'BTC')).toBe(3_000_000);

      const comp2 = store.completeLoanPaymentQuote(qFresh.id, 'complete-fresh-1');
      expect(comp2.idempotentReplay).toBe(true);
      expect(store.getAccountBalance('loan:usd:repayments', 'USD')).toBe(270_000);

      // 4. Canceled hold release: reserve and cancel cleanly once
      const qCancel = store.createLoanPaymentQuote({ usdAmountCents: 90_000 }).quote; // 1,000,000 sats
      store.reserveLoanPaymentQuote(qCancel.id, {
        quoteHash: qCancel.quoteHash,
        idempotencyKey: 'reserve-cancel-1',
      });
      expect(store.getAccountBalance('member:btc:hold:loan_payment', 'BTC')).toBe(1_000_000);
      store.releaseLoanPaymentHold(qCancel.id, {
        idempotencyKey: 'release-cancel-1',
        reason: 'CANCELED',
      });
      expect(store.getAccountBalance('member:btc:hold:loan_payment', 'BTC')).toBe(0);
      expect(store.getAccountBalance('member:btc:settled', 'BTC')).toBe(9_500_000);

      // 5. Expired hold release: reserve a quote, advance clock +6m past 5m TTL, try completing -> 409 + clean release once
      const qExp = store.createLoanPaymentQuote({ usdAmountCents: 90_000 }).quote; // 1,000,000 sats
      store.reserveLoanPaymentQuote(qExp.id, {
        quoteHash: qExp.quoteHash,
        idempotencyKey: 'reserve-exp-1',
      });
      expect(store.getAccountBalance('member:btc:hold:loan_payment', 'BTC')).toBe(1_000_000);
      store.advanceClock(6);

      expect(() => store.completeLoanPaymentQuote(qExp.id, 'complete-exp-1')).toThrowError(
        /expired; reserved BTC hold was released cleanly/
      );
      expect(store.getAccountBalance('member:btc:hold:loan_payment', 'BTC')).toBe(0);
      expect(store.getAccountBalance('member:btc:settled', 'BTC')).toBe(9_500_000);

      // Retrying completion of already-expired quote must still fail 409 without double-releasing
      expect(() => store.completeLoanPaymentQuote(qExp.id, 'complete-exp-1')).toThrowError(
        DomainError
      );
      expect(store.getAccountBalance('member:btc:settled', 'BTC')).toBe(9_500_000);
      assertLedgerBalanced(store);
    } finally {
      store.close();
    }
  });
});
