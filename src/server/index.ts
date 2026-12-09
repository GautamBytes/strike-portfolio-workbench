import http from 'node:http';
import { createApp } from './app.js';
import { StrikeWorkbenchStore } from './db.js';
import { startLocalPartnerSimulator } from './partnerSimulator.js';

const HOST = '127.0.0.1';
const PORT = Number.parseInt(process.env.PORT ?? '4197', 10);
const PARTNER_PORT = Number.parseInt(process.env.PARTNER_PORT ?? '4198', 10);

async function main(): Promise<void> {
  const partner = await startLocalPartnerSimulator({
    port: PARTNER_PORT,
    webhookTargetUrl: `http://${HOST}:${PORT}/api/webhooks/partner`,
  });

  const store = new StrikeWorkbenchStore(process.env.STRIKE_WORKBENCH_DB, partner.baseUrl);
  const app = createApp(store, {
    partnerBaseUrl: partner.baseUrl,
    onResetPartner: () => partner.reset(),
  });

  const server = http.createServer(app);
  server.listen(PORT, HOST, () => {
    console.log(`Strike Portfolio Workbench (Independent prototype · simulated funds) listening on http://${HOST}:${PORT}`);
    console.log(`Local Partner Simulator listening on ${partner.baseUrl}`);
    console.log(`SQLite WAL DB: ${store.dbPath}`);
  });

  const shutdown = async () => {
    server.close();
    await partner.close();
    store.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}

main().catch((err) => {
  console.error('Failed to start Strike Portfolio Workbench:', err);
  process.exit(1);
});
