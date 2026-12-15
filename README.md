# Strike Workbench

An independent, local prototype for three Bitcoin account workflows. The React client and the Node.js API share one synthetic account. The SQLite ledger records BTC in satoshis, USD in cents and PHP in centavos. Every journal balances separately for each asset.

The app uses fictional people, addresses, prices and payment events. No funds move, and no real wallets, banks, exchanges or Lightning nodes are connected. This project is unaffiliated with Strike.

## Run locally

Use Node.js 22.15 or later and npm.

```sh
npm ci
npm run build
npm start
```

Open [the workbench](http://127.0.0.1:4197/). The payout simulator runs separately on loopback port 4198. To isolate a run, set `STRIKE_WORKBENCH_DB` to a new SQLite file before starting the server. **Reset demo** replaces the local simulation data for all three views.

## Workflows

### [Send Globally](http://127.0.0.1:4197/?tab=sendglobally)

Follow a $500 transfer to the Philippines at a simulated rate of ₱58 per dollar. Sender debit, Lightning settlement, partner acceptance and recipient payout are separate events. Advancing the simulation clock past the estimate changes the customer status. Operations can check the partner, test duplicate requests or simulate a late confirmation.

A second transfer illustrates a refund. Non-delivery and a funded return must both be confirmed. Repeated failure notices with different event IDs cannot fund the same refund twice. Conflicting payout information before refund freezes the transfer for review. This prototype does not adjudicate disputed outcomes. The local simulator and API use a fresh signing key each time the server starts.

### [Auto-withdrawals](http://127.0.0.1:4197/?tab=autowithdraw)

The example starts with 0.085 BTC settled and 0.04 BTC pending. A 0.1 BTC threshold and 0.025 BTC retained balance leave 0.1 BTC eligible after settlement. Two worker processes race on the same deposit using separate SQLite connections. Only one can reserve the funds.

The simulation allows cancellation before 12 hours and automatically records a broadcast at 24 hours when the simulation clock advances. A changed destination pauses the reservation for manual review. This additional safety rule allows cancellation while paused. New test addresses have a five-day wait. Both preloaded destinations are manual wallets.

### [Loan stress preview](http://127.0.0.1:4197/?tab=loans)

**Equal loans** compares two $80,000 loans, each backed by 2 BTC. Drag the price slider to compare the contracts. The chart shows LTV before any modeled collateral sale. The results show the remaining balances. Rule checks use integer comparisons before rounding for display.

**Event replay** starts the standard and volatility-proof loans at 50% and 40% LTV respectively. It includes a price shock, repayment, missed interest and a ten-day grace period. These are illustrative scenarios with fixed inputs, not quotes or a complete lending model.

**Pay with bitcoin** operates on a separate simulated $18,000 loan. Its payment rate is independent of the chart. A five-minute quote binds the payment to the price and available balance. A reserved payment immediately reduces the funds available for withdrawals.

## Verification

```sh
npm run typecheck
npm run build
npm test
npm run test:e2e
```

Browser tests use loopback ports 4297 and 4298 and temporary databases. Playwright uses `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`, installed macOS Chrome, or Chromium installed via `npx playwright install chromium`. Captures go to `test-results/screenshots`.

## Product references

[Send Globally](https://strike.me/int/en/support/can-i-send-money-globally/) · [Automatic withdrawals](https://strike.me/support/how-do-i-withdraw-bitcoin) · [Loan thresholds](https://strike.me/support/how-do-margin-calls-and-liquidations-happen) · [Volatility-proof loans](https://strike.me/updates/volatility-proof-loans/)
