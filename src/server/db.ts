import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  formatBtcFromSats,
  formatSats,
  formatUsdFromCents,
  usdCentsToSatsCeil,
} from '../shared/format.js';
import type {
  AccountBalances,
  AssetBalanceProof,
  AssetCode,
  AutoWithdrawalPreview,
  AutoWithdrawalRecord,
  AutoWithdrawalRule,
  LedgerJournalEntry,
  LedgerPosting,
  LedgerSnapshot,
  LoanPaymentQuote,
  LoanWorkbenchState,
  PartnerEventLog,
  PendingDepositRecord,
  SendGloballyState,
  SendGloballyStatus,
  SendGloballyTransfer,
  SimulationState,
  WithdrawalDestination,
  WorkbenchSnapshot,
  WorkerRaceOutcome,
} from '../shared/types.js';
import { simulateLoanStressReplay } from './loanEngine.js';

export const DEFAULT_PARTNER_WEBHOOK_SECRET = crypto.randomBytes(32).toString("hex");
const CANCEL_MS = 12 * 60 * 60 * 1000;
const BROADCAST_MS = 24 * 60 * 60 * 1000;
export const FIVE_DAYS_MS = 5 * 24 * 60 * 60 * 1000;
export const QUOTE_TTL_MS = 5 * 60 * 1000; // 5 minutes

export class DomainError extends Error {
  statusCode: number;
  code: string;
  details: Record<string, unknown> | null;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    details: Record<string, unknown> | null = null
  ) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function resolveDefaultDbPath(): string {
  if (process.env.STRIKE_WORKBENCH_DB) {
    return path.resolve(process.env.STRIKE_WORKBENCH_DB);
  }
  const thisFile = fileURLToPath(import.meta.url);
  const rootA = path.resolve(path.dirname(thisFile), '../..');
  const rootB = path.resolve(path.dirname(thisFile), '../../..');
  const projectRoot = fs.existsSync(path.join(rootA, 'package.json')) ? rootA : rootB;
  return path.join(projectRoot, 'data', 'strike-workbench.sqlite');
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

export function signPartnerWebhookPayload(
  rawBody: string,
  secret: string = DEFAULT_PARTNER_WEBHOOK_SECRET
): string {
  return crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
}

export function verifyPartnerWebhookSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  secret: string = DEFAULT_PARTNER_WEBHOOK_SECRET
): boolean {
  if (!signatureHeader || !/^[0-9a-f]{64}$/i.test(signatureHeader.trim())) {
    return false;
  }
  const expected = signPartnerWebhookPayload(rawBody, secret);
  const a = Buffer.from(signatureHeader.trim().toLowerCase(), 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

interface PostingInput {
  accountId: string;
  asset: AssetCode;
  direction: 'DEBIT' | 'CREDIT';
  amountMinor: number;
}

const NON_NEGATIVE_ACCOUNTS = new Set([
  'member:btc:pending',
  'member:btc:settled',
  'member:btc:hold:autowithdraw',
  'member:btc:hold:loan_payment',
  'member:usd:settled',
  'member:usd:hold:send_globally',
  'partner:send_globally:usd_recoverable',
  'partner:ph:payout_escrow',
]);

export class StrikeWorkbenchStore {
  readonly dbPath: string;
  readonly partnerBaseUrl: string;
  private db: DatabaseSync;

  constructor(dbPath?: string, partnerBaseUrl?: string) {
    this.dbPath = dbPath ? path.resolve(dbPath) : resolveDefaultDbPath();
    this.partnerBaseUrl =
      partnerBaseUrl ?? process.env.STRIKE_PARTNER_URL ?? 'http://127.0.0.1:4198';
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.initSchema();
    if (this.isEmpty()) {
      this.resetDemo();
    }
  }

  close(): void {
    this.db.close();
  }

  private isEmpty(): boolean {
    const row = this.db
      .prepare('SELECT COUNT(*) as cnt FROM simulation_state')
      .get() as { cnt: number };
    return row.cnt === 0;
  }

  private withImmediateTx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS simulation_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        clock_iso TEXT NOT NULL,
        btc_usd_cents INTEGER NOT NULL,
        usd_php_rate_bps INTEGER NOT NULL,
        member_name TEXT NOT NULL,
        member_handle TEXT NOT NULL,
        member_live_loan_principal_cents INTEGER NOT NULL,
        member_live_loan_paid_cents INTEGER NOT NULL,
        last_worker_race_json TEXT
      );

      CREATE TABLE IF NOT EXISTS commands (
        idempotency_key TEXT PRIMARY KEY,
        command_type TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        response_json TEXT NOT NULL,
        created_at_iso TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS journal_entries (
        id TEXT PRIMARY KEY,
        created_at_iso TEXT NOT NULL,
        category TEXT NOT NULL,
        memo TEXT NOT NULL,
        reference_id TEXT
      );

      CREATE TABLE IF NOT EXISTS ledger_postings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        journal_id TEXT NOT NULL REFERENCES journal_entries(id),
        account_id TEXT NOT NULL,
        asset TEXT NOT NULL,
        direction TEXT NOT NULL CHECK (direction IN ('DEBIT', 'CREDIT')),
        amount_minor INTEGER NOT NULL CHECK (amount_minor > 0)
      );

      CREATE INDEX IF NOT EXISTS idx_postings_account_asset
        ON ledger_postings(account_id, asset);

      CREATE TABLE IF NOT EXISTS auto_withdrawal_rules (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        rule_version INTEGER NOT NULL,
        enabled INTEGER NOT NULL,
        threshold_sats INTEGER NOT NULL,
        keep_amount_sats INTEGER NOT NULL,
        default_destination_id TEXT NOT NULL,
        updated_at_iso TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS withdrawal_destinations (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        address TEXT NOT NULL UNIQUE,
        added_at_iso TEXT NOT NULL,
        eligible_at_iso TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pending_deposits (
        id TEXT PRIMARY KEY,
        amount_sats INTEGER NOT NULL,
        status TEXT NOT NULL,
        confirmations INTEGER NOT NULL,
        required_confirmations INTEGER NOT NULL,
        created_at_iso TEXT NOT NULL,
        settled_at_iso TEXT
      );

      CREATE TABLE IF NOT EXISTS auto_withdrawals (
        id TEXT PRIMARY KEY,
        settlement_event_id TEXT NOT NULL UNIQUE,
        rule_version_snapshot INTEGER NOT NULL,
        amount_sats INTEGER NOT NULL,
        destination_id_snapshot TEXT NOT NULL,
        destination_address_snapshot TEXT NOT NULL,
        destination_label_snapshot TEXT NOT NULL,
        status TEXT NOT NULL,
        pause_reason TEXT,
        hold_released INTEGER NOT NULL DEFAULT 0,
        created_at_iso TEXT NOT NULL,
        updated_at_iso TEXT NOT NULL,
        broadcast_tx_id TEXT,
        triggered_by_worker TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS send_globally_transfers (
        id TEXT PRIMARY KEY,
        support_ref TEXT NOT NULL UNIQUE,
        partner_ref TEXT NOT NULL UNIQUE,
        corridor TEXT NOT NULL,
        recipient_name TEXT NOT NULL,
        recipient_bank TEXT NOT NULL,
        sender_debit_usd_cents INTEGER NOT NULL,
        lightning_sats INTEGER NOT NULL,
        lightning_preimage TEXT NOT NULL,
        payout_php_centavos INTEGER NOT NULL,
        created_at_iso TEXT NOT NULL,
        delivery_estimate_iso TEXT NOT NULL,
        escalation_threshold_iso TEXT NOT NULL,
        last_verified_at_iso TEXT NOT NULL,
        stage_sender_debit TEXT NOT NULL,
        stage_lightning TEXT NOT NULL,
        stage_partner_dispatch TEXT NOT NULL,
        stage_recipient_payout TEXT NOT NULL,
        status TEXT NOT NULL,
        partner_outcome_known INTEGER NOT NULL DEFAULT 0,
        non_delivery_confirmed INTEGER NOT NULL DEFAULT 0,
        recoverable_funded_usd_cents INTEGER NOT NULL DEFAULT 0,
        terminal_outcome TEXT NOT NULL DEFAULT 'NONE',
        state_history_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS partner_events (
        id TEXT PRIMARY KEY,
        transfer_id TEXT NOT NULL,
        partner_event_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        signature_valid INTEGER NOT NULL,
        accepted INTEGER NOT NULL,
        disposition TEXT NOT NULL,
        received_at_iso TEXT NOT NULL,
        payload_summary TEXT NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_partner_events_accepted_dedup
        ON partner_events(transfer_id, partner_event_id)
        WHERE accepted = 1;

      CREATE TABLE IF NOT EXISTS loan_payment_quotes (
        id TEXT PRIMARY KEY,
        purpose TEXT NOT NULL,
        usd_amount_cents INTEGER NOT NULL,
        btc_spot_cents_snapshot INTEGER NOT NULL,
        required_sats INTEGER NOT NULL,
        available_sats_snapshot INTEGER NOT NULL,
        quote_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at_iso TEXT NOT NULL,
        expires_at_iso TEXT NOT NULL,
        reserved_at_iso TEXT,
        completed_at_iso TEXT,
        released_at_iso TEXT,
        idempotency_key TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_events (
        id TEXT PRIMARY KEY,
        timestamp_iso TEXT NOT NULL,
        area TEXT NOT NULL,
        action TEXT NOT NULL,
        outcome TEXT NOT NULL,
        detail TEXT NOT NULL
      );
    `);
  }

  private getClockIso(): string {
    const row = this.db
      .prepare('SELECT clock_iso FROM simulation_state WHERE id = 1')
      .get() as { clock_iso: string };
    return row.clock_iso;
  }

  private logAudit(
    area: string,
    action: string,
    outcome: 'OK' | 'BLOCKED' | 'REPLAY' | 'CONFLICT',
    detail: string,
    clockIso?: string
  ): void {
    const id = `aud_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const ts = clockIso ?? this.getClockIso();
    this.db
      .prepare(
        `INSERT INTO audit_events (id, timestamp_iso, area, action, outcome, detail)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(id, ts, area, action, outcome, detail);
  }

  /**
   * Computes net balance (SUM(DEBIT) - SUM(CREDIT)) for an account and asset.
   */
  getAccountBalance(accountId: string, asset: AssetCode): number {
    const row = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN direction = 'DEBIT' THEN amount_minor ELSE 0 END), 0) AS debits,
           COALESCE(SUM(CASE WHEN direction = 'CREDIT' THEN amount_minor ELSE 0 END), 0) AS credits
         FROM ledger_postings
         WHERE account_id = ? AND asset = ?`
      )
      .get(accountId, asset) as { debits: number; credits: number };
    return Number(row.debits) - Number(row.credits);
  }

  /**
   * Posts a balanced double-entry journal entry.
   * Enforces SUM(DEBIT) === SUM(CREDIT) separately for EVERY asset in the posting group,
   * and prevents negative balances on protected member/hold/recoverable accounts.
   */
  private postJournal(input: {
    category: string;
    memo: string;
    referenceId?: string | null;
    createdAtIso?: string;
    postings: PostingInput[];
  }): string {
    if (input.postings.length < 2) {
      throw new DomainError(500, 'INVALID_JOURNAL', 'Journal entry requires at least 2 postings.');
    }

    const totalsByAsset = new Map<AssetCode, { debits: number; credits: number }>();
    for (const p of input.postings) {
      if (!Number.isInteger(p.amountMinor) || p.amountMinor <= 0) {
        throw new DomainError(
          500,
          'INVALID_POSTING_AMOUNT',
          `Posting amount must be a positive integer minor unit (got ${p.amountMinor}).`
        );
      }
      const entry = totalsByAsset.get(p.asset) ?? { debits: 0, credits: 0 };
      if (p.direction === 'DEBIT') entry.debits += p.amountMinor;
      else entry.credits += p.amountMinor;
      totalsByAsset.set(p.asset, entry);
    }

    for (const [asset, totals] of totalsByAsset.entries()) {
      if (totals.debits !== totals.credits) {
        throw new DomainError(
          500,
          'UNBALANCED_POSTING_GROUP',
          `Unbalanced journal for asset ${asset}: debits=${totals.debits} != credits=${totals.credits}.`
        );
      }
    }

    // Check non-negative invariant on affected protected accounts before committing
    const deltaByAccountAsset = new Map<string, { accountId: string; asset: AssetCode; delta: number }>();
    for (const p of input.postings) {
      if (!NON_NEGATIVE_ACCOUNTS.has(p.accountId)) continue;
      const key = `${p.accountId}|${p.asset}`;
      const existing = deltaByAccountAsset.get(key) ?? {
        accountId: p.accountId,
        asset: p.asset,
        delta: 0,
      };
      existing.delta += p.direction === 'DEBIT' ? p.amountMinor : -p.amountMinor;
      deltaByAccountAsset.set(key, existing);
    }

    for (const { accountId, asset, delta } of deltaByAccountAsset.values()) {
      if (delta < 0) {
        const cur = this.getAccountBalance(accountId, asset);
        if (cur + delta < 0) {
          throw new DomainError(
            409,
            'INSUFFICIENT_FUNDS',
            `Insufficient balance in ${accountId} (${asset}): current=${cur}, attempted delta=${delta}.`
          );
        }
      }
    }

    const journalId = `jrn_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const createdAtIso = input.createdAtIso ?? this.getClockIso();

    this.db
      .prepare(
        `INSERT INTO journal_entries (id, created_at_iso, category, memo, reference_id)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(journalId, createdAtIso, input.category, input.memo, input.referenceId ?? null);

    const insertPosting = this.db.prepare(
      `INSERT INTO ledger_postings (journal_id, account_id, asset, direction, amount_minor)
       VALUES (?, ?, ?, ?, ?)`
    );
    for (const p of input.postings) {
      insertPosting.run(journalId, p.accountId, p.asset, p.direction, p.amountMinor);
    }

    return journalId;
  }

  /**
   * Executes a command with strict transactional idempotency:
   * - Same idempotencyKey + identical payload -> replays original stored response (no duplicate mutation).
   * - Same idempotencyKey + different payload -> rejects 409 IDEMPOTENCY_KEY_CONFLICT (zero mutation).
   */
  private runIdempotentInTx<T>(
    idempotencyKey: string,
    commandType: string,
    payload: Record<string, unknown>,
    fn: () => T
  ): { result: T; idempotentReplay: boolean } {
    if (!idempotencyKey || !idempotencyKey.trim()) {
      throw new DomainError(400, 'MISSING_IDEMPOTENCY_KEY', 'Command requires a non-empty idempotencyKey.');
    }
    const requestHash = sha256Hex(stableStringify({ commandType, payload }));
    const existing = this.db
      .prepare('SELECT command_type, request_hash, response_json FROM commands WHERE idempotency_key = ?')
      .get(idempotencyKey) as
      | { command_type: string; request_hash: string; response_json: string }
      | undefined;

    if (existing) {
      if (existing.request_hash !== requestHash) {
        throw new DomainError(
          409,
          'IDEMPOTENCY_KEY_CONFLICT',
          `Idempotency key "${idempotencyKey}" was already used with a different command or payload.`
        );
      }
      return {
        result: JSON.parse(existing.response_json) as T,
        idempotentReplay: true,
      };
    }

    const result = fn();
    this.db
      .prepare(
        `INSERT INTO commands (idempotency_key, command_type, request_hash, response_json, created_at_iso)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(idempotencyKey, commandType, requestHash, JSON.stringify(result), this.getClockIso());

    return { result, idempotentReplay: false };
  }

  // --- DETERMINISTIC SEED & RESET ---

  resetDemo(): WorkbenchSnapshot {
    const initialClock = '2026-12-09T10:00:00Z';
    const btcUsdCents = 9_000_000; // $90,000.00 per BTC
    const usdPhpRateBps = 5800; // 58.00 PHP per 1 USD

    this.withImmediateTx(() => {
      this.db.exec(`
        DELETE FROM ledger_postings;
        DELETE FROM journal_entries;
        DELETE FROM commands;
        DELETE FROM auto_withdrawals;
        DELETE FROM pending_deposits;
        DELETE FROM withdrawal_destinations;
        DELETE FROM auto_withdrawal_rules;
        DELETE FROM partner_events;
        DELETE FROM send_globally_transfers;
        DELETE FROM loan_payment_quotes;
        DELETE FROM audit_events;
        DELETE FROM simulation_state;
      `);

      this.db
        .prepare(
          `INSERT INTO simulation_state
          (id, clock_iso, btc_usd_cents, usd_php_rate_bps, member_name, member_handle, member_live_loan_principal_cents, member_live_loan_paid_cents, last_worker_race_json)
          VALUES (1, ?, ?, ?, ?, ?, ?, ?, NULL)`
        )
        .run(
          initialClock,
          btcUsdCents,
          usdPhpRateBps,
          'Elena Vance (Synthetic)',
          '@elena_sim',
          1_800_000, // $18,000.00 live simulated loan obligation balance for executable payment flow
          0
        );

      // 1. Seed Double-Entry Balances
      // Settled BTC: 8,500,000 sats (0.085 BTC) -> below 0.10 BTC threshold!
      this.postJournal({
        category: 'SEED_BTC_SETTLED',
        memo: 'Initial settled member BTC balance (0.08500000 BTC)',
        createdAtIso: '2026-12-01T09:00:00Z',
        postings: [
          { accountId: 'member:btc:settled', asset: 'BTC', direction: 'DEBIT', amountMinor: 8_500_000 },
          { accountId: 'system:btc:external_funding', asset: 'BTC', direction: 'CREDIT', amountMinor: 8_500_000 },
        ],
      });

      // Pending BTC deposit: 4,000,000 sats (0.040 BTC) -> Displayed total = 0.125 BTC (> 0.10 threshold), Eligible settled = 0.085 BTC (< 0.10)!
      this.postJournal({
        category: 'SEED_BTC_PENDING_DEPOSIT',
        memo: 'Incoming synthetic on-chain deposit dep_btc_01 (1/3 confirmations)',
        referenceId: 'dep_btc_01',
        createdAtIso: '2026-12-09T09:42:00Z',
        postings: [
          { accountId: 'member:btc:pending', asset: 'BTC', direction: 'DEBIT', amountMinor: 4_000_000 },
          { accountId: 'system:btc:external_funding', asset: 'BTC', direction: 'CREDIT', amountMinor: 4_000_000 },
        ],
      });

      this.db
        .prepare(
          `INSERT INTO pending_deposits (id, amount_sats, status, confirmations, required_confirmations, created_at_iso, settled_at_iso)
           VALUES (?, ?, ?, ?, ?, ?, NULL)`
        )
        .run('dep_btc_01', 4_000_000, 'PENDING', 1, 3, '2026-12-09T09:42:00Z');

      // Destinations (2 pre-verified older than 5 days)
      const insertDest = this.db.prepare(
        `INSERT INTO withdrawal_destinations (id, label, address, added_at_iso, eligible_at_iso)
         VALUES (?, ?, ?, ?, ?)`
      );
      insertDest.run(
        'dest_cold_01',
        'Hardware Wallet #1',
        'bc1q9x7v0l3k4n2p8m5w6r7t9y2u4i6o8p0vault01',
        '2026-11-20T10:00:00Z',
        '2026-11-25T10:00:00Z'
      );
      insertDest.run(
        'dest_cold_02',
        'Hardware Multisig #2',
        'bc1q5m8n2b4v6c8x0z2a4s6d8f0g2h4j6k0vault02',
        '2026-11-24T10:00:00Z',
        '2026-11-29T10:00:00Z'
      );

      // Auto-withdrawal rule: threshold 0.10 BTC (10,000,000 sats), keep 0.025 BTC (2,500,000 sats)
      this.db
        .prepare(
          `INSERT INTO auto_withdrawal_rules
          (id, rule_version, enabled, threshold_sats, keep_amount_sats, default_destination_id, updated_at_iso)
          VALUES (1, 1, 1, 10000000, 2500000, 'dest_cold_01', ?)`
        )
        .run('2026-11-26T10:00:00Z');

      // Initial Member USD balance ($2,500.00) before Send Globally debits
      this.postJournal({
        category: 'SEED_USD_FUNDING',
        memo: 'Initial simulated USD funding ($2,500.00)',
        createdAtIso: '2026-12-08T10:00:00Z',
        postings: [
          { accountId: 'member:usd:settled', asset: 'USD', direction: 'DEBIT', amountMinor: 250_000 },
          { accountId: 'system:usd:external_funding', asset: 'USD', direction: 'CREDIT', amountMinor: 250_000 },
        ],
      });

      // 2. Seed Send Globally Transfers (USD -> PHP)
      // Transfer 1 (Primary late-confirmation & duplicate/stale webhook demo): $500.00 -> ₱29,000.00
      this.seedSendGloballyTransfer({
        id: 'tx_sg_01',
        supportRef: 'SG-2026-88412',
        partnerRef: 'PH-PAY-9012',
        recipientName: 'Mateo Reyes (Synthetic)',
        recipientBank: 'BPI Manila · ****4821',
        senderDebitUsdCents: 50_000,
        lightningSats: 555_556,
        lightningPreimage: '6f2e91c4a8d073b5519ef20b7c44a109e2f8c1d4b9a637201188a90c4f3d21b0',
        payoutPhpCentavos: 2_900_000,
        createdAtIso: '2026-12-09T09:50:00Z',
        deliveryEstimateIso: '2026-12-09T10:05:00Z',
        escalationThresholdIso: '2026-12-09T11:05:00Z',
      });

      // Transfer 2 (Dedicated authoritative refund path demo): $250.00 -> ₱14,500.00
      this.seedSendGloballyTransfer({
        id: 'tx_sg_02',
        supportRef: 'SG-2026-88499',
        partnerRef: 'PH-PAY-9019',
        recipientName: 'Ana Santos (Synthetic)',
        recipientBank: 'GCash Manila · ****7710',
        senderDebitUsdCents: 25_000,
        lightningSats: 277_778,
        lightningPreimage: '8a1c44d9e7b260f1335cd82e9a11b407d6e5f9c2a0b481362277d19e5c8a30f4',
        payoutPhpCentavos: 1_450_000,
        createdAtIso: '2026-12-09T09:52:00Z',
        deliveryEstimateIso: '2026-12-09T10:07:00Z',
        escalationThresholdIso: '2026-12-09T11:07:00Z',
      });

      this.logAudit(
        'system',
        'RESET_DEMO',
        'OK',
        'Reset disposable SQLite WAL database to deterministic initial state.',
        initialClock
      );
    });

    return this.getSnapshot();
  }

  private seedSendGloballyTransfer(t: {
    id: string;
    supportRef: string;
    partnerRef: string;
    recipientName: string;
    recipientBank: string;
    senderDebitUsdCents: number;
    lightningSats: number;
    lightningPreimage: string;
    payoutPhpCentavos: number;
    createdAtIso: string;
    deliveryEstimateIso: string;
    escalationThresholdIso: string;
  }): void {
    // Double-entry postings balanced per asset (USD leg + PHP leg via explicit clearing accounts!)
    this.postJournal({
      category: 'SEND_GLOBALLY_DISPATCH',
      memo: `Send Globally ${t.supportRef}: debit ${formatUsdFromCents(t.senderDebitUsdCents)}, Lightning settled, dispatched to Manila partner (${t.partnerRef})`,
      referenceId: t.id,
      createdAtIso: t.createdAtIso,
      postings: [
        { accountId: 'clearing:send_globally:usd_lightning', asset: 'USD', direction: 'DEBIT', amountMinor: t.senderDebitUsdCents },
        { accountId: 'member:usd:settled', asset: 'USD', direction: 'CREDIT', amountMinor: t.senderDebitUsdCents },
        { accountId: 'partner:ph:payout_escrow', asset: 'PHP', direction: 'DEBIT', amountMinor: t.payoutPhpCentavos },
        { accountId: 'clearing:send_globally:php_liquidity', asset: 'PHP', direction: 'CREDIT', amountMinor: t.payoutPhpCentavos },
      ],
    });

    const history = [
      {
        timestampIso: t.createdAtIso,
        fromStatus: 'INITIATED',
        toStatus: 'LIGHTNING_SETTLED_DISPATCHED',
        actor: 'strike_core_sim',
        note: `Sender debited ${formatUsdFromCents(t.senderDebitUsdCents)}; Lightning settled (${formatSats(t.lightningSats)}); partner accepted dispatch (${t.partnerRef}).`,
      },
    ];

    this.db
      .prepare(
        `INSERT INTO send_globally_transfers
        (id, support_ref, partner_ref, corridor, recipient_name, recipient_bank, sender_debit_usd_cents, lightning_sats, lightning_preimage, payout_php_centavos, created_at_iso, delivery_estimate_iso, escalation_threshold_iso, last_verified_at_iso, stage_sender_debit, stage_lightning, stage_partner_dispatch, stage_recipient_payout, status, partner_outcome_known, non_delivery_confirmed, recoverable_funded_usd_cents, terminal_outcome, state_history_json)
        VALUES (?, ?, ?, 'USD_PHP', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'DEBITED', 'SETTLED', 'ACCEPTED', 'PENDING', 'LIGHTNING_SETTLED_DISPATCHED', 0, 0, 0, 'NONE', ?)`
      )
      .run(
        t.id,
        t.supportRef,
        t.partnerRef,
        t.recipientName,
        t.recipientBank,
        t.senderDebitUsdCents,
        t.lightningSats,
        t.lightningPreimage,
        t.payoutPhpCentavos,
        t.createdAtIso,
        t.deliveryEstimateIso,
        t.escalationThresholdIso,
        t.createdAtIso,
        JSON.stringify(history)
      );
  }

  // --- SIMULATION CLOCK & PRICE CONTROLS ---

  getSimulationState(): SimulationState {
    const r = this.db
      .prepare('SELECT * FROM simulation_state WHERE id = 1')
      .get() as Record<string, unknown>;
    return {
      clockIso: String(r.clock_iso),
      btcUsdCents: Number(r.btc_usd_cents),
      usdPhpRateBps: Number(r.usd_php_rate_bps),
      memberName: String(r.member_name),
      memberHandle: String(r.member_handle),
    };
  }

  advanceClock(minutes: number): WorkbenchSnapshot {
    if (!Number.isFinite(minutes) || minutes <= 0) {
      throw new DomainError(400, 'INVALID_CLOCK_DELTA', 'Clock advance minutes must be positive.');
    }
    this.withImmediateTx(() => {
      const curIso = this.getClockIso();
      const nextIso = new Date(Date.parse(curIso) + Math.round(minutes) * 60_000).toISOString();
      this.db
        .prepare('UPDATE simulation_state SET clock_iso = ? WHERE id = 1')
        .run(nextIso);
      // Advance unpaused reservations at their own deadlines even on multi-day jumps.
      const queued = this.db.prepare("SELECT id, created_at_iso FROM auto_withdrawals WHERE status = 'QUEUED' ORDER BY created_at_iso").all();
      for (const withdrawal of queued) {
        const deadline = Date.parse(String(withdrawal.created_at_iso)) + BROADCAST_MS;
        if (deadline <= Date.parse(nextIso)) {
          this.broadcastInTransaction(String(withdrawal.id), false, new Date(deadline).toISOString());
        }
      }
      this.logAudit(
        'clock',
        'ADVANCE_CLOCK',
        'OK',
        `Advanced simulation clock by +${Math.round(minutes)} min (${curIso} -> ${nextIso}).`,
        nextIso
      );
    });
    return this.getSnapshot();
  }

  setBtcSpotPrice(btcUsdCents: number): WorkbenchSnapshot {
    if (!Number.isInteger(btcUsdCents) || btcUsdCents < 100_000) {
      throw new DomainError(400, 'INVALID_BTC_PRICE', 'BTC spot price must be an integer >= $1,000.00 in cents.');
    }
    this.withImmediateTx(() => {
      const prev = this.getSimulationState().btcUsdCents;
      this.db
        .prepare('UPDATE simulation_state SET btc_usd_cents = ? WHERE id = 1')
        .run(btcUsdCents);
      this.logAudit(
        'market_sim',
        'SET_BTC_SPOT_PRICE',
        'OK',
        `Updated simulated BTC spot price from ${formatUsdFromCents(prev)} to ${formatUsdFromCents(btcUsdCents)}.`
      );
    });
    return this.getSnapshot();
  }

  // --- READ SNAPSHOT HELPERS ---

  getAccountBalances(): AccountBalances {
    const btcPendingSats = this.getAccountBalance('member:btc:pending', 'BTC');
    const btcAvailableSettledSats = this.getAccountBalance('member:btc:settled', 'BTC');
    const btcAutoWithdrawHoldSats = this.getAccountBalance('member:btc:hold:autowithdraw', 'BTC');
    const btcLoanPaymentHoldSats = this.getAccountBalance('member:btc:hold:loan_payment', 'BTC');
    const btcSettledTotalSats =
      btcAvailableSettledSats + btcAutoWithdrawHoldSats + btcLoanPaymentHoldSats;
    const btcDisplayedTotalSats = btcSettledTotalSats + btcPendingSats;

    return {
      btcPendingSats,
      btcAvailableSettledSats,
      btcAutoWithdrawHoldSats,
      btcLoanPaymentHoldSats,
      btcSettledTotalSats,
      btcDisplayedTotalSats,
      usdAvailableCents: this.getAccountBalance('member:usd:settled', 'USD'),
      usdSendGloballyHoldCents: this.getAccountBalance('member:usd:hold:send_globally', 'USD'),
      usdRecoverableCents: this.getAccountBalance('partner:send_globally:usd_recoverable', 'USD'),
      phpPartnerEscrowCentavos: this.getAccountBalance('partner:ph:payout_escrow', 'PHP'),
      phpRecipientConfirmedCentavos: this.getAccountBalance('recipient:ph:confirmed_payout', 'PHP'),
    };
  }

  getLedgerSnapshot(): LedgerSnapshot {
    const balances = this.getAccountBalances();
    const proofRows = this.db
      .prepare(
        `SELECT asset,
           COALESCE(SUM(CASE WHEN direction = 'DEBIT' THEN amount_minor ELSE 0 END), 0) AS debits,
           COALESCE(SUM(CASE WHEN direction = 'CREDIT' THEN amount_minor ELSE 0 END), 0) AS credits
         FROM ledger_postings
         GROUP BY asset
         ORDER BY asset`
      )
      .all() as Array<{ asset: AssetCode; debits: number; credits: number }>;

    const assetProofs: AssetBalanceProof[] = proofRows.map((r) => ({
      asset: r.asset,
      totalDebits: Number(r.debits),
      totalCredits: Number(r.credits),
      balanced: Number(r.debits) === Number(r.credits),
    }));

    const jrnRows = this.db
      .prepare('SELECT * FROM journal_entries ORDER BY rowid DESC LIMIT 18')
      .all() as Array<Record<string, unknown>>;

    const recentJournals: LedgerJournalEntry[] = jrnRows.map((j) => {
      const pRows = this.db
        .prepare('SELECT * FROM ledger_postings WHERE journal_id = ? ORDER BY id ASC')
        .all(String(j.id)) as Array<Record<string, unknown>>;
      const postings: LedgerPosting[] = pRows.map((p) => ({
        id: Number(p.id),
        journalId: String(p.journal_id),
        accountId: String(p.account_id),
        asset: p.asset as AssetCode,
        direction: p.direction as 'DEBIT' | 'CREDIT',
        amountMinor: Number(p.amount_minor),
      }));
      return {
        id: String(j.id),
        createdAtIso: String(j.created_at_iso),
        category: String(j.category),
        memo: String(j.memo),
        referenceId: j.reference_id ? String(j.reference_id) : null,
        postings,
      };
    });

    return {
      balances,
      assetProofs,
      allPostingsBalanced: assetProofs.every((p) => p.balanced),
      recentJournals,
    };
  }

  getAutoWithdrawalPreview(): AutoWithdrawalPreview {
    const clockMs = Date.parse(this.getClockIso());
    const simRow = this.db
      .prepare('SELECT last_worker_race_json FROM simulation_state WHERE id = 1')
      .get() as { last_worker_race_json: string | null };
    const lastWorkerRace = simRow.last_worker_race_json
      ? (JSON.parse(simRow.last_worker_race_json) as WorkerRaceOutcome)
      : null;

    const ruleRow = this.db
      .prepare('SELECT * FROM auto_withdrawal_rules WHERE id = 1')
      .get() as Record<string, unknown>;
    const rule: AutoWithdrawalRule = {
      ruleVersion: Number(ruleRow.rule_version),
      enabled: Number(ruleRow.enabled) === 1,
      thresholdSats: Number(ruleRow.threshold_sats),
      keepAmountSats: Number(ruleRow.keep_amount_sats),
      defaultDestinationId: String(ruleRow.default_destination_id),
      updatedAtIso: String(ruleRow.updated_at_iso),
    };

    const destRows = this.db
      .prepare('SELECT * FROM withdrawal_destinations ORDER BY added_at_iso ASC')
      .all() as Array<Record<string, unknown>>;
    const destinations: WithdrawalDestination[] = destRows.map((d) => {
      const eligMs = Date.parse(String(d.eligible_at_iso));
      const remMs = Math.max(0, eligMs - clockMs);
      return {
        id: String(d.id),
        label: String(d.label),
        address: String(d.address),
        addedAtIso: String(d.added_at_iso),
        eligibleAtIso: String(d.eligible_at_iso),
        isEligibleNow: clockMs >= eligMs,
        remainingDelayHours: Math.ceil(remMs / (60 * 60 * 1000)),
        isDefault: String(d.id) === rule.defaultDestinationId,
      };
    });

    const depRows = this.db
      .prepare('SELECT * FROM pending_deposits ORDER BY created_at_iso DESC')
      .all() as Array<Record<string, unknown>>;
    const deposits: PendingDepositRecord[] = depRows.map((d) => ({
      id: String(d.id),
      amountSats: Number(d.amount_sats),
      status: d.status as 'PENDING' | 'SETTLED',
      confirmations: Number(d.confirmations),
      requiredConfirmations: Number(d.required_confirmations),
      createdAtIso: String(d.created_at_iso),
      settledAtIso: d.settled_at_iso ? String(d.settled_at_iso) : null,
    }));

    const wdRows = this.db
      .prepare('SELECT * FROM auto_withdrawals ORDER BY created_at_iso DESC')
      .all() as Array<Record<string, unknown>>;
    const withdrawals: AutoWithdrawalRecord[] = wdRows.map((w) => ({
      id: String(w.id),
      settlementEventId: String(w.settlement_event_id),
      ruleVersionSnapshot: Number(w.rule_version_snapshot),
      amountSats: Number(w.amount_sats),
      destinationIdSnapshot: String(w.destination_id_snapshot),
      destinationAddressSnapshot: String(w.destination_address_snapshot),
      destinationLabelSnapshot: String(w.destination_label_snapshot),
      status: w.status as AutoWithdrawalRecord['status'],
      pauseReason: w.pause_reason ? String(w.pause_reason) : null,
      holdReleased: Number(w.hold_released) === 1,
      createdAtIso: String(w.created_at_iso),
      updatedAtIso: String(w.updated_at_iso),
      broadcastTxId: w.broadcast_tx_id ? String(w.broadcast_tx_id) : null,
      triggeredByWorker: String(w.triggered_by_worker),
      cancelUntilIso: new Date(Date.parse(String(w.created_at_iso)) + CANCEL_MS).toISOString(),
      broadcastByIso: new Date(Date.parse(String(w.created_at_iso)) + BROADCAST_MS).toISOString(),
    }));

    const balances = this.getAccountBalances();
    const defaultDest = destinations.find((d) => d.id === rule.defaultDestinationId);
    const afterKeepSats = Math.max(0, balances.btcAvailableSettledSats - rule.keepAmountSats);
    const activePaused = withdrawals.find((w) => w.status === 'PAUSED_DESTINATION_CHANGED');
    const activeQueued = withdrawals.find((w) => w.status === 'QUEUED');

    let stateCode: AutoWithdrawalPreview['stateCode'];
    let headline: string;
    let explanation: string;

    if (activePaused) {
      stateCode = 'PAUSED_DESTINATION_REVIEW';
      headline = `Paused — ${formatBtcFromSats(activePaused.amountSats)} pinned to original destination`;
      explanation =
        activePaused.pauseReason ??
        'Default destination changed while withdrawal was queued. Review or cancel before broadcasting.';
    } else if (activeQueued) {
      stateCode = 'QUEUED_READY';
      headline = `Queued — ${formatBtcFromSats(activeQueued.amountSats)} reserved for ${activeQueued.destinationLabelSnapshot}`;
      explanation = `Snapshotted under Rule v${activeQueued.ruleVersionSnapshot} (${formatBtcFromSats(rule.keepAmountSats)} kept on Strike${
        balances.btcLoanPaymentHoldSats > 0
          ? `; ${formatBtcFromSats(balances.btcLoanPaymentHoldSats)} separately held for loan payment`
          : ''
      }). Reserved until the simulated broadcast or cancellation.`;
    } else if (defaultDest && !defaultDest.isEligibleNow) {
      stateCode = 'WAITING_DESTINATION_DELAY';
      headline = `Waiting — New address in 5-day security delay (${defaultDest.remainingDelayHours}h left)`;
      explanation = `${defaultDest.label} becomes eligible on ${defaultDest.eligibleAtIso.slice(0, 16).replace('T', ' ')} UTC. No funds will sweep to an unmatured address.`;
    } else if (
      balances.btcLoanPaymentHoldSats > 0 &&
      balances.btcAvailableSettledSats < rule.thresholdSats &&
      balances.btcAvailableSettledSats + balances.btcLoanPaymentHoldSats >= rule.thresholdSats
    ) {
      stateCode = 'HELD_BY_LOAN_RESERVATION';
      headline = `Held back — Active loan payment hold reduces eligible BTC below threshold`;
      explanation = `Settled BTC is ${formatBtcFromSats(balances.btcSettledTotalSats)}, but ${formatBtcFromSats(balances.btcLoanPaymentHoldSats)} is reserved for a loan payment. Available settled BTC (${formatBtcFromSats(balances.btcAvailableSettledSats)}) is below the ${formatBtcFromSats(rule.thresholdSats)} threshold.`;
    } else if (
      balances.btcDisplayedTotalSats >= rule.thresholdSats &&
      balances.btcAvailableSettledSats < rule.thresholdSats &&
      balances.btcPendingSats > 0
    ) {
      stateCode = 'WAITING_FOR_SETTLEMENT';
      headline = `Waiting for deposit settlement — ${formatBtcFromSats(balances.btcAvailableSettledSats)} eligible vs ${formatBtcFromSats(rule.thresholdSats)} threshold`;
      explanation = `Displayed balance (${formatBtcFromSats(balances.btcDisplayedTotalSats)}) is above the ${formatBtcFromSats(rule.thresholdSats)} threshold, but ${formatBtcFromSats(balances.btcPendingSats)} is still confirming. Once settled, ${formatBtcFromSats(Math.max(0, balances.btcDisplayedTotalSats - balances.btcLoanPaymentHoldSats - rule.keepAmountSats))} will become sweepable (${formatBtcFromSats(rule.keepAmountSats)} kept on Strike).`;
    } else if (balances.btcAvailableSettledSats < rule.thresholdSats) {
      stateCode = 'WAITING_BELOW_THRESHOLD';
      headline = `Waiting — Eligible BTC below ${formatBtcFromSats(rule.thresholdSats)} threshold`;
      explanation = `Available settled BTC is ${formatBtcFromSats(balances.btcAvailableSettledSats)} (${formatBtcFromSats(rule.thresholdSats - balances.btcAvailableSettledSats)} more needed to trigger an auto-withdrawal).`;
    } else {
      stateCode = 'ELIGIBLE';
      headline = `Eligible to sweep ${formatBtcFromSats(afterKeepSats)} to ${defaultDest?.label ?? 'default destination'}`;
      explanation = `Available settled BTC (${formatBtcFromSats(balances.btcAvailableSettledSats)}) meets the ${formatBtcFromSats(rule.thresholdSats)} threshold. Keep amount (${formatBtcFromSats(rule.keepAmountSats)}) and loan holds (${formatBtcFromSats(balances.btcLoanPaymentHoldSats)}) remain untouched.`;
    }

    return {
      rule,
      destinations,
      deposits,
      withdrawals,
      displayedTotalSats: balances.btcDisplayedTotalSats,
      pendingSats: balances.btcPendingSats,
      settledTotalSats: balances.btcSettledTotalSats,
      availableSettledSats: balances.btcAvailableSettledSats,
      keepAmountSats: rule.keepAmountSats,
      activeAutoWithdrawHoldSats: balances.btcAutoWithdrawHoldSats,
      activeLoanHoldSats: balances.btcLoanPaymentHoldSats,
      eligibleForThresholdSats: balances.btcAvailableSettledSats,
      sweepableNowSats: stateCode === 'ELIGIBLE' ? afterKeepSats : 0,
      stateCode,
      headline,
      explanation,
      lastWorkerRace,
    };
  }

  getSendGloballyState(): SendGloballyState {
    const clockMs = Date.parse(this.getClockIso());
    const rows = this.db
      .prepare('SELECT * FROM send_globally_transfers ORDER BY id ASC')
      .all() as Array<Record<string, unknown>>;

    const transfers: SendGloballyTransfer[] = rows.map((r) => {
      const id = String(r.id);
      const storedStatus = r.status as SendGloballyStatus;
      const estMs = Date.parse(String(r.delivery_estimate_iso));
      const escMs = Date.parse(String(r.escalation_threshold_iso));

      let effectiveStatus: SendGloballyStatus = storedStatus;
      let stageRecipientPayout = r.stage_recipient_payout as SendGloballyTransfer['stageRecipientPayout'];

      if (
        storedStatus === 'LIGHTNING_SETTLED_DISPATCHED' ||
        storedStatus === 'AWAITING_PAYOUT_CONFIRMATION' ||
        storedStatus === 'ESCALATED_PARTNER_SILENT'
      ) {
        if (clockMs > escMs) {
          effectiveStatus = 'ESCALATED_PARTNER_SILENT';
          stageRecipientPayout = 'ESCALATED';
        } else if (clockMs > estMs) {
          effectiveStatus = 'AWAITING_PAYOUT_CONFIRMATION';
          stageRecipientPayout = 'AWAITING_CONFIRMATION';
        }
      }

      const evtRows = this.db
        .prepare('SELECT * FROM partner_events WHERE transfer_id = ? ORDER BY rowid DESC')
        .all(id) as Array<Record<string, unknown>>;
      const partnerEvents: PartnerEventLog[] = evtRows.map((e) => ({
        id: String(e.id),
        transferId: String(e.transfer_id),
        partnerEventId: String(e.partner_event_id),
        eventType: String(e.event_type),
        signatureValid: Number(e.signature_valid) === 1,
        accepted: Number(e.accepted) === 1,
        disposition: String(e.disposition),
        receivedAtIso: String(e.received_at_iso),
        payloadSummary: String(e.payload_summary),
      }));

      const nonDeliveryConfirmed = Number(r.non_delivery_confirmed) === 1;
      const recoverableFundedUsdCents = Number(r.recoverable_funded_usd_cents);
      const senderDebitUsdCents = Number(r.sender_debit_usd_cents);
      const refundEligible =
        storedStatus === 'FAILED_REFUND_ELIGIBLE' &&
        nonDeliveryConfirmed &&
        recoverableFundedUsdCents >= senderDebitUsdCents;

      return {
        id,
        supportRef: String(r.support_ref),
        partnerRef: String(r.partner_ref),
        corridor: 'USD_PHP',
        recipientName: String(r.recipient_name),
        recipientBank: String(r.recipient_bank),
        senderDebitUsdCents,
        lightningSats: Number(r.lightning_sats),
        lightningPreimage: String(r.lightning_preimage),
        payoutPhpCentavos: Number(r.payout_php_centavos),
        createdAtIso: String(r.created_at_iso),
        deliveryEstimateIso: String(r.delivery_estimate_iso),
        escalationThresholdIso: String(r.escalation_threshold_iso),
        lastVerifiedAtIso: String(r.last_verified_at_iso),
        stageSenderDebit: r.stage_sender_debit as 'DEBITED' | 'REFUNDED',
        stageLightning: 'SETTLED',
        stagePartnerDispatch: r.stage_partner_dispatch as 'ACCEPTED' | 'CANCELLED_NON_DELIVERY',
        stageRecipientPayout,
        status: storedStatus,
        effectiveStatus,
        partnerOutcomeKnown: Number(r.partner_outcome_known) === 1,
        nonDeliveryConfirmed,
        recoverableFundedUsdCents,
        refundEligible,
        terminalOutcome: r.terminal_outcome as 'NONE' | 'CONFIRMED_PAYOUT' | 'REFUNDED',
        stateHistory: JSON.parse(String(r.state_history_json)) as SendGloballyTransfer['stateHistory'],
        partnerEvents,
      };
    });

    return {
      transfers,
      partnerBaseUrl: this.partnerBaseUrl,
    };
  }

  getLoanWorkbenchState(): LoanWorkbenchState {
    const simRow = this.db
      .prepare('SELECT * FROM simulation_state WHERE id = 1')
      .get() as Record<string, unknown>;
    const clockMs = Date.parse(String(simRow.clock_iso));
    const liveSpot = Number(simRow.btc_usd_cents);
    const liveAvailSats = this.getAccountBalance('member:btc:settled', 'BTC');

    const qRows = this.db
      .prepare('SELECT * FROM loan_payment_quotes ORDER BY rowid DESC')
      .all() as Array<Record<string, unknown>>;

    const quoteHistory: LoanPaymentQuote[] = qRows.map((q) => {
      const status = q.status as LoanPaymentQuote['status'];
      const expiresMs = Date.parse(String(q.expires_at_iso));
      const isExpiredNow = (status === 'PREVIEW' || status === 'RESERVED') && clockMs > expiresMs;
      const spotSnap = Number(q.btc_spot_cents_snapshot);
      const availSnap = Number(q.available_sats_snapshot);
      const reqSats = Number(q.required_sats);

      let isStaleNow = false;
      let staleReason: string | null = null;
      if (status === 'PREVIEW') {
        if (isExpiredNow) {
          isStaleNow = true;
          staleReason = 'Quote TTL expired under current simulation clock.';
        } else if (liveSpot !== spotSnap) {
          isStaleNow = true;
          staleReason = `BTC spot moved from ${formatUsdFromCents(spotSnap)} to ${formatUsdFromCents(liveSpot)}.`;
        } else if (liveAvailSats !== availSnap) {
          isStaleNow = true;
          staleReason = `Available settled BTC changed from ${formatBtcFromSats(availSnap)} to ${formatBtcFromSats(liveAvailSats)}.`;
        } else if (liveAvailSats < reqSats) {
          isStaleNow = true;
          staleReason = `Available settled BTC (${formatBtcFromSats(liveAvailSats)}) is below required ${formatBtcFromSats(reqSats)}.`;
        }
      }

      return {
        id: String(q.id),
        purpose: String(q.purpose),
        usdAmountCents: Number(q.usd_amount_cents),
        btcSpotCentsSnapshot: spotSnap,
        requiredSats: reqSats,
        availableSatsSnapshot: availSnap,
        quoteHash: String(q.quote_hash),
        status,
        createdAtIso: String(q.created_at_iso),
        expiresAtIso: String(q.expires_at_iso),
        isExpiredNow,
        isStaleNow,
        staleReason,
        reservedAtIso: q.reserved_at_iso ? String(q.reserved_at_iso) : null,
        completedAtIso: q.completed_at_iso ? String(q.completed_at_iso) : null,
        releasedAtIso: q.released_at_iso ? String(q.released_at_iso) : null,
        idempotencyKey: String(q.idempotency_key),
      };
    });

    const activeQuote =
      quoteHistory.find((q) => q.status === 'RESERVED' || q.status === 'PREVIEW') ??
      quoteHistory[0] ??
      null;

    return {
      replay: simulateLoanStressReplay(),
      activeQuote,
      quoteHistory,
      memberLiveLoanPrincipalUsdCents: Number(simRow.member_live_loan_principal_cents),
      memberLiveLoanPaidUsdCents: Number(simRow.member_live_loan_paid_cents),
    };
  }

  getSnapshot(): WorkbenchSnapshot {
    const auditRows = this.db
      .prepare('SELECT * FROM audit_events ORDER BY rowid DESC LIMIT 30')
      .all() as Array<Record<string, unknown>>;

    return {
      simulation: this.getSimulationState(),
      ledger: this.getLedgerSnapshot(),
      autoWithdrawal: this.getAutoWithdrawalPreview(),
      sendGlobally: this.getSendGloballyState(),
      loans: this.getLoanWorkbenchState(),
      auditEvents: auditRows.map((a) => ({
        id: String(a.id),
        timestampIso: String(a.timestamp_iso),
        area: String(a.area),
        action: String(a.action),
        outcome: a.outcome as 'OK' | 'BLOCKED' | 'REPLAY' | 'CONFLICT',
        detail: String(a.detail),
      })),
    };
  }

  // --- SCREEN 1 MUTATIONS (Auto-Withdrawal Engine) ---

  settlePendingDeposit(depositId = 'dep_btc_01'): { settled: boolean; amountSats: number } {
    return this.withImmediateTx(() => {
      const dep = this.db
        .prepare('SELECT * FROM pending_deposits WHERE id = ?')
        .get(depositId) as Record<string, unknown> | undefined;
      if (!dep) {
        throw new DomainError(404, 'DEPOSIT_NOT_FOUND', `Deposit ${depositId} not found.`);
      }
      if (dep.status === 'SETTLED') {
        return { settled: false, amountSats: Number(dep.amount_sats) };
      }
      const amountSats = Number(dep.amount_sats);
      const now = this.getClockIso();
      this.postJournal({
        category: 'DEPOSIT_SETTLED',
        memo: `Settled incoming BTC deposit ${depositId} (${formatBtcFromSats(amountSats)})`,
        referenceId: depositId,
        createdAtIso: now,
        postings: [
          { accountId: 'member:btc:settled', asset: 'BTC', direction: 'DEBIT', amountMinor: amountSats },
          { accountId: 'member:btc:pending', asset: 'BTC', direction: 'CREDIT', amountMinor: amountSats },
        ],
      });
      this.db
        .prepare(
          `UPDATE pending_deposits
           SET status = 'SETTLED', confirmations = required_confirmations, settled_at_iso = ?
           WHERE id = ?`
        )
        .run(now, depositId);
      this.logAudit(
        'autowithdraw',
        'SETTLE_DEPOSIT',
        'OK',
        `Settled ${depositId} (${formatBtcFromSats(amountSats)} moved pending -> available settled).`,
        now
      );
      return { settled: true, amountSats };
    });
  }

  /**
   * Called by an independent settlement worker (each with its own SQLite connection / process!).
   * Uses BEGIN IMMEDIATE + UNIQUE(settlement_event_id) + idempotency so two concurrent workers
   * processing the exact same settlement event reserve funds ONLY ONCE.
   */
  processSettlementForAutoWithdrawal(
    settlementEventId: string,
    workerId: string
  ): {
    workerId: string;
    outcome: 'CREATED_RESERVATION' | 'IDEMPOTENT_REPLAY' | 'SKIPPED_BELOW_THRESHOLD';
    withdrawalId: string | null;
    amountSats: number;
    detail: string;
  } {
    return this.withImmediateTx(() => {
      const existing = this.db
        .prepare('SELECT * FROM auto_withdrawals WHERE settlement_event_id = ?')
        .get(settlementEventId) as Record<string, unknown> | undefined;

      if (existing) {
        const wdId = String(existing.id);
        const amt = Number(existing.amount_sats);
        this.logAudit(
          'autowithdraw',
          'WORKER_IDEMPOTENT_REPLAY',
          'REPLAY',
          `${workerId} observed existing reservation ${wdId} for ${settlementEventId}; zero duplicate reserve created.`
        );
        return {
          workerId,
          outcome: 'IDEMPOTENT_REPLAY',
          withdrawalId: wdId,
          amountSats: amt,
          detail: `Duplicate avoided: returned existing queued sweep ${wdId} (${formatBtcFromSats(amt)}).`,
        };
      }

      const ruleRow = this.db
        .prepare('SELECT * FROM auto_withdrawal_rules WHERE id = 1')
        .get() as Record<string, unknown>;
      const enabled = Number(ruleRow.enabled) === 1;
      const thresholdSats = Number(ruleRow.threshold_sats);
      const keepAmountSats = Number(ruleRow.keep_amount_sats);
      const ruleVersion = Number(ruleRow.rule_version);
      const defaultDestId = String(ruleRow.default_destination_id);

      const destRow = this.db
        .prepare('SELECT * FROM withdrawal_destinations WHERE id = ?')
        .get(defaultDestId) as Record<string, unknown> | undefined;
      const now = this.getClockIso();

      if (!enabled || !destRow) {
        return {
          workerId,
          outcome: 'SKIPPED_BELOW_THRESHOLD',
          withdrawalId: null,
          amountSats: 0,
          detail: 'Auto-withdrawal disabled or destination missing.',
        };
      }

      if (Date.parse(now) < Date.parse(String(destRow.eligible_at_iso))) {
        return {
          workerId,
          outcome: 'SKIPPED_BELOW_THRESHOLD',
          withdrawalId: null,
          amountSats: 0,
          detail: `Default destination ${String(destRow.label)} is still in its 5-day security delay (eligible ${String(destRow.eligible_at_iso)}).`,
        };
      }

      const availableSettled = this.getAccountBalance('member:btc:settled', 'BTC');
      if (availableSettled < thresholdSats) {
        return {
          workerId,
          outcome: 'SKIPPED_BELOW_THRESHOLD',
          withdrawalId: null,
          amountSats: 0,
          detail: `Available settled BTC (${formatBtcFromSats(availableSettled)}) is below threshold (${formatBtcFromSats(thresholdSats)}).`,
        };
      }

      const sweepAmountSats = availableSettled - keepAmountSats;
      if (sweepAmountSats <= 0) {
        return {
          workerId,
          outcome: 'SKIPPED_BELOW_THRESHOLD',
          withdrawalId: null,
          amountSats: 0,
          detail: 'Sweepable balance after keep amount is 0 sats.',
        };
      }

      const wdId = `awd_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      this.postJournal({
        category: 'AUTOWITHDRAW_RESERVE',
        memo: `${workerId} reserved ${formatBtcFromSats(sweepAmountSats)} for queued auto-withdrawal ${wdId} (Rule v${ruleVersion})`,
        referenceId: wdId,
        createdAtIso: now,
        postings: [
          { accountId: 'member:btc:hold:autowithdraw', asset: 'BTC', direction: 'DEBIT', amountMinor: sweepAmountSats },
          { accountId: 'member:btc:settled', asset: 'BTC', direction: 'CREDIT', amountMinor: sweepAmountSats },
        ],
      });

      this.db
        .prepare(
          `INSERT INTO auto_withdrawals
          (id, settlement_event_id, rule_version_snapshot, amount_sats, destination_id_snapshot, destination_address_snapshot, destination_label_snapshot, status, pause_reason, hold_released, created_at_iso, updated_at_iso, broadcast_tx_id, triggered_by_worker)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'QUEUED', NULL, 0, ?, ?, NULL, ?)`
        )
        .run(
          wdId,
          settlementEventId,
          ruleVersion,
          sweepAmountSats,
          String(destRow.id),
          String(destRow.address),
          String(destRow.label),
          now,
          now,
          workerId
        );

      this.logAudit(
        'autowithdraw',
        'QUEUE_AUTOWITHDRAWAL',
        'OK',
        `${workerId} queued ${wdId} for ${formatBtcFromSats(sweepAmountSats)} to ${String(destRow.label)} (Rule v${ruleVersion}).`,
        now
      );

      return {
        workerId,
        outcome: 'CREATED_RESERVATION',
        withdrawalId: wdId,
        amountSats: sweepAmountSats,
        detail: `Reserved ${formatBtcFromSats(sweepAmountSats)} under Rule v${ruleVersion} -> ${String(destRow.label)}.`,
      };
    });
  }

  recordWorkerRaceOutcome(outcome: WorkerRaceOutcome): void {
    this.withImmediateTx(() => {
      this.db
        .prepare('UPDATE simulation_state SET last_worker_race_json = ? WHERE id = 1')
        .run(JSON.stringify(outcome));
    });
  }

  addDestination(label: string, address: string): { destination: WithdrawalDestination; snapshot: WorkbenchSnapshot } {
    const cleanLabel = label.trim();
    const cleanAddr = address.trim();
    if (!cleanLabel || !cleanAddr) {
      throw new DomainError(400, 'INVALID_DESTINATION', 'Label and synthetic BTC address are required.');
    }
    const id = `dest_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
    this.withImmediateTx(() => {
      const existing = this.db
        .prepare('SELECT id FROM withdrawal_destinations WHERE address = ?')
        .get(cleanAddr);
      if (existing) {
        throw new DomainError(409, 'DUPLICATE_ADDRESS', 'That destination address is already saved.');
      }
      const now = this.getClockIso();
      const eligibleAtIso = new Date(Date.parse(now) + FIVE_DAYS_MS).toISOString();
      this.db
        .prepare(
          `INSERT INTO withdrawal_destinations (id, label, address, added_at_iso, eligible_at_iso)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(id, cleanLabel, cleanAddr, now, eligibleAtIso);
      this.logAudit(
        'autowithdraw',
        'ADD_DESTINATION',
        'OK',
        `Added destination "${cleanLabel}" (${cleanAddr}); locked for 5-day security delay until ${eligibleAtIso}.`,
        now
      );
    });
    const snapshot = this.getSnapshot();
    const destination = snapshot.autoWithdrawal.destinations.find((d) => d.id === id)!;
    return { destination, snapshot };
  }

  updateAutoWithdrawalRule(patch: {
    thresholdSats?: number;
    keepAmountSats?: number;
    defaultDestinationId?: string;
  }): WorkbenchSnapshot {
    this.withImmediateTx(() => {
      const cur = this.db
        .prepare('SELECT * FROM auto_withdrawal_rules WHERE id = 1')
        .get() as Record<string, unknown>;
      const nextThreshold = patch.thresholdSats ?? Number(cur.threshold_sats);
      const nextKeep = patch.keepAmountSats ?? Number(cur.keep_amount_sats);
      const nextDestId = patch.defaultDestinationId ?? String(cur.default_destination_id);
      const prevDestId = String(cur.default_destination_id);

      if (!Number.isInteger(nextThreshold) || nextThreshold < 100_000) {
        throw new DomainError(400, 'INVALID_THRESHOLD', 'Threshold must be at least 100,000 sats (₿0.001).');
      }
      if (!Number.isInteger(nextKeep) || nextKeep < 0 || nextKeep >= nextThreshold) {
        throw new DomainError(400, 'INVALID_KEEP_AMOUNT', 'Keep amount must be >= 0 and less than threshold.');
      }
      const destRow = this.db
        .prepare('SELECT * FROM withdrawal_destinations WHERE id = ?')
        .get(nextDestId) as Record<string, unknown> | undefined;
      if (!destRow) {
        throw new DomainError(404, 'DESTINATION_NOT_FOUND', `Destination ${nextDestId} not found.`);
      }

      const nextVersion = Number(cur.rule_version) + 1;
      const now = this.getClockIso();

      this.db
        .prepare(
          `UPDATE auto_withdrawal_rules
           SET rule_version = ?, threshold_sats = ?, keep_amount_sats = ?, default_destination_id = ?, updated_at_iso = ?
           WHERE id = 1`
        )
        .run(nextVersion, nextThreshold, nextKeep, nextDestId, now);

      // CRITICAL INVARIANT: Changing destination while a sweep is QUEUED NEVER silently redirects it!
      if (nextDestId !== prevDestId) {
        const queuedRows = this.db
          .prepare("SELECT id, destination_label_snapshot, destination_address_snapshot FROM auto_withdrawals WHERE status = 'QUEUED'")
          .all() as Array<{
          id: string;
          destination_label_snapshot: string;
          destination_address_snapshot: string;
        }>;
        for (const q of queuedRows) {
          const pauseReason = `Default destination changed to "${String(destRow.label)}" (Rule v${nextVersion}) while sweep was queued. Original destination "${q.destination_label_snapshot}" (${q.destination_address_snapshot}) remains pinned — review and confirm original destination or cancel to release hold.`;
          this.db
            .prepare(
              `UPDATE auto_withdrawals
               SET status = 'PAUSED_DESTINATION_CHANGED', pause_reason = ?, updated_at_iso = ?
               WHERE id = ?`
            )
            .run(pauseReason, now, q.id);
          this.logAudit(
            'autowithdraw',
            'PAUSE_ON_DESTINATION_CHANGE',
            'CONFLICT',
            `Paused queued sweep ${q.id} with pinned address ${q.destination_address_snapshot} after default destination changed to ${String(destRow.label)}.`,
            now
          );
        }
      }

      this.logAudit(
        'autowithdraw',
        'UPDATE_RULE',
        'OK',
        `Updated auto-withdrawal rule to v${nextVersion} (threshold=${formatBtcFromSats(nextThreshold)}, keep=${formatBtcFromSats(nextKeep)}, default=${String(destRow.label)}).`,
        now
      );
    });

    return this.getSnapshot();
  }

  private broadcastInTransaction(withdrawalId: string, confirmPinnedDestination: boolean, now: string) {
    const wd = this.db
      .prepare('SELECT * FROM auto_withdrawals WHERE id = ?')
      .get(withdrawalId) as Record<string, unknown> | undefined;
    if (!wd) {
      throw new DomainError(404, 'WITHDRAWAL_NOT_FOUND', `Auto-withdrawal ${withdrawalId} not found.`);
    }
    if (wd.status === 'CANCELED') {
      throw new DomainError(409, 'WITHDRAWAL_CANCELED', 'Cannot broadcast a canceled auto-withdrawal.');
    }
    if (wd.status === 'BROADCAST_SIMULATED') {
      return { withdrawalId, broadcastTxId: String(wd.broadcast_tx_id) };
    }
    if (wd.status === 'PAUSED_DESTINATION_CHANGED' && !confirmPinnedDestination) {
      throw new DomainError(
        409,
        'DESTINATION_REVIEW_REQUIRED',
        'Queued sweep is paused due to a destination change. Explicitly confirm broadcast to the original pinned destination or cancel the sweep.'
      );
    }

    // Recheck address eligibility & reserved funds right before simulated broadcast!
    const destRow = this.db
      .prepare('SELECT * FROM withdrawal_destinations WHERE id = ?')
      .get(String(wd.destination_id_snapshot)) as Record<string, unknown> | undefined;
    if (Date.parse(now) < Date.parse(String(wd.created_at_iso)) + CANCEL_MS) {
      throw new DomainError(409, 'WITHDRAWAL_TOO_EARLY', 'The 12-hour cancellation window is still open.');
    }
    if (!destRow || Date.parse(now) < Date.parse(String(destRow.eligible_at_iso))) {
      throw new DomainError(
        409,
        'DESTINATION_NOT_ELIGIBLE',
        'Pinned destination address has not cleared the 5-day security delay.'
      );
    }

    const amountSats = Number(wd.amount_sats);
    const holdBal = this.getAccountBalance('member:btc:hold:autowithdraw', 'BTC');
    if (holdBal < amountSats) {
      throw new DomainError(
        409,
        'HOLD_BALANCE_MISMATCH',
        `Auto-withdrawal hold balance (${holdBal}) is less than sweep amount (${amountSats}).`
      );
    }

    const txid = `simtx_${sha256Hex(`${withdrawalId}:${now}`).slice(0, 24)}`;
    this.postJournal({
      category: 'AUTOWITHDRAW_BROADCAST',
      memo: `Simulated on-chain broadcast ${txid} of ${formatBtcFromSats(amountSats)} to pinned address ${String(wd.destination_address_snapshot)}`,
      referenceId: withdrawalId,
      createdAtIso: now,
      postings: [
        { accountId: 'system:btc:onchain_outbox', asset: 'BTC', direction: 'DEBIT', amountMinor: amountSats },
        { accountId: 'member:btc:hold:autowithdraw', asset: 'BTC', direction: 'CREDIT', amountMinor: amountSats },
      ],
    });

    this.db
      .prepare(
        `UPDATE auto_withdrawals
         SET status = 'BROADCAST_SIMULATED', broadcast_tx_id = ?, pause_reason = NULL, updated_at_iso = ?
         WHERE id = ?`
      )
      .run(txid, now, withdrawalId);

    this.logAudit(
      'autowithdraw',
      'BROADCAST_SIMULATED',
      'OK',
      `Broadcast ${withdrawalId} (${formatBtcFromSats(amountSats)}) to pinned ${String(wd.destination_label_snapshot)} (txid=${txid}).`,
      now
    );
    return { withdrawalId, broadcastTxId: txid };
  }

  broadcastAutoWithdrawal(
    withdrawalId: string,
    opts: { idempotencyKey: string; confirmPinnedDestination?: boolean }
  ): { withdrawal: AutoWithdrawalRecord; idempotentReplay: boolean; snapshot: WorkbenchSnapshot } {
    const { result, idempotentReplay } = this.withImmediateTx(() =>
      this.runIdempotentInTx(
        opts.idempotencyKey,
        'BROADCAST_AUTOWITHDRAWAL',
        { withdrawalId, confirmPinnedDestination: Boolean(opts.confirmPinnedDestination) },
        () => {
          return this.broadcastInTransaction(withdrawalId, Boolean(opts.confirmPinnedDestination), this.getClockIso());
        }
      )
    );

    const snapshot = this.getSnapshot();
    const withdrawal = snapshot.autoWithdrawal.withdrawals.find((w) => w.id === result.withdrawalId)!;
    return { withdrawal, idempotentReplay, snapshot };
  }

  cancelAutoWithdrawal(
    withdrawalId: string,
    idempotencyKey: string
  ): { withdrawal: AutoWithdrawalRecord; idempotentReplay: boolean; snapshot: WorkbenchSnapshot } {
    const { result, idempotentReplay } = this.withImmediateTx(() =>
      this.runIdempotentInTx(idempotencyKey, 'CANCEL_AUTOWITHDRAWAL', { withdrawalId }, () => {
        const wd = this.db
          .prepare('SELECT * FROM auto_withdrawals WHERE id = ?')
          .get(withdrawalId) as Record<string, unknown> | undefined;
        if (!wd) {
          throw new DomainError(404, 'WITHDRAWAL_NOT_FOUND', `Auto-withdrawal ${withdrawalId} not found.`);
        }
        if (wd.status === 'BROADCAST_SIMULATED') {
          throw new DomainError(409, 'ALREADY_BROADCAST', 'Cannot cancel a broadcast withdrawal.');
        }
        if (wd.status === 'CANCELED' || Number(wd.hold_released) === 1) {
          return { withdrawalId, releasedSats: 0 };
        }

        const amountSats = Number(wd.amount_sats);
        const now = this.getClockIso();
        if (wd.status === 'QUEUED' && Date.parse(now) >= Date.parse(String(wd.created_at_iso)) + CANCEL_MS) {
          throw new DomainError(409, 'CANCELLATION_CLOSED', 'The 12-hour cancellation window has closed.');
        }
        this.postJournal({
          category: 'AUTOWITHDRAW_CANCEL_RELEASE',
          memo: `Canceled auto-withdrawal ${withdrawalId}; released ${formatBtcFromSats(amountSats)} hold back to available settled BTC`,
          referenceId: withdrawalId,
          createdAtIso: now,
          postings: [
            { accountId: 'member:btc:settled', asset: 'BTC', direction: 'DEBIT', amountMinor: amountSats },
            { accountId: 'member:btc:hold:autowithdraw', asset: 'BTC', direction: 'CREDIT', amountMinor: amountSats },
          ],
        });

        this.db
          .prepare(
            `UPDATE auto_withdrawals
             SET status = 'CANCELED', hold_released = 1, updated_at_iso = ?
             WHERE id = ?`
          )
          .run(now, withdrawalId);

        this.logAudit(
          'autowithdraw',
          'CANCEL_AUTOWITHDRAWAL',
          'OK',
          `Canceled ${withdrawalId} and released ${formatBtcFromSats(amountSats)} hold once.`,
          now
        );
        return { withdrawalId, releasedSats: amountSats };
      })
    );

    const snapshot = this.getSnapshot();
    const withdrawal = snapshot.autoWithdrawal.withdrawals.find((w) => w.id === result.withdrawalId)!;
    return { withdrawal, idempotentReplay, snapshot };
  }

  // --- SCREEN 2 MUTATIONS (Send Globally Partner Webhooks, Reconciliation & Refund) ---

  processPartnerWebhook(
    rawBody: string,
    signatureHeader: string | undefined,
    secret: string = DEFAULT_PARTNER_WEBHOOK_SECRET
  ): {
    accepted: boolean;
    disposition: string;
    transfer: SendGloballyTransfer;
    snapshot: WorkbenchSnapshot;
  } {
    let parsed: {
      partnerEventId: string;
      partnerRef: string;
      eventType: 'PAYOUT_PENDING' | 'PAYOUT_CONFIRMED' | 'PAYOUT_FAILED_NON_DELIVERY';
      nonDeliveryConfirmed?: boolean;
      recoverableFunded?: boolean;
      note?: string;
    };

    try {
      parsed = JSON.parse(rawBody);
    } catch {
      throw new DomainError(400, 'INVALID_WEBHOOK_JSON', 'Partner webhook body is not valid JSON.');
    }

    const sigValid = verifyPartnerWebhookSignature(rawBody, signatureHeader, secret);
    let authError: DomainError | null = null;

    const outcome = this.withImmediateTx(() => {
      const txRow = this.db
        .prepare('SELECT * FROM send_globally_transfers WHERE partner_ref = ?')
        .get(parsed.partnerRef) as Record<string, unknown> | undefined;
      if (!txRow) {
        throw new DomainError(404, 'TRANSFER_NOT_FOUND', `Unknown partnerRef ${parsed.partnerRef}.`);
      }
      const transferId = String(txRow.id);
      const now = this.getClockIso();
      const evtLogId = `pevt_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      const payloadSummary = `${parsed.eventType} (${parsed.partnerEventId})${parsed.note ? ` — ${parsed.note}` : ''}`;

      // 1. Verify HMAC-SHA256 signature BEFORE any state mutation
      if (!sigValid) {
        this.db
          .prepare(
            `INSERT INTO partner_events (id, transfer_id, partner_event_id, event_type, signature_valid, accepted, disposition, received_at_iso, payload_summary)
             VALUES (?, ?, ?, ?, 0, 0, 'REJECTED_INVALID_SIGNATURE', ?, ?)`
          )
          .run(evtLogId, transferId, parsed.partnerEventId, parsed.eventType, now, payloadSummary);
        this.logAudit(
          'send_globally',
          'WEBHOOK_INVALID_SIGNATURE',
          'BLOCKED',
          `Rejected forged webhook ${parsed.partnerEventId} for ${String(txRow.support_ref)}: invalid HMAC-SHA256 signature.`,
          now
        );
        authError = new DomainError(
          401,
          'INVALID_WEBHOOK_SIGNATURE',
          'Partner webhook HMAC-SHA256 signature verification failed. Zero state changes made.'
        );
        return { transferId, accepted: false, disposition: 'REJECTED_INVALID_SIGNATURE' };
      }

      // 2. Duplicate event deduplication by (transfer_id, partner_event_id)
      const dup = this.db
        .prepare(
          'SELECT id FROM partner_events WHERE transfer_id = ? AND partner_event_id = ? AND accepted = 1'
        )
        .get(transferId, parsed.partnerEventId);
      if (dup) {
        this.db
          .prepare(
            `INSERT INTO partner_events (id, transfer_id, partner_event_id, event_type, signature_valid, accepted, disposition, received_at_iso, payload_summary)
             VALUES (?, ?, ?, ?, 1, 0, 'DUPLICATE_EVENT_IGNORED', ?, ?)`
          )
          .run(evtLogId, transferId, parsed.partnerEventId, parsed.eventType, now, payloadSummary);
        this.logAudit(
          'send_globally',
          'WEBHOOK_DUPLICATE_IGNORED',
          'REPLAY',
          `Ignored duplicate partner event ${parsed.partnerEventId} for ${String(txRow.support_ref)}; ledger unchanged.`,
          now
        );
        return { transferId, accepted: false, disposition: 'DUPLICATE_EVENT_IGNORED' };
      }

      const curStatus = String(txRow.status) as SendGloballyStatus;
      const terminalOutcome = String(txRow.terminal_outcome);
      const history = JSON.parse(String(txRow.state_history_json)) as SendGloballyTransfer['stateHistory'];

      // 3. Terminal states (CONFIRMED_PAYOUT / REFUNDED) can NEVER regress or double-settle!
      if (terminalOutcome !== 'NONE') {
        this.db
          .prepare(
            `INSERT INTO partner_events (id, transfer_id, partner_event_id, event_type, signature_valid, accepted, disposition, received_at_iso, payload_summary)
             VALUES (?, ?, ?, ?, 1, 0, 'IGNORED_TERMINAL_STATE_IMMUTABLE', ?, ?)`
          )
          .run(evtLogId, transferId, parsed.partnerEventId, parsed.eventType, now, payloadSummary);
        this.logAudit(
          'send_globally',
          'WEBHOOK_STALE_AFTER_TERMINAL',
          'BLOCKED',
          `Ignored stale ${parsed.eventType} (${parsed.partnerEventId}) because ${String(txRow.support_ref)} is already terminal (${curStatus}).`,
          now
        );
        return { transferId, accepted: false, disposition: 'IGNORED_TERMINAL_STATE_IMMUTABLE' };
      }

      // Provider retries can have new IDs. A funded return has already consumed the escrow.
      if (curStatus === 'FAILED_REFUND_ELIGIBLE' || curStatus === 'PAYOUT_CONFLICT_REVIEW') {
        const conflict = parsed.eventType === 'PAYOUT_CONFIRMED' && curStatus === 'FAILED_REFUND_ELIGIBLE';
        if (conflict) {
          history.push({
            timestampIso: now, fromStatus: curStatus, toStatus: 'PAYOUT_CONFLICT_REVIEW',
            actor: 'partner_webhook', note: 'Payout reported after funds were returned. Hold the refund for review.',
          });
          this.db.prepare(
            `UPDATE send_globally_transfers SET status = 'PAYOUT_CONFLICT_REVIEW',
             partner_outcome_known = 0, non_delivery_confirmed = 0, stage_recipient_payout = 'AWAITING_CONFIRMATION',
             last_verified_at_iso = ?, state_history_json = ? WHERE id = ?`
          ).run(now, JSON.stringify(history), transferId);
        }
        const disposition = conflict || curStatus === 'PAYOUT_CONFLICT_REVIEW'
          ? 'PAYOUT_CONFLICT_REVIEW' : 'IGNORED_AFTER_FUNDED_RETURN';
        this.db.prepare(
          `INSERT INTO partner_events (id, transfer_id, partner_event_id, event_type, signature_valid, accepted, disposition, received_at_iso, payload_summary)
           VALUES (?, ?, ?, ?, 1, 0, ?, ?, ?)`
        ).run(evtLogId, transferId, parsed.partnerEventId, parsed.eventType, disposition, now, payloadSummary);
        this.logAudit('send_globally', disposition, 'BLOCKED', payloadSummary, now);
        return { transferId, accepted: false, disposition };
      }

      // 4. Process valid transition
      if (parsed.eventType === 'PAYOUT_CONFIRMED') {
        const phpCentavos = Number(txRow.payout_php_centavos);
        this.postJournal({
          category: 'SEND_GLOBALLY_PAYOUT_CONFIRMED',
          memo: `Partner confirmed PHP payout for ${String(txRow.support_ref)} (${parsed.partnerEventId})`,
          referenceId: transferId,
          createdAtIso: now,
          postings: [
            { accountId: 'recipient:ph:confirmed_payout', asset: 'PHP', direction: 'DEBIT', amountMinor: phpCentavos },
            { accountId: 'partner:ph:payout_escrow', asset: 'PHP', direction: 'CREDIT', amountMinor: phpCentavos },
          ],
        });

        history.push({
          timestampIso: now,
          fromStatus: curStatus,
          toStatus: 'CONFIRMED_PAYOUT',
          actor: 'partner_webhook',
          note: `Authoritative payout confirmation received (${parsed.partnerEventId}). ${parsed.note ?? ''}`.trim(),
        });

        this.db
          .prepare(
            `UPDATE send_globally_transfers
             SET status = 'CONFIRMED_PAYOUT',
                 stage_recipient_payout = 'CONFIRMED',
                 partner_outcome_known = 1,
                 terminal_outcome = 'CONFIRMED_PAYOUT',
                 last_verified_at_iso = ?,
                 state_history_json = ?
             WHERE id = ?`
          )
          .run(now, JSON.stringify(history), transferId);

        this.db
          .prepare(
            `INSERT INTO partner_events (id, transfer_id, partner_event_id, event_type, signature_valid, accepted, disposition, received_at_iso, payload_summary)
             VALUES (?, ?, ?, ?, 1, 1, 'APPLIED_CONFIRMED_PAYOUT', ?, ?)`
          )
          .run(evtLogId, transferId, parsed.partnerEventId, parsed.eventType, now, payloadSummary);

        this.logAudit(
          'send_globally',
          'PAYOUT_CONFIRMED',
          'OK',
          `Confirmed recipient payout for ${String(txRow.support_ref)} via signed event ${parsed.partnerEventId}.`,
          now
        );
        return { transferId, accepted: true, disposition: 'APPLIED_CONFIRMED_PAYOUT' };
      }

      if (parsed.eventType === 'PAYOUT_FAILED_NON_DELIVERY') {
        const nonDelivery = parsed.nonDeliveryConfirmed === true;
        const funded = parsed.recoverableFunded === true;
        const phpCentavos = Number(txRow.payout_php_centavos);
        const usdCents = Number(txRow.sender_debit_usd_cents);

        if (!nonDelivery || !funded) {
          this.db
            .prepare(
              `INSERT INTO partner_events (id, transfer_id, partner_event_id, event_type, signature_valid, accepted, disposition, received_at_iso, payload_summary)
               VALUES (?, ?, ?, ?, 1, 0, 'HELD_UNVERIFIED_NON_DELIVERY_OR_UNFUNDED', ?, ?)`
            )
            .run(evtLogId, transferId, parsed.partnerEventId, parsed.eventType, now, payloadSummary);
          return {
            transferId,
            accepted: false,
            disposition: 'HELD_UNVERIFIED_NON_DELIVERY_OR_UNFUNDED',
          };
        }

        // Post PHP escrow return + explicit funded USD recoverable compensation entry (balanced per asset!)
        this.postJournal({
          category: 'SEND_GLOBALLY_PARTNER_CANCEL_FUNDED',
          memo: `Partner confirmed non-delivery & funded recoverable USD balance for ${String(txRow.support_ref)} (${parsed.partnerEventId})`,
          referenceId: transferId,
          createdAtIso: now,
          postings: [
            { accountId: 'partner:ph:cancelled_return', asset: 'PHP', direction: 'DEBIT', amountMinor: phpCentavos },
            { accountId: 'partner:ph:payout_escrow', asset: 'PHP', direction: 'CREDIT', amountMinor: phpCentavos },
            { accountId: 'partner:send_globally:usd_recoverable', asset: 'USD', direction: 'DEBIT', amountMinor: usdCents },
            { accountId: 'clearing:send_globally:usd_lightning', asset: 'USD', direction: 'CREDIT', amountMinor: usdCents },
          ],
        });

        history.push({
          timestampIso: now,
          fromStatus: curStatus,
          toStatus: 'FAILED_REFUND_ELIGIBLE',
          actor: 'partner_webhook',
          note: `Authoritative non-delivery confirmed & ${formatUsdFromCents(usdCents)} recoverable balance funded (${parsed.partnerEventId}). Refund now eligible.`,
        });

        this.db
          .prepare(
            `UPDATE send_globally_transfers
             SET status = 'FAILED_REFUND_ELIGIBLE',
                 stage_partner_dispatch = 'CANCELLED_NON_DELIVERY',
                 stage_recipient_payout = 'NON_DELIVERY_CONFIRMED',
                 partner_outcome_known = 1,
                 non_delivery_confirmed = 1,
                 recoverable_funded_usd_cents = ?,
                 last_verified_at_iso = ?,
                 state_history_json = ?
             WHERE id = ?`
          )
          .run(usdCents, now, JSON.stringify(history), transferId);

        this.db
          .prepare(
            `INSERT INTO partner_events (id, transfer_id, partner_event_id, event_type, signature_valid, accepted, disposition, received_at_iso, payload_summary)
             VALUES (?, ?, ?, ?, 1, 1, 'APPLIED_FAILED_REFUND_ELIGIBLE', ?, ?)`
          )
          .run(evtLogId, transferId, parsed.partnerEventId, parsed.eventType, now, payloadSummary);

        this.logAudit(
          'send_globally',
          'PARTNER_NON_DELIVERY_CONFIRMED',
          'OK',
          `Confirmed non-delivery & funded recoverable balance (${formatUsdFromCents(usdCents)}) for ${String(txRow.support_ref)}.`,
          now
        );
        return { transferId, accepted: true, disposition: 'APPLIED_FAILED_REFUND_ELIGIBLE' };
      }

      // PAYOUT_PENDING while still non-terminal: record heartbeat only
      this.db
        .prepare('UPDATE send_globally_transfers SET last_verified_at_iso = ? WHERE id = ?')
        .run(now, transferId);
      this.db
        .prepare(
          `INSERT INTO partner_events (id, transfer_id, partner_event_id, event_type, signature_valid, accepted, disposition, received_at_iso, payload_summary)
           VALUES (?, ?, ?, ?, 1, 1, 'RECORDED_PENDING_HEARTBEAT', ?, ?)`
        )
        .run(evtLogId, transferId, parsed.partnerEventId, parsed.eventType, now, payloadSummary);
      return { transferId, accepted: true, disposition: 'RECORDED_PENDING_HEARTBEAT' };
    });

    if (authError) {
      throw authError;
    }

    const snapshot = this.getSnapshot();
    const transfer = snapshot.sendGlobally.transfers.find((t) => t.id === outcome.transferId)!;
    return {
      accepted: outcome.accepted,
      disposition: outcome.disposition,
      transfer,
      snapshot,
    };
  }

  /**
   * Attempts a second payout dispatch -> ALWAYS blocked while original transfer is pending/escalated/terminal!
   */
  attemptDuplicatePayout(transferId: string): never {
    const tx = this.getSendGloballyState().transfers.find((t) => t.id === transferId);
    if (!tx) {
      throw new DomainError(404, 'TRANSFER_NOT_FOUND', `Transfer ${transferId} not found.`);
    }
    this.withImmediateTx(() => {
      this.logAudit(
        'send_globally',
        'SECOND_PAYOUT_BLOCKED',
        'BLOCKED',
        `Blocked second payout dispatch for ${tx.supportRef} (status=${tx.effectiveStatus}): original partner outcome must be reconciled first.`
      );
    });
    throw new DomainError(
      409,
      'DUPLICATE_PAYOUT_BLOCKED',
      `Cannot dispatch a second payout for ${tx.supportRef} while status is ${tx.effectiveStatus}. Reconcile the original partner reference (${tx.partnerRef}) instead.`
    );
  }

  issueSendGloballyRefund(
    transferId: string,
    opts: { idempotencyKey: string; expectedStatus?: string }
  ): { transfer: SendGloballyTransfer; idempotentReplay: boolean; snapshot: WorkbenchSnapshot } {
    let blockedErr: DomainError | null = null;
    let outcomeRes: { transferId: string } | null = null;
    let idempotentReplay = false;

    this.withImmediateTx(() => {
      const txRow = this.db
        .prepare('SELECT * FROM send_globally_transfers WHERE id = ?')
        .get(transferId) as Record<string, unknown> | undefined;
      if (!txRow) {
        throw new DomainError(404, 'TRANSFER_NOT_FOUND', `Transfer ${transferId} not found.`);
      }

      const storedStatus = String(txRow.status) as SendGloballyStatus;
      const supportRef = String(txRow.support_ref);

      // Check idempotent replay first if already refunded under same key
      const existingCmd = this.db
        .prepare('SELECT request_hash, response_json FROM commands WHERE idempotency_key = ?')
        .get(opts.idempotencyKey) as { request_hash: string; response_json: string } | undefined;
      if (existingCmd) {
        const reqHash = sha256Hex(
          stableStringify({
            commandType: 'REFUND_SEND_GLOBALLY',
            payload: { transferId, expectedStatus: opts.expectedStatus ?? null },
          })
        );
        if (existingCmd.request_hash !== reqHash) {
          throw new DomainError(
            409,
            'IDEMPOTENCY_KEY_CONFLICT',
            `Idempotency key "${opts.idempotencyKey}" already used with a different refund payload.`
          );
        }
        outcomeRes = JSON.parse(existingCmd.response_json) as { transferId: string };
        idempotentReplay = true;
        return;
      }

      if (storedStatus === 'CONFIRMED_PAYOUT') {
        this.logAudit(
          'send_globally',
          'REFUND_BLOCKED_ALREADY_CONFIRMED',
          'BLOCKED',
          `Blocked stale refund on ${supportRef}: late partner confirmation already settled payout. Zero ledger mutation.`
        );
        blockedErr = new DomainError(
          409,
          'TRANSFER_ALREADY_CONFIRMED',
          `Refund rejected: ${supportRef} already reached terminal CONFIRMED_PAYOUT. Zero ledger changes made.`
        );
        return;
      }

      if (storedStatus === 'REFUNDED') {
        this.logAudit(
          'send_globally',
          'REFUND_BLOCKED_ALREADY_REFUNDED',
          'BLOCKED',
          `Blocked duplicate refund on ${supportRef}: transfer was already refunded.`
        );
        blockedErr = new DomainError(
          409,
          'TRANSFER_ALREADY_REFUNDED',
          `Transfer ${supportRef} was already refunded once.`
        );
        return;
      }

      const nonDeliveryConfirmed = Number(txRow.non_delivery_confirmed) === 1;
      const recoverableCents = Number(txRow.recoverable_funded_usd_cents);
      const debitCents = Number(txRow.sender_debit_usd_cents);

      if (
        storedStatus !== 'FAILED_REFUND_ELIGIBLE' ||
        !nonDeliveryConfirmed ||
        recoverableCents < debitCents
      ) {
        this.logAudit(
          'send_globally',
          'PREMATURE_REFUND_BLOCKED',
          'BLOCKED',
          `Blocked premature refund on ${supportRef}: partner outcome unknown or non-delivery/recoverable balance not confirmed.`
        );
        blockedErr = new DomainError(
          409,
          'REFUND_NOT_ELIGIBLE',
          `Premature refund blocked for ${supportRef}: requires authoritative partner cancellation/failure, confirmed non-delivery, and funded recoverable balance.`
        );
        return;
      }

      const ran = this.runIdempotentInTx(
        opts.idempotencyKey,
        'REFUND_SEND_GLOBALLY',
        { transferId, expectedStatus: opts.expectedStatus ?? null },
        () => {
          const now = this.getClockIso();
          this.postJournal({
            category: 'SEND_GLOBALLY_REFUND',
            memo: `Verified refund of ${formatUsdFromCents(debitCents)} for ${supportRef} from funded recoverable balance`,
            referenceId: transferId,
            createdAtIso: now,
            postings: [
              { accountId: 'member:usd:settled', asset: 'USD', direction: 'DEBIT', amountMinor: debitCents },
              { accountId: 'partner:send_globally:usd_recoverable', asset: 'USD', direction: 'CREDIT', amountMinor: debitCents },
            ],
          });

          const history = JSON.parse(String(txRow.state_history_json)) as SendGloballyTransfer['stateHistory'];
          history.push({
            timestampIso: now,
            fromStatus: storedStatus,
            toStatus: 'REFUNDED',
            actor: 'recovery_operator',
            note: `Issued verified refund of ${formatUsdFromCents(debitCents)} from funded recoverable balance.`,
          });

          this.db
            .prepare(
              `UPDATE send_globally_transfers
               SET status = 'REFUNDED',
                   stage_sender_debit = 'REFUNDED',
                   terminal_outcome = 'REFUNDED',
                   last_verified_at_iso = ?,
                   state_history_json = ?
               WHERE id = ?`
            )
            .run(now, JSON.stringify(history), transferId);

          this.logAudit(
            'send_globally',
            'REFUND_ISSUED',
            'OK',
            `Refunded ${formatUsdFromCents(debitCents)} to sender for ${supportRef} (terminal state REFUNDED).`,
            now
          );

          return { transferId };
        }
      );

      outcomeRes = ran.result;
      idempotentReplay = ran.idempotentReplay;
    });

    if (blockedErr) {
      throw blockedErr;
    }

    const snapshot = this.getSnapshot();
    const transfer = snapshot.sendGlobally.transfers.find((t) => t.id === outcomeRes!.transferId)!;
    return { transfer, idempotentReplay, snapshot };
  }

  // --- SCREEN 3 MUTATIONS (Executable BTC-Funded Loan Payment / Margin-Call Cure) ---

  createLoanPaymentQuote(input?: {
    usdAmountCents?: number;
    purpose?: string;
  }): { quote: LoanPaymentQuote; snapshot: WorkbenchSnapshot } {
    const usdAmountCents = input?.usdAmountCents ?? 180_000; // $1,800.00 default cure/payment
    const purpose = input?.purpose ?? 'Simulated BTC-funded monthly payment / margin-call cure';
    if (!Number.isInteger(usdAmountCents) || usdAmountCents < 100) {
      throw new DomainError(400, 'INVALID_PAYMENT_AMOUNT', 'Payment amount must be at least $1.00 (100 cents).');
    }

    const quoteId = this.withImmediateTx(() => {
      // Expire any older PREVIEW quotes cleanly (no hold attached)
      this.db
        .prepare("UPDATE loan_payment_quotes SET status = 'EXPIRED' WHERE status = 'PREVIEW'")
        .run();

      const sim = this.getSimulationState();
      const availSats = this.getAccountBalance('member:btc:settled', 'BTC');
      const requiredSats = usdCentsToSatsCeil(usdAmountCents, sim.btcUsdCents);
      const now = sim.clockIso;
      const expiresAtIso = new Date(Date.parse(now) + QUOTE_TTL_MS).toISOString();
      const id = `lpq_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      const quoteHash = sha256Hex(
        stableStringify({
          id,
          usdAmountCents,
          btcSpotCentsSnapshot: sim.btcUsdCents,
          requiredSats,
          availableSatsSnapshot: availSats,
          expiresAtIso,
        })
      ).slice(0, 16);
      const idempotencyKey = `idem_loan_pay_${quoteHash}`;

      this.db
        .prepare(
          `INSERT INTO loan_payment_quotes
          (id, purpose, usd_amount_cents, btc_spot_cents_snapshot, required_sats, available_sats_snapshot, quote_hash, status, created_at_iso, expires_at_iso, reserved_at_iso, completed_at_iso, released_at_iso, idempotency_key)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'PREVIEW', ?, ?, NULL, NULL, NULL, ?)`
        )
        .run(
          id,
          purpose,
          usdAmountCents,
          sim.btcUsdCents,
          requiredSats,
          availSats,
          quoteHash,
          now,
          expiresAtIso,
          idempotencyKey
        );

      this.logAudit(
        'loans',
        'CREATE_PAYMENT_QUOTE',
        'OK',
        `Created loan payment quote ${id}: ${formatUsdFromCents(usdAmountCents)} = ${formatBtcFromSats(requiredSats)} at BTC ${formatUsdFromCents(sim.btcUsdCents)} (hash=${quoteHash}).`,
        now
      );
      return id;
    });

    const snapshot = this.getSnapshot();
    const quote = snapshot.loans.quoteHistory.find((q) => q.id === quoteId)!;
    return { quote, snapshot };
  }

  reserveLoanPaymentQuote(
    quoteId: string,
    opts: { quoteHash: string; idempotencyKey: string }
  ): { quote: LoanPaymentQuote; idempotentReplay: boolean; snapshot: WorkbenchSnapshot } {
    let blockedErr: DomainError | null = null;
    let idempotentReplay = false;

    this.withImmediateTx(() => {
      const q = this.db
        .prepare('SELECT * FROM loan_payment_quotes WHERE id = ?')
        .get(quoteId) as Record<string, unknown> | undefined;
      if (!q) {
        throw new DomainError(404, 'QUOTE_NOT_FOUND', `Loan payment quote ${quoteId} not found.`);
      }

      // Check idempotent replay first
      const existingCmd = this.db
        .prepare('SELECT request_hash FROM commands WHERE idempotency_key = ?')
        .get(opts.idempotencyKey) as { request_hash: string } | undefined;
      if (existingCmd) {
        const reqHash = sha256Hex(
          stableStringify({
            commandType: 'RESERVE_LOAN_PAYMENT',
            payload: { quoteId, quoteHash: opts.quoteHash },
          })
        );
        if (existingCmd.request_hash !== reqHash) {
          throw new DomainError(
            409,
            'IDEMPOTENCY_KEY_CONFLICT',
            `Idempotency key "${opts.idempotencyKey}" already used with a different payload.`
          );
        }
        idempotentReplay = true;
        return;
      }

      if (q.status !== 'PREVIEW') {
        blockedErr = new DomainError(
          409,
          'QUOTE_NOT_RESERVABLE',
          `Quote ${quoteId} is in status ${String(q.status)} and cannot be reserved.`
        );
        return;
      }

      const sim = this.getSimulationState();
      const clockMs = Date.parse(sim.clockIso);
      const expiresMs = Date.parse(String(q.expires_at_iso));
      const spotSnap = Number(q.btc_spot_cents_snapshot);
      const availSnap = Number(q.available_sats_snapshot);
      const reqSats = Number(q.required_sats);
      const liveAvailSats = this.getAccountBalance('member:btc:settled', 'BTC');

      if (String(q.quote_hash) !== opts.quoteHash) {
        this.logAudit('loans', 'RESERVE_STALE_HASH', 'BLOCKED', `Quote hash mismatch on ${quoteId}.`);
        blockedErr = new DomainError(409, 'STALE_QUOTE_HASH', 'Quote hash mismatch. Refresh quote before reserving.');
        return;
      }

      if (clockMs > expiresMs) {
        this.db.prepare("UPDATE loan_payment_quotes SET status = 'EXPIRED' WHERE id = ?").run(quoteId);
        this.logAudit('loans', 'RESERVE_QUOTE_EXPIRED', 'BLOCKED', `Rejected expired quote ${quoteId}. Zero ledger mutation.`);
        blockedErr = new DomainError(409, 'STALE_QUOTE_EXPIRED', 'Loan payment quote expired. Refresh quote to lock current spot price.');
        return;
      }

      if (sim.btcUsdCents !== spotSnap) {
        this.logAudit(
          'loans',
          'RESERVE_STALE_PRICE',
          'BLOCKED',
          `Rejected stale quote ${quoteId}: BTC spot moved ${formatUsdFromCents(spotSnap)} -> ${formatUsdFromCents(sim.btcUsdCents)}. Zero ledger mutation.`
        );
        blockedErr = new DomainError(
          409,
          'STALE_QUOTE_PRICE_CHANGED',
          `Stale quote rejected: BTC spot price moved from ${formatUsdFromCents(spotSnap)} to ${formatUsdFromCents(sim.btcUsdCents)}. Refresh quote before reserving.`
        );
        return;
      }

      if (liveAvailSats !== availSnap) {
        this.logAudit(
          'loans',
          'RESERVE_STALE_BALANCE',
          'BLOCKED',
          `Rejected stale quote ${quoteId}: available settled BTC changed ${formatBtcFromSats(availSnap)} -> ${formatBtcFromSats(liveAvailSats)}. Zero ledger mutation.`
        );
        blockedErr = new DomainError(
          409,
          'STALE_QUOTE_BALANCE_CHANGED',
          `Stale quote rejected: available settled BTC changed from ${formatBtcFromSats(availSnap)} to ${formatBtcFromSats(liveAvailSats)}. Refresh quote before reserving.`
        );
        return;
      }

      if (liveAvailSats < reqSats) {
        this.logAudit(
          'loans',
          'RESERVE_INSUFFICIENT_BTC',
          'BLOCKED',
          `Rejected quote ${quoteId}: need ${formatBtcFromSats(reqSats)} but only ${formatBtcFromSats(liveAvailSats)} settled BTC available.`
        );
        blockedErr = new DomainError(
          409,
          'INSUFFICIENT_AVAILABLE_BTC',
          `Insufficient available settled BTC (${formatBtcFromSats(liveAvailSats)}) for ${formatBtcFromSats(reqSats)} payment.`
        );
        return;
      }

      const ran = this.runIdempotentInTx(
        opts.idempotencyKey,
        'RESERVE_LOAN_PAYMENT',
        { quoteId, quoteHash: opts.quoteHash },
        () => {
          this.postJournal({
            category: 'LOAN_PAYMENT_RESERVE',
            memo: `Reserved ${formatBtcFromSats(reqSats)} for loan payment quote ${quoteId} (${formatUsdFromCents(Number(q.usd_amount_cents))})`,
            referenceId: quoteId,
            createdAtIso: sim.clockIso,
            postings: [
              { accountId: 'member:btc:hold:loan_payment', asset: 'BTC', direction: 'DEBIT', amountMinor: reqSats },
              { accountId: 'member:btc:settled', asset: 'BTC', direction: 'CREDIT', amountMinor: reqSats },
            ],
          });
          this.db
            .prepare(
              `UPDATE loan_payment_quotes
               SET status = 'RESERVED', reserved_at_iso = ?
               WHERE id = ?`
            )
            .run(sim.clockIso, quoteId);

          this.logAudit(
            'loans',
            'RESERVE_LOAN_PAYMENT',
            'OK',
            `Reserved ${formatBtcFromSats(reqSats)} for ${quoteId}. Sweepable BTC on Screen 1 immediately reduced.`,
            sim.clockIso
          );
          return { quoteId };
        }
      );
      idempotentReplay = ran.idempotentReplay;
    });

    if (blockedErr) {
      throw blockedErr;
    }

    const snapshot = this.getSnapshot();
    const quote = snapshot.loans.quoteHistory.find((q) => q.id === quoteId)!;
    return { quote, idempotentReplay, snapshot };
  }

  completeLoanPaymentQuote(
    quoteId: string,
    idempotencyKey: string
  ): { quote: LoanPaymentQuote; idempotentReplay: boolean; snapshot: WorkbenchSnapshot } {
    let blockedErr: DomainError | null = null;
    let idempotentReplay = false;

    this.withImmediateTx(() => {
      const q = this.db
        .prepare('SELECT * FROM loan_payment_quotes WHERE id = ?')
        .get(quoteId) as Record<string, unknown> | undefined;
      if (!q) {
        throw new DomainError(404, 'QUOTE_NOT_FOUND', `Loan payment quote ${quoteId} not found.`);
      }

      // Check idempotent replay first so repeated completion of an already-completed quote returns idempotently
      const existingCmd = this.db
        .prepare('SELECT request_hash FROM commands WHERE idempotency_key = ?')
        .get(idempotencyKey) as { request_hash: string } | undefined;
      if (existingCmd) {
        const reqHash = sha256Hex(
          stableStringify({
            commandType: 'COMPLETE_LOAN_PAYMENT',
            payload: { quoteId },
          })
        );
        if (existingCmd.request_hash !== reqHash) {
          throw new DomainError(
            409,
            'IDEMPOTENCY_KEY_CONFLICT',
            `Idempotency key "${idempotencyKey}" already used with a different payload.`
          );
        }
        idempotentReplay = true;
        return;
      }

      if (q.status !== 'RESERVED') {
        blockedErr = new DomainError(
          409,
          'QUOTE_NOT_RESERVED',
          `Quote ${quoteId} must be RESERVED to complete payment (current status: ${String(q.status)}).`
        );
        return;
      }

      const now = this.getClockIso();
      if (Date.parse(now) > Date.parse(String(q.expires_at_iso))) {
        // Release expired hold cleanly before rejecting — and do NOT record a completed command
        const reqSats = Number(q.required_sats);
        this.postJournal({
          category: 'LOAN_PAYMENT_HOLD_EXPIRED_RELEASE',
          memo: `Quote ${quoteId} expired before completion; released ${formatBtcFromSats(reqSats)} hold back to available settled BTC`,
          referenceId: quoteId,
          createdAtIso: now,
          postings: [
            { accountId: 'member:btc:settled', asset: 'BTC', direction: 'DEBIT', amountMinor: reqSats },
            { accountId: 'member:btc:hold:loan_payment', asset: 'BTC', direction: 'CREDIT', amountMinor: reqSats },
          ],
        });
        this.db
          .prepare(
            `UPDATE loan_payment_quotes SET status = 'EXPIRED', released_at_iso = ? WHERE id = ?`
          )
          .run(now, quoteId);
        this.logAudit(
          'loans',
          'HOLD_EXPIRED_RELEASED',
          'BLOCKED',
          `Quote ${quoteId} expired before execution; released ${formatBtcFromSats(reqSats)} hold cleanly.`,
          now
        );
        blockedErr = new DomainError(
          409,
          'QUOTE_EXPIRED_HOLD_RELEASED',
          `Quote ${quoteId} expired; reserved BTC hold was released cleanly. Request a fresh quote.`
        );
        return;
      }

      const ran = this.runIdempotentInTx(
        idempotencyKey,
        'COMPLETE_LOAN_PAYMENT',
        { quoteId },
        () => {
          const reqSats = Number(q.required_sats);
          const usdCents = Number(q.usd_amount_cents);

          // Simulated BTC -> USD conversion balanced per asset through explicit clearing accounts!
          this.postJournal({
            category: 'LOAN_PAYMENT_COMPLETED',
            memo: `Completed BTC-funded loan payment ${quoteId}: ${formatBtcFromSats(reqSats)} -> ${formatUsdFromCents(usdCents)} via FX clearing accounts`,
            referenceId: quoteId,
            createdAtIso: now,
            postings: [
              { accountId: 'clearing:fx:btc_usd', asset: 'BTC', direction: 'DEBIT', amountMinor: reqSats },
              { accountId: 'member:btc:hold:loan_payment', asset: 'BTC', direction: 'CREDIT', amountMinor: reqSats },
              { accountId: 'loan:usd:repayments', asset: 'USD', direction: 'DEBIT', amountMinor: usdCents },
              { accountId: 'clearing:fx:usd_btc', asset: 'USD', direction: 'CREDIT', amountMinor: usdCents },
            ],
          });

          this.db
            .prepare(
              `UPDATE loan_payment_quotes
               SET status = 'COMPLETED', completed_at_iso = ?
               WHERE id = ?`
            )
            .run(now, quoteId);

          this.db
            .prepare(
              `UPDATE simulation_state
               SET member_live_loan_principal_cents = MAX(0, member_live_loan_principal_cents - ?),
                   member_live_loan_paid_cents = member_live_loan_paid_cents + ?
               WHERE id = 1`
            )
            .run(usdCents, usdCents);

          this.logAudit(
            'loans',
            'COMPLETE_LOAN_PAYMENT',
            'OK',
            `Completed loan payment ${quoteId} (${formatBtcFromSats(reqSats)} -> ${formatUsdFromCents(usdCents)}) once.`,
            now
          );
          return { quoteId, completed: true };
        }
      );

      idempotentReplay = ran.idempotentReplay;
    });

    if (blockedErr) {
      throw blockedErr;
    }

    const snapshot = this.getSnapshot();
    const quote = snapshot.loans.quoteHistory.find((q) => q.id === quoteId)!;
    return { quote, idempotentReplay, snapshot };
  }

  releaseLoanPaymentHold(
    quoteId: string,
    opts: { idempotencyKey: string; reason: 'CANCELED' | 'EXPIRED' }
  ): { quote: LoanPaymentQuote; idempotentReplay: boolean; snapshot: WorkbenchSnapshot } {
    const { idempotentReplay } = this.withImmediateTx(() =>
      this.runIdempotentInTx(
        opts.idempotencyKey,
        'RELEASE_LOAN_PAYMENT_HOLD',
        { quoteId, reason: opts.reason },
        () => {
          const q = this.db
            .prepare('SELECT * FROM loan_payment_quotes WHERE id = ?')
            .get(quoteId) as Record<string, unknown> | undefined;
          if (!q) {
            throw new DomainError(404, 'QUOTE_NOT_FOUND', `Loan payment quote ${quoteId} not found.`);
          }
          if (q.status === 'COMPLETED') {
            throw new DomainError(409, 'ALREADY_COMPLETED', 'Cannot release hold on a completed loan payment.');
          }
          const now = this.getClockIso();
          if (q.status === 'RESERVED' && !q.released_at_iso) {
            const reqSats = Number(q.required_sats);
            this.postJournal({
              category:
                opts.reason === 'EXPIRED'
                  ? 'LOAN_PAYMENT_HOLD_EXPIRED_RELEASE'
                  : 'LOAN_PAYMENT_HOLD_CANCELED_RELEASE',
              memo: `${opts.reason === 'EXPIRED' ? 'Expired' : 'Canceled'} loan payment quote ${quoteId}; released ${formatBtcFromSats(reqSats)} back to available settled BTC`,
              referenceId: quoteId,
              createdAtIso: now,
              postings: [
                { accountId: 'member:btc:settled', asset: 'BTC', direction: 'DEBIT', amountMinor: reqSats },
                { accountId: 'member:btc:hold:loan_payment', asset: 'BTC', direction: 'CREDIT', amountMinor: reqSats },
              ],
            });
            this.db
              .prepare(
                `UPDATE loan_payment_quotes SET status = ?, released_at_iso = ? WHERE id = ?`
              )
              .run(opts.reason, now, quoteId);
            this.logAudit(
              'loans',
              opts.reason === 'EXPIRED' ? 'EXPIRE_LOAN_HOLD' : 'CANCEL_LOAN_HOLD',
              'OK',
              `Released ${formatBtcFromSats(reqSats)} hold for ${quoteId} (${opts.reason}) exactly once.`,
              now
            );
          } else if (q.status === 'PREVIEW') {
            this.db
              .prepare(`UPDATE loan_payment_quotes SET status = ? WHERE id = ?`)
              .run(opts.reason, quoteId);
          }
          return { quoteId, reason: opts.reason };
        }
      )
    );

    const snapshot = this.getSnapshot();
    const quote = snapshot.loans.quoteHistory.find((q) => q.id === quoteId)!;
    return { quote, idempotentReplay, snapshot };
  }
}
