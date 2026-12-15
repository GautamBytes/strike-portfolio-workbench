import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { StrikeWorkbenchStore } from '../src/server/db.js';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '..');
const SCREENSHOT_DIR = path.join(PROJECT_ROOT, 'test-results', 'screenshots');
const API_PORT = 4297;
const PARTNER_PORT = 4298;
const BASE_URL = `http://127.0.0.1:${API_PORT}`;

let serverProc: ChildProcess | null = null;
let tempDir = '';
let dbPath = '';

async function waitForHealth(url: string, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const resp = await fetch(`${url}/healthz`);
      if (resp.ok) return;
    } catch {
      // retry until ready
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url}/healthz`);
}

function attachStrictLocalGuards(context: BrowserContext, page: Page): {
  outboundRequests: string[];
  consoleErrors: string[];
  pageErrors: string[];
} {
  const outboundRequests: string[] = [];
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  context.on('request', (req) => {
    const rawUrl = req.url();
    if (rawUrl.startsWith('data:') || rawUrl.startsWith('blob:') || rawUrl.startsWith('about:')) {
      return;
    }
    try {
      const u = new URL(rawUrl);
      if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') {
        outboundRequests.push(rawUrl);
      }
    } catch {
      outboundRequests.push(rawUrl);
    }
  });

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = msg.text();
      // Expected intentional 409 Conflict rejections (blocked duplicate payout, premature refund, stale quote)
      if (text.includes('status of 409 (Conflict)')) return;
      consoleErrors.push(text);
    }
  });

  page.on('pageerror', (err) => {
    pageErrors.push(String(err));
  });

  return { outboundRequests, consoleErrors, pageErrors };
}

function readDb<T>(fn: (store: StrikeWorkbenchStore) => T): T {
  const store = new StrikeWorkbenchStore(dbPath);
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

test.describe.serial('Strike Portfolio Workbench — Production Build E2E & Invariants', () => {
  test.beforeAll(async () => {
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'strike-wb-e2e-'));
    dbPath = path.join(tempDir, 'workbench.sqlite');

    const serverEntry = path.join(PROJECT_ROOT, 'dist', 'server', 'server', 'index.js');
    if (!fs.existsSync(serverEntry)) {
      throw new Error(`Built server entry not found at ${serverEntry}. Run npm run build first.`);
    }

    serverProc = spawn(process.execPath, [serverEntry], {
      cwd: PROJECT_ROOT,
      env: {
        ...process.env,
        PORT: String(API_PORT),
        PARTNER_PORT: String(PARTNER_PORT),
        STRIKE_WORKBENCH_DB: dbPath,
      },
      stdio: 'pipe',
    });

    await waitForHealth(BASE_URL);
    await waitForHealth(`http://127.0.0.1:${PARTNER_PORT}`);
  });

  test.afterAll(async () => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
    }
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('Screen 1 — Auto-Withdrawal Preview: waiting state, 2-worker OS race, destination pinning, 5-day delay, and hold release', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 810 } });
    const page = await context.newPage();
    const guards = attachStrictLocalGuards(context, page);

    await page.goto(BASE_URL + '/?tab=autowithdraw', { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Reset Demo' }).click();
    await expect(page.getByText('Independent prototype · simulated funds')).toBeVisible();

    // Initial waiting state: displayed 0.125 BTC > 0.10 threshold, available settled 0.085 BTC < threshold
    await expect(page.getByTestId('aw-displayed-btc')).toHaveText('₿0.12500000');
    await expect(page.getByTestId('aw-pending-btc')).toHaveText('₿0.04000000');
    await expect(page.getByTestId('aw-available-btc')).toHaveText('₿0.08500000');
    await expect(page.getByTestId('aw-status')).toHaveAttribute('data-state', 'WAITING_FOR_SETTLEMENT');

    // Settle deposit & race 2 independent SQLite WAL worker processes
    await page.getByRole('button', { name: /Settle Deposit & Run 2 Concurrent Workers/i }).click();
    await expect(page.getByTestId('aw-race')).toBeVisible();
    await expect(page.getByTestId('aw-created')).toHaveText('1 withdrawal');
    await expect(page.getByTestId('withdrawal-card-QUEUED')).toBeVisible();

    // Verify SQLite persisted state directly
    readDb((store) => {
      const count = store.db.prepare('SELECT COUNT(*) AS c FROM auto_withdrawals').get() as {
        c: number;
      };
      expect(count.c).toBe(1);
      expect(store.getAccountBalance('member:btc:hold:autowithdraw', 'BTC')).toBe(10_000_000);
      expect(store.getAccountBalance('member:btc:settled', 'BTC')).toBe(2_500_000);
      expect(store.getLedgerSnapshot().allPostingsBalanced).toBe(true);
    });

    await page.screenshot({
      path: path.join(SCREENSHOT_DIR, '1-autowithdrawal-worker-race.png'),
      fullPage: true, animations: "disabled",
    });

    // Change default destination while sweep is queued -> pauses with original destination pinned!
    await page.getByRole('button', { name: 'Switch Default to Hardware Multisig #2' }).click();
    await expect(page.getByTestId('withdrawal-card-PAUSED_DESTINATION_CHANGED')).toBeVisible();
    await expect(page.getByTestId('aw-status')).toHaveAttribute('data-state', 'PAUSED_DESTINATION_REVIEW');
    await expect(page.getByTestId('withdrawal-card-PAUSED_DESTINATION_CHANGED')).toContainText(
      'Hardware Wallet #1'
    );

    readDb((store) => {
      const wd = store.getAutoWithdrawalPreview().withdrawals[0];
      expect(wd.status).toBe('PAUSED_DESTINATION_CHANGED');
      expect(wd.destinationIdSnapshot).toBe('dest_cold_01');
    });

    await page.screenshot({
      path: path.join(SCREENSHOT_DIR, '2-autowithdrawal-paused-pinned.png'),
      fullPage: true, animations: "disabled",
    });

    // Add new address -> 5-day security delay -> advance +5 days -> becomes eligible
    await page.getByRole('button', { name: 'Add Address (5-Day Delay)' }).click();
    await expect(page.getByText('Locked (120h left)')).toBeVisible();
    await page.getByRole('button', { name: 'Fast-Forward Clock +5 Days' }).click();
    await expect(page.getByText('Locked (120h left)')).toHaveCount(0);

    // Cancel paused sweep -> hold released cleanly to 0 in SQLite
    await page.getByRole('button', { name: 'Cancel & Release Hold' }).click();
    await expect(page.getByTestId('aw-available-btc')).toHaveText('₿0.12500000');

    readDb((store) => {
      expect(store.getAccountBalance('member:btc:hold:autowithdraw', 'BTC')).toBe(0);
      expect(store.getAccountBalance('member:btc:settled', 'BTC')).toBe(12_500_000);
      expect(store.getLedgerSnapshot().allPostingsBalanced).toBe(true);
    });

    expect(guards.outboundRequests).toEqual([]);
    expect(guards.consoleErrors).toEqual([]);
    expect(guards.pageErrors).toEqual([]);
    await context.close();
  });

  test('Screen 2 — Send Globally Transfer Recovery: silence escalation, blocked actions, HMAC webhooks, late confirmation, and verified refund', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 810 } });
    const page = await context.newPage();
    const guards = attachStrictLocalGuards(context, page);

    await page.goto(BASE_URL + '/?tab=autowithdraw', { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Reset Demo' }).click();
    await page.getByRole('tab', { name: 'Send Globally' }).click();

    // Transfer 1: SG-2026-88412 ($500 -> ₱29,000)
    await page.getByRole('button', { name: 'Clock +20m (Past Estimate)' }).click();
    await expect(page.getByTestId('sg-effective-status')).toContainText(
      'Awaiting payout confirmation'
    );

    await page.getByRole('button', { name: /Clock \+60m \(Escalate >1h\)/i }).click();
    await expect(page.getByTestId('sg-effective-status')).toContainText(
      'Escalated — Partner silent > 1h past estimate'
    );

    // Reconcile while partner silent
    await page.getByRole('button', { name: 'Operations', exact: true }).click();
    await page.getByRole('button', { name: 'Reconcile via Partner Status API' }).click();
    await expect(page.getByText(/PARTNER_STILL_SILENT_OUTCOME_UNKNOWN/i)).toBeVisible();

    // Block second payout and premature refund
    await page.getByRole('button', { name: 'Attempt Second Payout (Blocked)' }).click();
    await expect(page.getByText(/Cannot dispatch a second payout/i)).toBeVisible();

    await page.getByRole('button', { name: 'Attempt Refund (Blocked Until Eligible)' }).click();
    await expect(page.getByText(/Refund blocked/i)).toBeVisible();

    // Emit invalid HMAC signature -> rejected 401
    await page.getByRole('button', { name: 'Partner: Emit Invalid HMAC Signature' }).click();
    await expect(page.getByText('Invalid (401)')).toBeVisible();

    // Emit late PAYOUT_CONFIRMED while recovery is open
    await page.getByRole('button', { name: 'Partner: Emit Late PAYOUT_CONFIRMED' }).click();
    await expect(page.getByTestId('sg-effective-status')).toContainText('Confirmed Payout (Terminal)');

    // Attempt stale refund after confirmation -> blocked with 0 USD mutation
    const usdBefore = readDb((s) => s.getAccountBalance('member:usd:settled', 'USD'));
    await page.getByRole('button', { name: 'Attempt Refund (Blocked Until Eligible)' }).click();
    await expect(page.getByText(/already reached terminal CONFIRMED_PAYOUT/i)).toBeVisible();
    expect(readDb((s) => s.getAccountBalance('member:usd:settled', 'USD'))).toBe(usdBefore);

    // Replay identical event twice + emit stale pending -> ignored, terminal state preserved
    await page.getByRole('button', { name: 'Partner: Replay Identical Event Twice' }).click();
    await expect(page.getByText('DUPLICATE_EVENT_IGNORED', { exact: true })).toBeVisible();

    await page.getByRole('button', { name: 'Partner: Emit Stale PENDING' }).click();
    await expect(page.getByText('IGNORED_TERMINAL_STATE_IMMUTABLE', { exact: true })).toBeVisible();
    await expect(page.getByTestId('sg-effective-status')).toContainText('Confirmed Payout (Terminal)');

    readDb((store) => {
      expect(store.getAccountBalance('recipient:ph:confirmed_payout', 'PHP')).toBe(2_900_000);
      const tx1 = store.getSendGloballyState().transfers.find((t) => t.id === 'tx_sg_01')!;
      expect(tx1.terminalOutcome).toBe('CONFIRMED_PAYOUT');
      expect(store.getLedgerSnapshot().allPostingsBalanced).toBe(true);
    });

    await page.screenshot({
      path: path.join(SCREENSHOT_DIR, '3-send-globally-late-confirm.png'),
      fullPage: true, animations: "disabled",
    });

    // Dedicated refund path on Transfer 2: SG-2026-88499 ($250 -> ₱14,500)
    await page.getByRole('button', { name: /SG-2026-88499/i }).click();
    await page.getByRole('button', { name: /Partner: Confirm Non-Delivery & Fund Refund/i }).click();
    await expect(page.getByTestId('sg-effective-status')).toContainText(
      'Non-Delivery Confirmed · Refund Eligible'
    );

    const usdBeforeRefund = readDb((s) => s.getAccountBalance('member:usd:settled', 'USD'));
    await page.getByRole('button', { name: 'Issue Verified Refund' }).click();
    await expect(page.getByTestId('sg-effective-status')).toContainText(
      'Verified Refund Issued (Terminal)'
    );

    readDb((store) => {
      expect(store.getAccountBalance('member:usd:settled', 'USD')).toBe(usdBeforeRefund + 25_000);
      const tx2 = store.getSendGloballyState().transfers.find((t) => t.id === 'tx_sg_02')!;
      expect(tx2.terminalOutcome).toBe('REFUNDED');
      expect(store.getLedgerSnapshot().allPostingsBalanced).toBe(true);
    });

    await page.screenshot({
      path: path.join(SCREENSHOT_DIR, '4-send-globally-refund-verified.png'),
      fullPage: true, animations: "disabled",
    });

    expect(guards.outboundRequests).toEqual([]);
    expect(guards.consoleErrors).toEqual([]);
    expect(guards.pageErrors).toEqual([]);
    await context.close();
  });

  test('Screen 3 — Loan Stress Preview: dual-loan replay, two-tab stale quote rejection, cross-screen hold on Screen 1, and idempotent completion', async ({
    browser,
  }) => {
    const context1 = await browser.newContext({ viewport: { width: 1440, height: 810 } });
    const page1 = await context1.newPage();
    const guards1 = attachStrictLocalGuards(context1, page1);

    const context2 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page2 = await context2.newPage();
    const guards2 = attachStrictLocalGuards(context2, page2);

    // Prepare settled 12.5M sats so Screen 1 clearly shows HELD_BY_LOAN_RESERVATION after hold
    await page1.goto(BASE_URL + '/?tab=autowithdraw', { waitUntil: 'networkidle' });
    await page1.getByRole('button', { name: 'Reset Demo' }).click();
    await page1.getByRole('button', { name: /Settle Deposit & Run 2 Concurrent Workers/i }).click();
    await expect(page1.getByTestId('withdrawal-card-QUEUED')).toBeVisible();
    await page1.getByRole('button', { name: 'Cancel & Release Hold' }).click();
    await expect(page1.getByTestId('aw-available-btc')).toHaveText('₿0.12500000');

    // Switch to Screen 3
    await page1.getByRole('tab', { name: 'Loans' }).click();

    // Verify Day 5 -30% BTC shock divergence (Standard Margin Call vs Volatility-Proof Active)
    await expect(page1.getByText('70% Margin Call (72h)')).toBeVisible();
    await expect(page1.getByText('71.43%', { exact: true })).toBeVisible();
    await expect(page1.getByText('57.14%', { exact: true })).toBeVisible();

    // Replay Day 6 partial repayment -> Standard cured (64.29%)
    await page1.getByRole('button', { name: '3. Day 6' }).click();
    await expect(page1.getByText('64.29%', { exact: true })).toBeVisible();

    // Replay Day 25 exact vs Day 25+1m -> missed payment grace boundary
    await page1.getByRole('button', { name: '5. Day 25' }).click();
    await expect(page1.getByText('Missed Payment (10d Grace)').first()).toBeVisible();
    await page1.getByRole('button', { name: '6. Day 25' }).click();
    await expect(page1.getByText('Partial Liquidation (Payment Default)').first()).toBeVisible();

    // Return to Day 5 for clean divergence display during live payment demo
    await page1.getByRole('button', { name: '2. Day 5' }).click();

    // Preview $2,700 quote in Context 1 at $90k/BTC (3,000,000 sats)
    const usdInput = page1.getByLabel('Simulated BTC-funded payment USD amount');
    await usdInput.fill('2700');
    await page1.getByRole('button', { name: 'Preview Quote' }).click();
    await expect(page1.getByTestId('loan-quote-status')).toHaveText('PREVIEW');

    // Open Context 2 (second tab) and move BTC spot price to $82k while Context 1 holds old quote!
    await page2.goto(`${BASE_URL}/?tab=loans`, { waitUntil: 'networkidle' });
    await page2.getByRole('button', { name: '$82k' }).click();
    await expect(page2.getByText('$82,000.00').first()).toBeVisible();

    // Back in Context 1: submit stale quote -> MUST reject 409 with zero ledger mutation!
    await page1.getByRole('button', { name: 'Reserve BTC Hold' }).click();
    await expect(page1.getByText(/Stale quote rejected: BTC spot price moved/i)).toBeVisible();
    expect(readDb((s) => s.getAccountBalance('member:btc:hold:loan_payment', 'BTC'))).toBe(0);

    // Refresh quote at $82k/BTC ($2,700 = 3,292,683 sats) and reserve BTC hold
    await page1.getByRole('button', { name: 'Refresh Quote' }).click();
    await expect(page1.getByTestId('loan-quote-status')).toHaveText('PREVIEW');
    await page1.getByRole('button', { name: 'Reserve BTC Hold' }).click();
    await expect(page1.getByTestId('loan-quote-status')).toHaveText('RESERVED');

    readDb((store) => {
      expect(store.getAccountBalance('member:btc:hold:loan_payment', 'BTC')).toBe(3_292_683);
      expect(store.getAccountBalance('member:btc:settled', 'BTC')).toBe(12_500_000 - 3_292_683);
      expect(store.getLedgerSnapshot().allPostingsBalanced).toBe(true);
    });

    await page1.screenshot({
      path: path.join(SCREENSHOT_DIR, '5-loan-stress-replay-and-hold.png'),
      fullPage: true, animations: "disabled",
    });

    // Switch to Screen 1 -> verify active loan hold immediately lowers sweepable/eligible BTC!
    await page1.getByRole('button', { name: 'View withdrawal impact' }).click();
    await expect(page1.getByTestId('aw-loan-hold-btc')).toHaveText('₿0.03292683');
    await expect(page1.getByTestId('aw-status')).toHaveAttribute('data-state', 'HELD_BY_LOAN_RESERVATION');

    await page1.screenshot({
      path: path.join(SCREENSHOT_DIR, '6-autowithdraw-with-loan-hold.png'),
      fullPage: true, animations: "disabled",
    });

    // Return to Screen 3, complete payment, and replay completion idempotently
    await page1.getByRole('tab', { name: 'Loans' }).click();
    await page1.getByRole('button', { name: 'Complete payment' }).click();
    await expect(page1.getByTestId('loan-quote-status')).toHaveText('COMPLETED');

    await page1.getByRole('button', { name: 'Replay payment' }).click();
    await expect(page1.getByText(/Idempotent replay/i)).toBeVisible();

    readDb((store) => {
      expect(store.getAccountBalance('member:btc:hold:loan_payment', 'BTC')).toBe(0);
      expect(store.getAccountBalance('loan:usd:repayments', 'USD')).toBe(270_000);
      expect(store.getAccountBalance('clearing:fx:btc_usd', 'BTC')).toBe(3_292_683);
      expect(store.getLedgerSnapshot().allPostingsBalanced).toBe(true);
    });

    expect(guards1.outboundRequests).toEqual([]);
    expect(guards1.consoleErrors).toEqual([]);
    expect(guards1.pageErrors).toEqual([]);
    expect(guards2.outboundRequests).toEqual([]);
    expect(guards2.consoleErrors).toEqual([]);
    expect(guards2.pageErrors).toEqual([]);

    await context2.close();
    await context1.close();
  });

  test('Conflicting partner outcomes freeze the refund and keep the customer informed', async ({ page }) => {
    await page.goto(BASE_URL);
    const click = (name: string | RegExp) => page.getByRole('button', { name }).click();
    await click('Reset Demo');
    await click('Operations');
    await click(/SG-2026-88499/);
    await click(/Confirm Non-Delivery & Fund Refund/);
    await expect(page.getByTestId('sg-title')).toHaveText('Refund ready');
    await click(/Emit Late PAYOUT_CONFIRMED/);
    await expect(page.getByTestId('sg-title')).toHaveText('Under review');
    await expect(page.getByRole('button', { name: 'Issue Verified Refund' })).toHaveCount(0);
    await click('Customer');
    await expect(page.getByText(/Both payout and refund are on hold/)).toBeVisible();
    await page.reload();
    await click(/SG-2026-88499/);
    await expect(page.getByTestId('sg-title')).toHaveText('Under review');
  });

  test('Equal-principal comparison responds to the slider and survives tab changes', async ({ page }) => {
    await page.setViewportSize({width: 1280, height: 720});
    await page.goto(BASE_URL + '/?tab=loans');
    await page.getByRole('button', {name: 'Equal loans'}).click();
    const slider = page.getByRole('slider', {name: 'Simulated Bitcoin price'});
    await expect(slider).toBeInViewport({ratio:1});
    await slider.press('End');
    await expect(page.getByTestId('loan-standard')).toContainText('40.00%');
    await page.getByRole('button', {name: '−45%'}).click();
    for (const testId of ['loan-standard', 'loan-protected']) {
      await expect(page.getByTestId(testId)).toContainText('72.73%');
    }
    await expect(page.getByTestId('loan-standard')).toContainText('Margin Call');
    await expect(page.getByTestId('loan-protected')).toContainText('Active');
    await page.getByRole('tab', {name:'Withdrawals'}).click();
    await page.getByRole('tab', {name:'Loans'}).click();
    await expect(slider).toHaveValue('55000');
  });

  test('Withdrawal countdown moves to the simulated broadcast exactly once', async ({ page }) => {
    await page.goto(BASE_URL + '/?tab=autowithdraw');
    const click = (name: string | RegExp) => page.getByRole('button', { name }).click();
    await click('Reset Demo');
    await expect(page.getByTestId('aw-after-keep')).toHaveText('₿0.06000000');
    await expect(page.getByTestId('aw-sweepable-btc')).toHaveText('₿0.00000000');
    await expect(page.getByTestId('aw-projected')).toHaveText('₿0.10000000');
    await click(/Settle Deposit & Run 2 Concurrent Workers/i);
    await expect(page.getByTestId('aw-cancel-countdown')).toHaveText('12h');
    await click('Advance to 12h');
    await expect(page.getByTestId('aw-broadcast-countdown')).toHaveText('In 12h');
    await click('Advance to 24h');
    await expect(page.getByTestId('withdrawal-card-BROADCAST_SIMULATED')).toBeVisible();
    await expect(page.getByTestId('aw-reserved-btc')).toHaveText('₿0.00000000');
    expect(readDb(store => store.getAccountBalance('system:btc:onchain_outbox','BTC'))).toBe(10_000_000);
  });

  test('Responsive reflow (1440px, 768px, 390px) and keyboard navigation across all three screens', async ({
    browser,
  }) => {
    const viewports = [
      { width: 1440, height: 810 },
      { width: 1280, height: 720 },
      { width: 768, height: 1024 },
      { width: 390, height: 844 },
    ];

    for (const vp of viewports) {
      const context = await browser.newContext({ viewport: vp });
      const page = await context.newPage();
      const guards = attachStrictLocalGuards(context, page);

      await page.goto(BASE_URL, { waitUntil: 'networkidle' });
      if (vp.width === 1440) {
        await page.getByRole('button', { name: 'Reset Demo' }).click();
      }

      // Keyboard roving tab navigation check
      await page.locator('#tab-sendglobally').focus();
      await expect(page.locator('#tab-sendglobally')).toBeFocused();

      // Check 0px horizontal overflow on Screen 1
      let overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth
      );
      expect(overflow, `Screen 1 horizontal overflow at ${vp.width}px`).toBeLessThanOrEqual(0);

      if (vp.width === 390) {
        await page.screenshot({
          path: path.join(SCREENSHOT_DIR, '7-mobile-transfer.png'),
          fullPage: true, animations: "disabled",
        });
      }

      // ArrowRight -> Screen 2
      await page.keyboard.press('ArrowRight');
      await expect(page.locator('#tab-autowithdraw')).toBeFocused();
      await expect(page.locator('#tab-autowithdraw')).toHaveAttribute('aria-selected', 'true');
      overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth
      );
      expect(overflow, `Screen 2 horizontal overflow at ${vp.width}px`).toBeLessThanOrEqual(0);

      // ArrowRight -> Screen 3
      await page.keyboard.press('ArrowRight');
      await expect(page.locator('#tab-loans')).toBeFocused();
      await expect(page.locator('#tab-loans')).toHaveAttribute('aria-selected', 'true');
      overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth
      );
      expect(overflow, `Screen 3 horizontal overflow at ${vp.width}px`).toBeLessThanOrEqual(0);

      // ArrowLeft -> back to Screen 2
      await page.keyboard.press('ArrowLeft');
      await expect(page.locator('#tab-autowithdraw')).toBeFocused();

      expect(guards.outboundRequests).toEqual([]);
      expect(guards.consoleErrors).toEqual([]);
      expect(guards.pageErrors).toEqual([]);
      await context.close();
    }
  });

  test('Shared ledger across transfers, withdrawals and loans without an intervening reset', async ({
    browser,
  }) => {
    const context1 = await browser.newContext({ viewport: { width: 1440, height: 810 } });
    const page1 = await context1.newPage();
    const guards1 = attachStrictLocalGuards(context1, page1);

    const context2 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page2 = await context2.newPage();
    const guards2 = attachStrictLocalGuards(context2, page2);

    // Single Reset Demo at the very start — NO resets between screens!
    await page1.goto(BASE_URL, { waitUntil: 'networkidle' });
    await page1.getByRole('button', { name: 'Reset Demo' }).click();
    await expect(page1.getByText('2026-12-09 10:00 UTC')).toBeVisible();

    // Start with a transfer before its delivery estimate.
    await page1.getByRole('tab', { name: 'Send Globally' }).click();

    // Verify transfer is NOT yet escalated — still dispatched before 10:05 UTC estimate!
    await expect(page1.getByTestId('sg-effective-status')).toContainText(
      'Lightning Settled · Dispatched to Partner'
    );

    // +20m -> 10:20 UTC -> Awaiting payout confirmation
    await page1.getByRole('button', { name: 'Clock +20m (Past Estimate)' }).click();
    await expect(page1.getByText('2026-12-09 10:20 UTC')).toBeVisible();
    await expect(page1.getByTestId('sg-effective-status')).toContainText(
      'Awaiting payout confirmation (past estimate)'
    );

    // +60m -> 11:20 UTC -> Escalated (> 1h past estimate)
    await page1.getByRole('button', { name: /Clock \+60m \(Escalate >1h\)/i }).click();
    await expect(page1.getByText('2026-12-09 11:20 UTC')).toBeVisible();
    await expect(page1.getByTestId('sg-effective-status')).toContainText(
      'Escalated — Partner silent > 1h past estimate'
    );

    // Reconcile, blocked actions, invalid HMAC, late confirm, duplicate, stale pending
    await page1.getByRole('button', { name: 'Operations', exact: true }).click();
    await page1.getByRole('button', { name: 'Reconcile via Partner Status API' }).click();
    await page1.getByRole('button', { name: 'Attempt Second Payout (Blocked)' }).click();
    await page1.getByRole('button', { name: 'Attempt Refund (Blocked Until Eligible)' }).click();
    await page1.getByRole('button', { name: 'Partner: Emit Invalid HMAC Signature' }).click();
    await page1.getByRole('button', { name: 'Partner: Emit Late PAYOUT_CONFIRMED' }).click();
    await expect(page1.getByTestId('sg-effective-status')).toContainText(
      'Confirmed Payout (Terminal)'
    );
    await page1.getByRole('button', { name: 'Attempt Refund (Blocked Until Eligible)' }).click();
    await expect(page1.getByText(/already reached terminal CONFIRMED_PAYOUT/i)).toBeVisible();
    await page1.getByRole('button', { name: 'Partner: Replay Identical Event Twice' }).click();
    await expect(page1.getByText('DUPLICATE_EVENT_IGNORED', { exact: true })).toBeVisible();
    await page1.getByRole('button', { name: 'Partner: Emit Stale PENDING' }).click();
    await expect(page1.getByText('IGNORED_TERMINAL_STATE_IMMUTABLE', { exact: true })).toBeVisible();

    // Transfer 2 verified refund path
    await page1.getByRole('button', { name: /SG-2026-88499/i }).click();
    await page1.getByRole('button', { name: /Partner: Confirm Non-Delivery & Fund Refund/i }).click();
    await page1.getByRole('button', { name: 'Issue Verified Refund' }).click();
    await expect(page1.getByTestId('sg-effective-status')).toContainText(
      'Verified Refund Issued (Terminal)'
    );

    await page1.getByRole('tab', {name:'Withdrawals'}).click();
    // The same clock carries over into withdrawals.
    await expect(page1.getByTestId('aw-status')).toHaveAttribute('data-state', 'WAITING_FOR_SETTLEMENT');
    await page1.getByRole('button', { name: /Settle Deposit & Run 2 Concurrent Workers/i }).click();
    await expect(page1.getByTestId('aw-created')).toHaveText('1 withdrawal');

    await page1.getByRole('button', { name: 'Switch Default to Hardware Multisig #2' }).click();
    await expect(page1.getByTestId('withdrawal-card-PAUSED_DESTINATION_CHANGED')).toBeVisible();

    // Show new address locked (120h left) — intentionally do NOT advance +5 days
    await page1.getByRole('button', { name: 'Add Address (5-Day Delay)' }).click();
    await expect(page1.getByText('Locked (120h left)')).toBeVisible();
    await expect(page1.getByText('2026-12-09 11:20 UTC')).toBeVisible();

    // Keep settled deposit + canceled sweep (0.125 BTC available settled) for Step 3
    await page1.getByRole('button', { name: 'Cancel & Release Hold' }).click();
    await expect(page1.getByTestId('aw-available-btc')).toHaveText('₿0.12500000');
    await expect(page1.getByTestId('aw-sweepable-btc')).toHaveText('₿0.10000000');

    // --- STEP 3: Loan Stress Preview & Cross-Screen Hold (NO RESET!) ---
    await page1.getByRole('tab', { name: 'Loans' }).click();
    await expect(page1.getByText('70% Margin Call (72h)')).toBeVisible();

    const usdInput = page1.getByLabel('Simulated BTC-funded payment USD amount');
    await usdInput.fill('2700');
    await page1.getByRole('button', { name: 'Preview Quote' }).click();
    await expect(page1.getByTestId('loan-quote-status')).toHaveText('PREVIEW');

    // Second tab moves BTC spot to $82k -> stale quote rejected with 0 hold
    await page2.goto(`${BASE_URL}/?tab=loans`, { waitUntil: 'networkidle' });
    await page2.getByRole('button', { name: '$82k' }).click();
    await expect(page2.getByText('$82,000.00').first()).toBeVisible();

    await page1.getByRole('button', { name: 'Reserve BTC Hold' }).click();
    await expect(page1.getByText(/Stale quote rejected: BTC spot price moved/i)).toBeVisible();

    // Refresh & Reserve hold -> check Screen 1 immediately reflects reduced sweepable BTC!
    await page1.getByRole('button', { name: 'Refresh Quote' }).click();
    await page1.getByRole('button', { name: 'Reserve BTC Hold' }).click();
    await expect(page1.getByTestId('loan-quote-status')).toHaveText('RESERVED');

    await page1.getByRole('button', { name: 'View withdrawal impact' }).click();
    await expect(page1.getByTestId('aw-loan-hold-btc')).toHaveText('₿0.03292683');
    await expect(page1.getByTestId('aw-available-btc')).toHaveText('₿0.09207317');
    await expect(page1.getByTestId('aw-sweepable-btc')).toHaveText('₿0.00000000');
    await expect(page1.getByTestId('aw-status')).toHaveAttribute('data-state', 'HELD_BY_LOAN_RESERVATION');

    // Complete payment idempotently and assert balanced ledger across all 3 assets
    await page1.getByRole('tab', { name: 'Loans' }).click();
    await page1.getByRole('button', { name: 'Complete payment' }).click();
    await expect(page1.getByTestId('loan-quote-status')).toHaveText('COMPLETED');
    await page1.getByRole('button', { name: 'Replay payment' }).click();
    await expect(page1.getByText(/Idempotent replay/i)).toBeVisible();

    readDb((store) => {
      expect(store.getAccountBalance('member:btc:hold:loan_payment', 'BTC')).toBe(0);
      expect(store.getAccountBalance('loan:usd:repayments', 'USD')).toBe(270_000);
      expect(store.getAccountBalance('recipient:ph:confirmed_payout', 'PHP')).toBe(2_900_000);
      expect(store.getLedgerSnapshot().allPostingsBalanced).toBe(true);
    });

    expect(guards1.outboundRequests).toEqual([]);
    expect(guards1.consoleErrors).toEqual([]);
    expect(guards1.pageErrors).toEqual([]);
    expect(guards2.outboundRequests).toEqual([]);
    expect(guards2.consoleErrors).toEqual([]);
    expect(guards2.pageErrors).toEqual([]);

    await context2.close();
    await context1.close();
  });
});
