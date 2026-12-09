import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import {
  DEFAULT_PARTNER_WEBHOOK_SECRET,
  signPartnerWebhookPayload,
} from './db.js';

export interface PartnerPayoutState {
  partnerRef: string;
  supportRef: string;
  status: 'ACCEPTED_SILENT' | 'CONFIRMED_PAYOUT' | 'FAILED_NON_DELIVERY';
  nonDeliveryConfirmed: boolean;
  recoverableFunded: boolean;
  lastEventId: string | null;
  confirmedEventId: string | null;
  note: string;
}

function buildInitialPartnerStates(): Map<string, PartnerPayoutState> {
  return new Map([
    [
      'PH-PAY-9012',
      {
        partnerRef: 'PH-PAY-9012',
        supportRef: 'SG-2026-88412',
        status: 'ACCEPTED_SILENT',
        nonDeliveryConfirmed: false,
        recoverableFunded: false,
        lastEventId: null,
        confirmedEventId: null,
        note: 'Partner accepted payout request and went silent past delivery estimate.',
      },
    ],
    [
      'PH-PAY-9019',
      {
        partnerRef: 'PH-PAY-9019',
        supportRef: 'SG-2026-88499',
        status: 'ACCEPTED_SILENT',
        nonDeliveryConfirmed: false,
        recoverableFunded: false,
        lastEventId: null,
        confirmedEventId: null,
        note: 'Partner accepted payout request; awaiting BPI/GCash settlement outcome.',
      },
    ],
  ]);
}

export interface LocalPartnerSimulatorHandle {
  app: express.Express;
  server: http.Server;
  baseUrl: string;
  reset: () => void;
  close: () => Promise<void>;
}

/**
 * Separate local loopback payout-partner simulator with:
 * - Authoritative GET /partner/v1/payouts/:partnerRef status endpoint
 * - Outbound HMAC-SHA256 signed webhook delivery to the Strike workbench API
 * - Controlled failure modes (late confirmation, duplicate event, stale pending, invalid signature, confirmed non-delivery)
 */
export async function startLocalPartnerSimulator(opts: {
  port?: number;
  webhookTargetUrl: string;
  webhookSecret?: string;
}): Promise<LocalPartnerSimulatorHandle> {
  const secret = opts.webhookSecret ?? DEFAULT_PARTNER_WEBHOOK_SECRET;
  const app = express();
  app.use(express.json());

  let payouts = buildInitialPartnerStates();

  const reset = () => {
    payouts = buildInitialPartnerStates();
  };

  async function postSignedWebhook(
    payload: Record<string, unknown>,
    overrideBadSignature = false
  ): Promise<{ httpStatus: number; body: unknown; signature: string }> {
    const rawBody = JSON.stringify(payload);
    const validSig = signPartnerWebhookPayload(rawBody, secret);
    const sig = overrideBadSignature
      ? 'deadbeef'.repeat(8) // 64 hex chars, invalid HMAC
      : validSig;

    const resp = await fetch(opts.webhookTargetUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Partner-Signature': sig,
      },
      body: rawBody,
    });
    const body = await resp.json().catch(() => ({}));
    return { httpStatus: resp.status, body, signature: sig };
  }

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true, service: 'local-partner-simulator' });
  });

  app.post('/partner/v1/reset', (_req, res) => {
    reset();
    res.json({ ok: true });
  });

  app.get('/partner/v1/payouts/:partnerRef', (req, res) => {
    const state = payouts.get(req.params.partnerRef);
    if (!state) {
      res.status(404).json({ error: 'PARTNER_PAYOUT_NOT_FOUND' });
      return;
    }
    res.json(state);
  });

  // Emits a valid HMAC-SHA256 late PAYOUT_CONFIRMED webhook (or replays identical event ID when replay=true!)
  app.post('/partner/v1/payouts/:partnerRef/emit-confirmed', async (req, res) => {
    const state = payouts.get(req.params.partnerRef);
    if (!state) {
      res.status(404).json({ error: 'PARTNER_PAYOUT_NOT_FOUND' });
      return;
    }
    const replayDuplicate = Boolean(req.body?.replayDuplicate);
    const partnerEventId =
      typeof req.body?.partnerEventId === 'string' && req.body.partnerEventId
        ? req.body.partnerEventId
        : replayDuplicate && state.confirmedEventId
          ? state.confirmedEventId
          : state.confirmedEventId ?? `evt_ph_confirm_${state.partnerRef.toLowerCase()}_01`;

    state.status = 'CONFIRMED_PAYOUT';
    state.confirmedEventId = partnerEventId;
    state.lastEventId = partnerEventId;
    state.note = 'Recipient bank (BPI Manila) confirmed PHP credit.';

    const delivery = await postSignedWebhook({
      partnerEventId,
      partnerRef: state.partnerRef,
      eventType: 'PAYOUT_CONFIRMED',
      note: replayDuplicate
        ? 'Duplicate webhook delivery (identical event ID)'
        : 'Late partner payout confirmation after silent period',
    });

    res.json({ partnerState: state, partnerEventId, webhookDelivery: delivery });
  });

  // Emits a stale PAYOUT_PENDING webhook (e.g., out-of-order after CONFIRMED_PAYOUT)
  app.post('/partner/v1/payouts/:partnerRef/emit-stale-pending', async (req, res) => {
    const state = payouts.get(req.params.partnerRef);
    if (!state) {
      res.status(404).json({ error: 'PARTNER_PAYOUT_NOT_FOUND' });
      return;
    }
    const partnerEventId = `evt_ph_pending_stale_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
    const delivery = await postSignedWebhook({
      partnerEventId,
      partnerRef: state.partnerRef,
      eventType: 'PAYOUT_PENDING',
      note: 'Out-of-order delayed PENDING notification',
    });
    res.json({ partnerState: state, partnerEventId, webhookDelivery: delivery });
  });

  // Emits a webhook with an INVALID HMAC-SHA256 signature
  app.post('/partner/v1/payouts/:partnerRef/emit-invalid-signature', async (req, res) => {
    const state = payouts.get(req.params.partnerRef);
    if (!state) {
      res.status(404).json({ error: 'PARTNER_PAYOUT_NOT_FOUND' });
      return;
    }
    const partnerEventId = `evt_ph_forged_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
    const delivery = await postSignedWebhook(
      {
        partnerEventId,
        partnerRef: state.partnerRef,
        eventType: 'PAYOUT_CONFIRMED',
        note: 'Simulated forged/tampered signature attempt',
      },
      true
    );
    res.json({ partnerState: state, partnerEventId, webhookDelivery: delivery });
  });

  // Emits an authoritative PAYOUT_FAILED_NON_DELIVERY event with confirmed non-delivery + funded recoverable balance
  app.post('/partner/v1/payouts/:partnerRef/emit-failed-non-delivery', async (req, res) => {
    const state = payouts.get(req.params.partnerRef);
    if (!state) {
      res.status(404).json({ error: 'PARTNER_PAYOUT_NOT_FOUND' });
      return;
    }
    const partnerEventId =
      typeof req.body?.partnerEventId === 'string' && req.body.partnerEventId
        ? req.body.partnerEventId
        : `evt_ph_failed_${state.partnerRef.toLowerCase()}_01`;
    state.status = 'FAILED_NON_DELIVERY';
    state.nonDeliveryConfirmed = true;
    state.recoverableFunded = true;
    state.lastEventId = partnerEventId;
    state.note = 'Recipient account closed; non-delivery confirmed and recoverable USD balance funded.';

    const delivery = await postSignedWebhook({
      partnerEventId,
      partnerRef: state.partnerRef,
      eventType: 'PAYOUT_FAILED_NON_DELIVERY',
      nonDeliveryConfirmed: true,
      recoverableFunded: true,
      note: state.note,
    });
    res.json({ partnerState: state, partnerEventId, webhookDelivery: delivery });
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(opts.port ?? 0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : opts.port ?? 4198;
  const baseUrl = `http://127.0.0.1:${actualPort}`;

  return {
    app,
    server,
    baseUrl,
    reset,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
