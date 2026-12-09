import { StrikeWorkbenchStore } from './db.js';

const settlementEventId = process.argv[2] ?? 'dep_btc_01';
const workerId = process.argv[3] ?? `worker-${process.pid}`;

const store = new StrikeWorkbenchStore(process.env.STRIKE_WORKBENCH_DB);
try {
  const result = store.processSettlementForAutoWithdrawal(settlementEventId, workerId);
  console.log(JSON.stringify(result));
} finally {
  store.close();
}
