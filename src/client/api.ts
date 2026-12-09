import type {
  AutoWithdrawalRecord,
  LoanPaymentQuote,
  SendGloballyTransfer,
  WithdrawalDestination,
  WorkbenchSnapshot,
  WorkerRaceOutcome,
} from '../shared/types.js';

export class ApiError extends Error {
  status: number;
  code: string;
  details: Record<string, unknown> | null;

  constructor(
    status: number,
    code: string,
    message: string,
    details: Record<string, unknown> | null = null
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new ApiError(
      res.status,
      String(data.error ?? 'REQUEST_FAILED'),
      String(data.message ?? `HTTP ${res.status}`),
      (data.details as Record<string, unknown> | null) ?? null
    );
  }
  return data as T;
}

export const api = {
  getSnapshot(): Promise<WorkbenchSnapshot> {
    return requestJson<WorkbenchSnapshot>('/api/snapshot');
  },

  resetDemo(): Promise<WorkbenchSnapshot> {
    return requestJson<WorkbenchSnapshot>('/api/reset', { method: 'POST' });
  },

  advanceClock(minutes: number): Promise<WorkbenchSnapshot> {
    return requestJson<WorkbenchSnapshot>('/api/clock/advance', {
      method: 'POST',
      body: JSON.stringify({ minutes }),
    });
  },

  setBtcPrice(btcUsdCents: number): Promise<WorkbenchSnapshot> {
    return requestJson<WorkbenchSnapshot>('/api/market/btc-price', {
      method: 'POST',
      body: JSON.stringify({ btcUsdCents }),
    });
  },

  // Screen 1
  settleAndRace(depositId = 'dep_btc_01'): Promise<{
    raceOutcome: WorkerRaceOutcome;
    snapshot: WorkbenchSnapshot;
  }> {
    return requestJson('/api/autowithdraw/settle-and-race', {
      method: 'POST',
      body: JSON.stringify({ depositId }),
    });
  },

  addDestination(label: string, address: string): Promise<{
    destination: WithdrawalDestination;
    snapshot: WorkbenchSnapshot;
  }> {
    return requestJson('/api/autowithdraw/destinations', {
      method: 'POST',
      body: JSON.stringify({ label, address }),
    });
  },

  updateAutoWithdrawalRule(patch: {
    thresholdSats?: number;
    keepAmountSats?: number;
    defaultDestinationId?: string;
  }): Promise<{ snapshot: WorkbenchSnapshot }> {
    return requestJson('/api/autowithdraw/rule', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  },

  broadcastAutoWithdrawal(
    id: string,
    opts: { idempotencyKey: string; confirmPinnedDestination?: boolean }
  ): Promise<{
    withdrawal: AutoWithdrawalRecord;
    idempotentReplay: boolean;
    snapshot: WorkbenchSnapshot;
  }> {
    return requestJson(`/api/autowithdraw/withdrawals/${encodeURIComponent(id)}/broadcast`, {
      method: 'POST',
      body: JSON.stringify(opts),
    });
  },

  cancelAutoWithdrawal(
    id: string,
    idempotencyKey: string
  ): Promise<{
    withdrawal: AutoWithdrawalRecord;
    idempotentReplay: boolean;
    snapshot: WorkbenchSnapshot;
  }> {
    return requestJson(`/api/autowithdraw/withdrawals/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ idempotencyKey }),
    });
  },

  // Screen 2
  reconcileSendGlobally(id: string): Promise<{
    partnerState: Record<string, unknown>;
    reconciledDisposition: string;
    snapshot: WorkbenchSnapshot;
  }> {
    return requestJson(`/api/send-globally/${encodeURIComponent(id)}/reconcile`, {
      method: 'POST',
    });
  },

  attemptDuplicatePayout(id: string): Promise<never> {
    return requestJson(`/api/send-globally/${encodeURIComponent(id)}/duplicate-payout`, {
      method: 'POST',
    });
  },

  refundSendGlobally(
    id: string,
    opts: { idempotencyKey: string; expectedStatus?: string }
  ): Promise<{
    transfer: SendGloballyTransfer;
    idempotentReplay: boolean;
    snapshot: WorkbenchSnapshot;
  }> {
    return requestJson(`/api/send-globally/${encodeURIComponent(id)}/refund`, {
      method: 'POST',
      body: JSON.stringify(opts),
    });
  },

  triggerPartnerSim(
    transferId: string,
    action:
      | 'late-confirm'
      | 'duplicate-confirm'
      | 'stale-pending'
      | 'invalid-signature'
      | 'failed-non-delivery'
  ): Promise<{
    partnerResult: Record<string, unknown>;
    snapshot: WorkbenchSnapshot;
  }> {
    return requestJson(
      `/api/send-globally/${encodeURIComponent(transferId)}/partner-sim/${encodeURIComponent(action)}`,
      { method: 'POST' }
    );
  },

  // Screen 3
  createLoanQuote(usdAmountCents = 180_000, purpose?: string): Promise<{
    quote: LoanPaymentQuote;
    snapshot: WorkbenchSnapshot;
  }> {
    return requestJson('/api/loans/quotes', {
      method: 'POST',
      body: JSON.stringify({ usdAmountCents, purpose }),
    });
  },

  reserveLoanQuote(
    id: string,
    opts: { quoteHash: string; idempotencyKey: string }
  ): Promise<{
    quote: LoanPaymentQuote;
    idempotentReplay: boolean;
    snapshot: WorkbenchSnapshot;
  }> {
    return requestJson(`/api/loans/quotes/${encodeURIComponent(id)}/reserve`, {
      method: 'POST',
      body: JSON.stringify(opts),
    });
  },

  completeLoanQuote(
    id: string,
    idempotencyKey: string
  ): Promise<{
    quote: LoanPaymentQuote;
    idempotentReplay: boolean;
    snapshot: WorkbenchSnapshot;
  }> {
    return requestJson(`/api/loans/quotes/${encodeURIComponent(id)}/complete`, {
      method: 'POST',
      body: JSON.stringify({ idempotencyKey }),
    });
  },

  releaseLoanQuote(
    id: string,
    opts: { idempotencyKey: string; reason: 'CANCELED' | 'EXPIRED' }
  ): Promise<{
    quote: LoanPaymentQuote;
    idempotentReplay: boolean;
    snapshot: WorkbenchSnapshot;
  }> {
    return requestJson(`/api/loans/quotes/${encodeURIComponent(id)}/release`, {
      method: 'POST',
      body: JSON.stringify(opts),
    });
  },
};
