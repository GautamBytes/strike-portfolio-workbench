# Strike Portfolio Workbench

> **Independent prototype · simulated funds.** Not affiliated with or endorsed by Strike. Runs strictly locally on loopback (`127.0.0.1`) with synthetic accounts, balances, prices, addresses, and a local payout-partner simulator. Zero live APIs, wallets, Lightning nodes, or bank connections.

A single TypeScript workbench connecting three Strike-inspired workflows through one synthetic member (`Elena Vance (Synthetic)`, `@elena_sim`) and one shared **SQLite WAL double-entry ledger**:

1. **Auto-Withdrawal Preview (Lead Demo)** — explains why a sweep is waiting or queued by separating pending deposits, keep amount, and active loan-payment holds; proves two separate OS worker processes racing on the same settlement event reserve funds once; pins destination snapshots when the default destination changes; enforces the 5-day new-address delay.
2. **Send Globally Transfer Recovery** — USD → PHP corridor separating sender debit, Lightning settlement, partner dispatch, and recipient payout confirmation; handles silent partners past delivery estimate and +1h escalation via a separate local loopback partner simulator with `HMAC-SHA256`-signed webhooks, duplicate/stale event guards, and a dedicated non-delivery + funded-balance refund path.
3. **Loan Stress Preview** — side-by-side deterministic replay timeline comparing Standard (50% max initial LTV) and Volatility-Proof (40% max initial LTV) terms over identical dated price and payment events, paired with a separate executable BTC-funded payment flow that rejects stale quotes across tabs and mirrors active BTC holds directly onto Screen 1.

---

## Quick Start (Local Only)

Requires **Node.js 22+** (uses built-in `node:sqlite` in WAL mode).

```bash
npm install
npm run build
npm start
```

- Workbench UI & API: `http://127.0.0.1:4197`
- Separate Local Partner Simulator: `http://127.0.0.1:4198`
- Development hot-reload mode (`Vite` on `127.0.0.1:5182` proxying to `127.0.0.1:4197`):
  ```bash
  npm run dev
  ```
- Disposable database override:
  ```bash
  STRIKE_WORKBENCH_DB=/tmp/strike-wb-demo.sqlite npm start
  ```
- Click **Reset Demo** in the top bar at any time to wipe and deterministically reseed the disposable SQLite database and reset the local partner simulator.

---

## Verification Commands

```bash
npm run typecheck   # Client + server TypeScript strict typecheck
npm run build       # Production Vite bundle (with bundled Geist fonts) + compiled server & worker CLI
npm test            # Vitest: double-entry invariants, 2-OS-process worker race, HMAC webhooks, exact LTV & time boundaries
npm run test:e2e    # Playwright Chromium against built production server (1440/768/390px, keyboard nav, zero outbound requests, SQLite row assertions)
```

**Playwright browser resolution & fresh checkout setup:** `playwright.config.ts` uses `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` when set, falls back to installed macOS Chrome (`/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`) when available, and otherwise launches Playwright-managed Chromium. On a fresh checkout without macOS Chrome installed, install Playwright’s Chromium once or pass an explicit binary override:

```bash
# One-time Playwright-managed Chromium setup on a fresh checkout
npx playwright install chromium

# Or target a specific local Chrome/Chromium executable explicitly
PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH="/path/to/chrome-or-chromium" npm run test:e2e
```

---

## Policy Sources & Fixture Assumptions

Public Strike product references used as inspiration:
- Auto-withdrawals on the web: <https://strike.me/updates/auto-withdrawals-on-the-web/>
- Send Globally transfer & troubleshooting guide: <https://strike.me/support/can-i-send-money-globally/>
- Strike Loan Simulator: <https://strike.me/loan-simulator/>
- Volatility-Proof Loans announcement & rules: <https://strike.me/updates/volatility-proof-loans/>

Explicit synthetic fixture assumptions:
- **Double-entry units & clearing:** BTC stored in integer satoshis (`sats`), USD in integer cents, PHP in integer centavos. Every journal entry balances strictly per asset (`SUM(DEBIT) === SUM(CREDIT)` for each of `BTC`, `USD`, `PHP`) using explicit clearing accounts (`clearing:fx:btc_usd`, `clearing:fx:usd_btc`, `clearing:send_globally:usd_lightning`, `clearing:send_globally:php_liquidity`).
- **Auto-Withdrawal defaults:** `0.10000000 BTC` (`10,000,000 sats`) threshold, `0.02500000 BTC` (`2,500,000 sats`) keep amount, `0.08500000 BTC` initial settled balance + `0.04000000 BTC` pending deposit (`dep_btc_01`), 5-day (`120h`) new-address security delay.
- **Send Globally corridor:** Synthetic USD → PHP at `58.00 PHP/USD`. Transfer 1 (`SG-2026-88412`, `$500.00 → ₱29,000.00`) exercises partner silence, late confirmation, duplicate/stale/forged webhooks; Transfer 2 (`SG-2026-88499`, `$250.00 → ₱14,500.00`) exercises authoritative non-delivery + funded recoverable balance refund.
- **Loan Stress Preview terms:**
  - **Standard Term Loan:** `50%` max initial LTV (`$100,000` principal on `2.0 BTC` @ `$100,000/BTC`), `65%` warning, `70%` margin call with `72h` cure window to `≤ 65%`, `85%` immediate partial liquidation back to `65%`, `10-day` missed-payment grace.
  - **Volatility-Proof Term Loan:** `40%` max initial LTV (`$80,000` principal on `2.0 BTC` @ `$100,000/BTC`), **zero** price-triggered margin calls or liquidations, strict `10-day` missed-payment grace before partial collateral liquidation for overdue payments.
  - Replay timeline balances are strictly isolated from the live executable BTC-funded payment flow (`$18,000.00` synthetic live loan balance).
- **Typography:** Locally bundled open-license **Geist Sans** and **Geist Mono** (`@fontsource/geist-sans`, `@fontsource/geist-mono`, SIL OFL 1.1 in `docs/licenses/GEIST-OFL-1.1.txt`) so zero external font or CDN requests occur.

---

## What Is Real vs. Simulated

| Component | Implementation |
| --- | --- |
| Double-entry accounting & holds | **Real** SQLite WAL database (`node:sqlite`) with per-asset debit/credit validation, non-negative balance checks, and transactional `commands` idempotency table. |
| Auto-withdrawal concurrency check | **Real** concurrent OS child processes (`dist/server/server/workerCli.js`) opening independent SQLite WAL connections against the same settlement event. |
| Payout partner status & webhooks | **Real** separate loopback HTTP server (`127.0.0.1:4198`) serving `GET /partner/v1/payouts/:partnerRef` and delivering real `HMAC-SHA256`-signed webhooks to `POST /api/webhooks/partner`. |
| Bitcoin chain, Lightning, banks, prices, member | **Simulated** deterministic fixtures with synthetic txids, preimages, addresses, and adjustable simulation clock/BTC spot price. |

---

## Repeatable Demo Recording Sequence (~3–4 Minutes, Continuous Single Take)

Start from **one** clean **Reset Demo** on **Screen 1 (Auto-Withdrawal Preview)** (`Sim Clock: 2026-12-09 10:00 UTC`) and do **not** reset between screens:

1. **Auto-Withdrawal Preview (Lead Demo — keep clock at `10:00 UTC`):**
   - Point out `Displayed Total BTC = ₿0.12500000` (> `₿0.10` threshold) while `Available Settled = ₿0.08500000` (`WAITING_FOR_SETTLEMENT` because `₿0.04000000` is pending).
   - Click **Settle Deposit & Run 2 Concurrent Workers**. Show the **Two-Worker Concurrency Proof** table (`Created: 1`, one `CREATED_RESERVATION` and one `IDEMPOTENT_REPLAY`, `Available Settled = ₿0.02500000`, zero negative balance).
   - Click **Switch Default to Hardware Multisig #2**. Show the queued sweep immediately enters `PAUSED_DESTINATION_CHANGED` with `Bitkey Cold Vault #1` still pinned — never silently redirected.
   - Click **Add Address (5-Day Delay)** to show the newly added address is `Locked (120h left)`. **Skip advancing `+5 days`** here so the shared simulation clock stays at `10:00 UTC` for Screen 2's progression.
   - Click **Cancel & Release Hold** so `Available Settled` returns cleanly to `₿0.12500000` (`hold = 0`) while keeping the deposit settled for Step 3's cross-screen loan-hold demo.
2. **Send Globally Transfer Recovery (No Reset — Clock Starts at `10:00 UTC`):**
   - Switch to **2. Send Globally Transfer Recovery** (`SG-2026-88412`). Confirm status starts at `Lightning Settled · Dispatched to Partner` (before the `10:05 UTC` estimate).
   - Click **Clock +20m (Past Estimate)** (`10:20 UTC`) → confirm status transitions to **`Awaiting payout confirmation (past estimate)`**.
   - Click **Clock +60m (Escalate >1h)** (`11:20 UTC`) → confirm status transitions to **`Escalated — Partner silent > 1h past estimate`**.
   - Click **Reconcile via Partner Status API**, then demonstrate **Attempt Second Payout (Blocked)** and **Attempt Refund (Blocked Until Eligible)** both rejecting (`409`).
   - Click **Partner: Emit Invalid HMAC Signature** (`Invalid (401)`), then **Partner: Emit Late PAYOUT_CONFIRMED** while recovery is open. Attempt the stale refund again (blocked `409`, USD untouched), replay **Identical Event Twice** (`DUPLICATE_EVENT_IGNORED`), and emit **Stale PENDING** (`IGNORED_TERMINAL_STATE_IMMUTABLE`).
   - Switch to **SG-2026-88499 ($250.00)** → **Partner: Confirm Non-Delivery & Fund Refund** → **Issue Verified Refund** to show the clean refund path (`+$250.00` credited once).
3. **Loan Stress Preview & Cross-Screen Hold Impact (No Reset — `₿0.125` Settled Preserved):**
   - Switch to **3. Loan Stress Preview**. Step through Day 5 (`-30%` BTC drop → Standard `70% Margin Call` vs Volatility-Proof `Active`), Day 6 (`$10,000` repayment cures Standard), and Day 25 / Day 25+1m (`10-day` missed-payment grace boundary).
   - Enter `2700` in the live USD payment input and click **Preview Quote**.
   - Open a second browser tab (`http://127.0.0.1:4197/?tab=loans`), click **$82k** BTC spot, return to Tab 1, and click **Reserve BTC Hold** → show the stale `$90k` quote rejected (`409`) with zero ledger mutation.
   - Click **Refresh Quote** → **Reserve BTC Hold** (`₿0.03292683` held) → click **View Hold Impact on Screen 1**. Show **Screen 1** immediately displaying `Active Loan Hold: ₿0.03292683`, `Available Settled: ₿0.09207317`, `Sweepable / Queued Hold: ₿0.06707317` (down from `₿0.10000000`), and `HELD_BY_LOAN_RESERVATION`.
   - Return to Screen 3, click **Complete Payment (Idempotent)**, then click **Replay Complete Payment (Idempotent Check)** and open **Ledger Balanced ✓** in the header to show per-asset balanced postings across `BTC`, `USD`, and `PHP`.

### Optional Separate Take — 5-Day New-Address Unlock

To record the 5-day security delay expiring without affecting Screen 2's timestamp progression:

1. Click **Reset Demo** on **Screen 1 (Auto-Withdrawal Preview)**.
2. Click **Add Address (5-Day Delay)** → show `New Cold Wallet #3` marked `Locked (120h left)`.
3. Click **Fast-Forward Clock +5 Days** (or `+5d` in the simulation clock strip) → show `New Cold Wallet #3` immediately unlock to `Eligible`.

---

## Captured Local Screenshots

- `docs/screenshots/1-autowithdrawal-worker-race.png` — Screen 1 after two-OS-process settlement race
- `docs/screenshots/2-autowithdrawal-paused-pinned.png` — Screen 1 paused sweep with pinned original destination
- `docs/screenshots/3-send-globally-late-confirm.png` — Screen 2 late `PAYOUT_CONFIRMED` with HMAC/duplicate/stale webhook audit trail
- `docs/screenshots/4-send-globally-refund-verified.png` — Screen 2 verified refund after authoritative non-delivery & funded recoverable balance
- `docs/screenshots/5-loan-stress-replay-and-hold.png` — Screen 3 Day 5 divergence replay + reserved live BTC payment hold
- `docs/screenshots/6-autowithdraw-with-loan-hold.png` — Screen 1 immediately reflecting Screen 3's active loan payment hold
- `docs/screenshots/7-mobile-390px-autowithdrawal.png` — 390px mobile responsive layout verification
