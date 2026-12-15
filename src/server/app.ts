import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { WorkerRaceOutcome } from '../shared/types.js';
import {
  DEFAULT_PARTNER_WEBHOOK_SECRET,
  DomainError,
  signPartnerWebhookPayload,
  StrikeWorkbenchStore,
} from './db.js';
import type { PartnerPayoutState } from './partnerSimulator.js';

const execFileAsync = promisify(execFile);

function getProjectRoot(): string {
  const thisFile = fileURLToPath(import.meta.url);
  const rootA = path.resolve(path.dirname(thisFile), '../..');
  const rootB = path.resolve(path.dirname(thisFile), '../../..');
  return fs.existsSync(path.join(rootA, 'package.json')) ? rootA : rootB;
}

export function createApp(
  store: StrikeWorkbenchStore,
  opts?: {
    partnerBaseUrl?: string;
    webhookSecret?: string;
    onResetPartner?: () => void;
  }
): express.Express {
  const app = express();
  const webhookSecret = opts?.webhookSecret ?? DEFAULT_PARTNER_WEBHOOK_SECRET;
  const getPartnerUrl = () => opts?.partnerBaseUrl ?? store.partnerBaseUrl;

  // Raw body capture specifically for HMAC-SHA256 webhook verification
  app.post(
    '/api/webhooks/partner',
    express.text({ type: '*/*', limit: '1mb' }),
    (req, res, next) => {
      try {
        const rawBody = typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {});
        const sig = req.header('X-Partner-Signature');
        const result = store.processPartnerWebhook(rawBody, sig, webhookSecret);
        res.json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  app.use(express.json({ limit: '2mb' }));

  app.get('/healthz', (_req, res) => {
    res.json({
      ok: true,
      mode: 'independent-local-prototype',
      dbPath: store.dbPath,
      partnerBaseUrl: getPartnerUrl(),
    });
  });

  app.get('/api/snapshot', (_req, res) => {
    res.json(store.getSnapshot());
  });

  app.post('/api/reset', async (_req, res, next) => {
    try {
      const snapshot = store.resetDemo();
      if (opts?.onResetPartner) {
        opts.onResetPartner();
      } else {
        await fetch(`${getPartnerUrl()}/partner/v1/reset`, { method: 'POST' }).catch(() => {});
      }
      res.json(snapshot);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/clock/advance', (req, res, next) => {
    try {
      const minutes = Number(req.body?.minutes ?? 0);
      const snapshot = store.advanceClock(minutes);
      res.json(snapshot);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/market/btc-price', (req, res, next) => {
    try {
      const btcUsdCents = Number(req.body?.btcUsdCents);
      const snapshot = store.setBtcSpotPrice(btcUsdCents);
      res.json(snapshot);
    } catch (err) {
      next(err);
    }
  });

  // --- SCREEN 1: AUTO-WITHDRAWAL PREVIEW ---

  /**
   * Settles the pending deposit (dep_btc_01) and launches TWO concurrent independent
   * worker processes (each opening its own SQLite WAL connection) against the same
   * settlement event to prove exactly one queued withdrawal and one hold are created.
   */
  app.post('/api/autowithdraw/settle-and-race', async (req, res, next) => {
    try {
      const depositId = String(req.body?.depositId ?? 'dep_btc_01');
      store.settlePendingDeposit(depositId);

      const projectRoot = getProjectRoot();
      const builtWorker = path.join(projectRoot, 'dist', 'server', 'server', 'workerCli.js');
      const useBuilt = fs.existsSync(builtWorker);
      const cmd = useBuilt ? process.execPath : path.join(projectRoot, 'node_modules', '.bin', 'tsx');
      const baseArgs = useBuilt
        ? [builtWorker]
        : [path.join(projectRoot, 'src', 'server', 'workerCli.ts')];

      const runWorker = async (workerId: string) => {
        const { stdout } = await execFileAsync(
          cmd,
          [...baseArgs, depositId, workerId],
          {
            cwd: projectRoot,
            env: {
              ...process.env,
              STRIKE_WORKBENCH_DB: store.dbPath,
            },
            timeout: 15_000,
          }
        );
        return JSON.parse(stdout.trim()) as WorkerRaceOutcome['workers'][number];
      };

      // True OS-process concurrency race!
      const [w1, w2] = await Promise.all([runWorker('worker-alpha'), runWorker('worker-beta')]);

      const workers = [w1, w2];
      const raceOutcome: WorkerRaceOutcome = {
        executedAtIso: store.getSimulationState().clockIso,
        settlementEventId: depositId,
        workers,
        totalQueuedCreated: workers.filter((w) => w.outcome === 'CREATED_RESERVATION').length,
        finalAvailableSettledSats: store.getAccountBalance('member:btc:settled', 'BTC'),
      };
      store.recordWorkerRaceOutcome(raceOutcome);

      res.json({ raceOutcome, snapshot: store.getSnapshot() });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/autowithdraw/destinations', (req, res, next) => {
    try {
      const label = String(req.body?.label ?? '');
      const address = String(req.body?.address ?? '');
      const result = store.addDestination(label, address);
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  app.patch('/api/autowithdraw/rule', (req, res, next) => {
    try {
      const patch = req.body ?? {};
      const snapshot = store.updateAutoWithdrawalRule({
        thresholdSats:
          typeof patch.thresholdSats === 'number' ? patch.thresholdSats : undefined,
        keepAmountSats:
          typeof patch.keepAmountSats === 'number' ? patch.keepAmountSats : undefined,
        defaultDestinationId:
          typeof patch.defaultDestinationId === 'string'
            ? patch.defaultDestinationId
            : undefined,
      });
      res.json({ snapshot });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/autowithdraw/withdrawals/:id/broadcast', (req, res, next) => {
    try {
      const idempotencyKey = String(
        req.body?.idempotencyKey ?? `broadcast:${req.params.id}`
      );
      const confirmPinnedDestination = Boolean(req.body?.confirmPinnedDestination);
      const result = store.broadcastAutoWithdrawal(req.params.id, {
        idempotencyKey,
        confirmPinnedDestination,
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/autowithdraw/withdrawals/:id/cancel', (req, res, next) => {
    try {
      const idempotencyKey = String(req.body?.idempotencyKey ?? `cancel:${req.params.id}`);
      const result = store.cancelAutoWithdrawal(req.params.id, idempotencyKey);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // --- SCREEN 2: SEND GLOBALLY TRANSFER RECOVERY ---

  /**
   * Reconciles a transfer directly against the separate local partner status endpoint
   * (GET http://127.0.0.1:<partnerPort>/partner/v1/payouts/:partnerRef).
   */
  app.post('/api/send-globally/:id/reconcile', async (req, res, next) => {
    try {
      const tx = store
        .getSendGloballyState()
        .transfers.find((t) => t.id === req.params.id);
      if (!tx) {
        throw new DomainError(404, 'TRANSFER_NOT_FOUND', `Transfer ${req.params.id} not found.`);
      }

      const resp = await fetch(`${getPartnerUrl()}/partner/v1/payouts/${encodeURIComponent(tx.partnerRef)}`);
      if (!resp.ok) {
        throw new DomainError(
          502,
          'PARTNER_STATUS_UNREACHABLE',
          `Local partner status endpoint returned HTTP ${resp.status}.`
        );
      }
      const partnerState = (await resp.json()) as PartnerPayoutState;

      let reconciledDisposition = tx.terminalOutcome !== 'NONE' ? 'IGNORED_TERMINAL_STATE_IMMUTABLE'
        : tx.status === 'FAILED_REFUND_ELIGIBLE' ? 'APPLIED_FAILED_REFUND_ELIGIBLE'
        : tx.status === 'PAYOUT_CONFLICT_REVIEW' ? 'PAYOUT_CONFLICT_REVIEW'
        : 'PARTNER_STILL_SILENT_OUTCOME_UNKNOWN';
      if (partnerState.status === 'CONFIRMED_PAYOUT' && tx.terminalOutcome === 'NONE') {
        const payload = JSON.stringify({
          partnerEventId:
            partnerState.confirmedEventId ?? `reconcile_confirm_${tx.partnerRef}`,
          partnerRef: tx.partnerRef,
          eventType: 'PAYOUT_CONFIRMED',
          note: 'Reconciled via local partner GET status endpoint',
        });
        const sig = signPartnerWebhookPayload(payload, webhookSecret);
        const applied = store.processPartnerWebhook(payload, sig, webhookSecret);
        reconciledDisposition = applied.disposition;
      } else if (
        partnerState.status === 'FAILED_NON_DELIVERY' &&
        tx.status !== 'FAILED_REFUND_ELIGIBLE' &&
        tx.terminalOutcome === 'NONE'
      ) {
        const payload = JSON.stringify({
          partnerEventId: partnerState.lastEventId ?? `reconcile_fail_${tx.partnerRef}`,
          partnerRef: tx.partnerRef,
          eventType: 'PAYOUT_FAILED_NON_DELIVERY',
          nonDeliveryConfirmed: partnerState.nonDeliveryConfirmed,
          recoverableFunded: partnerState.recoverableFunded,
          note: 'Reconciled non-delivery via local partner GET status endpoint',
        });
        const sig = signPartnerWebhookPayload(payload, webhookSecret);
        const applied = store.processPartnerWebhook(payload, sig, webhookSecret);
        reconciledDisposition = applied.disposition;
      }

      res.json({
        partnerState,
        reconciledDisposition,
        snapshot: store.getSnapshot(),
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/send-globally/:id/duplicate-payout', (req, _res, next) => {
    try {
      store.attemptDuplicatePayout(req.params.id);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/send-globally/:id/refund', (req, res, next) => {
    try {
      const idempotencyKey = String(
        req.body?.idempotencyKey ?? `refund:${req.params.id}`
      );
      const expectedStatus =
        typeof req.body?.expectedStatus === 'string' ? req.body.expectedStatus : undefined;
      const result = store.issueSendGloballyRefund(req.params.id, {
        idempotencyKey,
        expectedStatus,
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // Trigger helper calling the separate local partner simulator HTTP server over loopback
  app.post('/api/send-globally/:id/partner-sim/:action', async (req, res, next) => {
    try {
      const tx = store
        .getSendGloballyState()
        .transfers.find((t) => t.id === req.params.id);
      if (!tx) {
        throw new DomainError(404, 'TRANSFER_NOT_FOUND', `Transfer ${req.params.id} not found.`);
      }
      const action = req.params.action;
      const allowed = new Map<string, { path: string; body: Record<string, unknown> }>([
        ['late-confirm', { path: 'emit-confirmed', body: { replayDuplicate: false } }],
        ['duplicate-confirm', { path: 'emit-confirmed', body: { replayDuplicate: true } }],
        ['stale-pending', { path: 'emit-stale-pending', body: {} }],
        ['invalid-signature', { path: 'emit-invalid-signature', body: {} }],
        ['failed-non-delivery', { path: 'emit-failed-non-delivery', body: {} }],
      ]);
      const spec = allowed.get(action);
      if (!spec) {
        throw new DomainError(400, 'INVALID_PARTNER_ACTION', `Unsupported partner action: ${action}`);
      }

      const partnerResp = await fetch(
        `${getPartnerUrl()}/partner/v1/payouts/${encodeURIComponent(tx.partnerRef)}/${spec.path}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(spec.body),
        }
      );
      const partnerResult = await partnerResp.json();
      res.json({
        partnerResult,
        snapshot: store.getSnapshot(),
      });
    } catch (err) {
      next(err);
    }
  });

  // --- SCREEN 3: EXECUTABLE LOAN PAYMENT QUOTE & HOLD ---

  app.post('/api/loans/quotes', (req, res, next) => {
    try {
      const usdAmountCents =
        typeof req.body?.usdAmountCents === 'number' ? req.body.usdAmountCents : 180_000;
      const purpose =
        typeof req.body?.purpose === 'string'
          ? req.body.purpose
          : 'Simulated BTC-funded monthly payment / margin-call cure';
      const result = store.createLoanPaymentQuote({ usdAmountCents, purpose });
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/loans/quotes/:id/reserve', (req, res, next) => {
    try {
      const quoteHash = String(req.body?.quoteHash ?? '');
      const idempotencyKey = String(
        req.body?.idempotencyKey ?? `reserve:${req.params.id}:${quoteHash}`
      );
      const result = store.reserveLoanPaymentQuote(req.params.id, {
        quoteHash,
        idempotencyKey,
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/loans/quotes/:id/complete', (req, res, next) => {
    try {
      const idempotencyKey = String(
        req.body?.idempotencyKey ?? `complete:${req.params.id}`
      );
      const result = store.completeLoanPaymentQuote(req.params.id, idempotencyKey);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/loans/quotes/:id/release', (req, res, next) => {
    try {
      const reason = req.body?.reason === 'EXPIRED' ? 'EXPIRED' : 'CANCELED';
      const idempotencyKey = String(
        req.body?.idempotencyKey ?? `release:${req.params.id}:${reason}`
      );
      const result = store.releaseLoanPaymentHold(req.params.id, {
        idempotencyKey,
        reason,
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // Serve built React production client
  const clientDist = path.join(getProjectRoot(), 'dist', 'client');
  if (fs.existsSync(clientDist)) {
    app.use(express.static(clientDist));
    app.get('/{*splat}', (_req, res) => {
      res.sendFile(path.join(clientDist, 'index.html'));
    });
  }

  // Error handler
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof DomainError) {
      res.status(err.statusCode).json({
        error: err.code,
        message: err.message,
        details: err.details,
      });
      return;
    }
    const message = err instanceof Error ? err.message : 'Unexpected server error';
    res.status(500).json({
      error: 'INTERNAL_ERROR',
      message,
    });
  });

  return app;
}
