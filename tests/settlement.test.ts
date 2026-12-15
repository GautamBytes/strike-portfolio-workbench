import { afterEach, beforeEach, expect, it } from 'vitest';
import { DEFAULT_PARTNER_WEBHOOK_SECRET as key, StrikeWorkbenchStore, signPartnerWebhookPayload } from '../src/server/db.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let db: StrikeWorkbenchStore;
let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'strike-settle-'));
  db = new StrikeWorkbenchStore(join(folder, 'db.sqlite'));
});
afterEach(() => { db.close(); rmSync(folder, { recursive: true, force: true }); });

function notice(id: string, type = 'PAYOUT_FAILED_NON_DELIVERY') {
  const body = JSON.stringify({ partnerRef: 'PH-PAY-9019', partnerEventId: id, eventType: type,
    nonDeliveryConfirmed: type === 'PAYOUT_FAILED_NON_DELIVERY', recoverableFunded: type === 'PAYOUT_FAILED_NON_DELIVERY' });
  return db.processPartnerWebhook(body, signPartnerWebhookPayload(body, key), key);
}

it('funds one refund even if the partner resends with a new event ID', () => {
  const first = notice('notice-1');
  const funded = db.getLedgerSnapshot();
  expect(notice('notice-2').accepted).toBe(false);
  expect(db.getLedgerSnapshot()).toEqual(funded);
  db.issueSendGloballyRefund(first.transfer.id, { idempotencyKey: 'refund' });
  expect(db.getLedgerSnapshot().balances.usdRecoverableCents).toBe(0);
});

it('holds conflicting reports for review without another payment or refund', () => {
  const first = notice('funded');
  const funded = db.getLedgerSnapshot();
  const contradictory = notice('paid', 'PAYOUT_CONFIRMED');
  expect(contradictory.transfer.status).toBe('PAYOUT_CONFLICT_REVIEW');
  expect(contradictory.transfer.refundEligible).toBe(false);
  expect(notice('failed-again').accepted).toBe(false);
  expect(() => db.issueSendGloballyRefund(first.transfer.id, { idempotencyKey: 'refund' })).toThrow();
  expect(() => db.attemptDuplicatePayout(first.transfer.id)).toThrow();
  expect(db.getLedgerSnapshot()).toEqual(funded);
});

function queue() {
  db.settlePendingDeposit('dep_btc_01');
  return db.processSettlementForAutoWithdrawal('dep_btc_01', 'worker').withdrawalId!;
}

it('separates the available balance from eligibility and a queued hold', () => {
  expect(db.getAutoWithdrawalPreview().sweepableNowSats).toBe(0);
  const id = queue();
  expect(db.getAutoWithdrawalPreview().activeAutoWithdrawHoldSats).toBe(10_000_000);
  db.advanceClock(719);
  expect(() => db.broadcastAutoWithdrawal(id, {idempotencyKey:'early'})).toThrow(/cancellation window/i);
  db.cancelAutoWithdrawal(id, 'cancel');
  expect(db.getAutoWithdrawalPreview().stateCode).toBe('ELIGIBLE');
});

it('closes cancellation at 12h and processes a normal queue once at 24h', () => {
  const id = queue();
  db.advanceClock(720);
  expect(() => db.cancelAutoWithdrawal(id,'late')).toThrow(/cancellation window/i);
  expect(db.advanceClock(719).autoWithdrawal.withdrawals[0].status).toBe('QUEUED');
  expect(db.advanceClock(1).autoWithdrawal.withdrawals[0].status).toBe('BROADCAST_SIMULATED');
  db.advanceClock(1440);
  expect(db.getAccountBalance('system:btc:onchain_outbox','BTC')).toBe(10_000_000);
  expect(db.getLedgerSnapshot().allPostingsBalanced).toBe(true);
});
