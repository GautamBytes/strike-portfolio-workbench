export type AssetCode = 'BTC' | 'USD' | 'PHP';

export interface SimulationState {
  clockIso: string;
  btcUsdCents: number; // e.g. 9000000 = $90,000.00
  usdPhpRateBps: number; // e.g. 5800 = 58.00 PHP per 1 USD (2 decimal places)
  memberName: string;
  memberHandle: string;
}

// --- Double-Entry Ledger ---

export interface LedgerPosting {
  id: number;
  journalId: string;
  accountId: string;
  asset: AssetCode;
  direction: 'DEBIT' | 'CREDIT';
  amountMinor: number; // integer sats (BTC), cents (USD), centavos (PHP)
}

export interface LedgerJournalEntry {
  id: string;
  createdAtIso: string;
  category: string;
  memo: string;
  referenceId: string | null;
  postings: LedgerPosting[];
}

export interface AssetBalanceProof {
  asset: AssetCode;
  totalDebits: number;
  totalCredits: number;
  balanced: boolean;
}

export interface AccountBalances {
  btcPendingSats: number;
  btcAvailableSettledSats: number;
  btcAutoWithdrawHoldSats: number;
  btcLoanPaymentHoldSats: number;
  btcSettledTotalSats: number;
  btcDisplayedTotalSats: number;
  usdAvailableCents: number;
  usdSendGloballyHoldCents: number;
  usdRecoverableCents: number;
  phpPartnerEscrowCentavos: number;
  phpRecipientConfirmedCentavos: number;
}

export interface LedgerSnapshot {
  balances: AccountBalances;
  assetProofs: AssetBalanceProof[];
  allPostingsBalanced: boolean;
  recentJournals: LedgerJournalEntry[];
}

// --- Screen 1: Auto-Withdrawal Preview ---

export interface WithdrawalDestination {
  id: string;
  label: string;
  address: string;
  addedAtIso: string;
  eligibleAtIso: string;
  isEligibleNow: boolean;
  remainingDelayHours: number;
  isDefault: boolean;
}

export interface AutoWithdrawalRule {
  ruleVersion: number;
  enabled: boolean;
  thresholdSats: number;
  keepAmountSats: number;
  defaultDestinationId: string;
  updatedAtIso: string;
}

export interface PendingDepositRecord {
  id: string;
  amountSats: number;
  status: 'PENDING' | 'SETTLED';
  confirmations: number;
  requiredConfirmations: number;
  createdAtIso: string;
  settledAtIso: string | null;
}

export type AutoWithdrawalStatus =
  | 'QUEUED'
  | 'PAUSED_DESTINATION_CHANGED'
  | 'BROADCAST_SIMULATED'
  | 'CANCELED';

export interface AutoWithdrawalRecord {
  id: string;
  settlementEventId: string;
  ruleVersionSnapshot: number;
  amountSats: number;
  destinationIdSnapshot: string;
  destinationAddressSnapshot: string;
  destinationLabelSnapshot: string;
  status: AutoWithdrawalStatus;
  pauseReason: string | null;
  holdReleased: boolean;
  createdAtIso: string;
  updatedAtIso: string;
  broadcastTxId: string | null;
  triggeredByWorker: string;
  cancelUntilIso: string;
  broadcastByIso: string;
}

export interface WorkerRaceOutcome {
  executedAtIso: string;
  settlementEventId: string;
  workers: Array<{
    workerId: string;
    outcome: 'CREATED_RESERVATION' | 'IDEMPOTENT_REPLAY' | 'SKIPPED_BELOW_THRESHOLD' | 'ERROR';
    withdrawalId: string | null;
    amountSats: number;
    detail: string;
  }>;
  totalQueuedCreated: number;
  finalAvailableSettledSats: number;
}

export interface AutoWithdrawalPreview {
  rule: AutoWithdrawalRule;
  destinations: WithdrawalDestination[];
  deposits: PendingDepositRecord[];
  withdrawals: AutoWithdrawalRecord[];
  displayedTotalSats: number;
  pendingSats: number;
  settledTotalSats: number;
  availableSettledSats: number;
  keepAmountSats: number;
  activeAutoWithdrawHoldSats: number;
  activeLoanHoldSats: number;
  eligibleForThresholdSats: number;
  sweepableNowSats: number;
  stateCode:
    | 'WAITING_FOR_SETTLEMENT'
    | 'WAITING_BELOW_THRESHOLD'
    | 'WAITING_DESTINATION_DELAY'
    | 'ELIGIBLE'
    | 'QUEUED_READY'
    | 'PAUSED_DESTINATION_REVIEW'
    | 'HELD_BY_LOAN_RESERVATION';
  headline: string;
  explanation: string;
  lastWorkerRace: WorkerRaceOutcome | null;
}

// --- Screen 2: Send Globally Transfer Recovery (USD -> PHP) ---

export type SendGloballyStatus =
  | 'LIGHTNING_SETTLED_DISPATCHED'
  | 'AWAITING_PAYOUT_CONFIRMATION'
  | 'ESCALATED_PARTNER_SILENT'
  | 'CONFIRMED_PAYOUT'
  | 'PAYOUT_CONFLICT_REVIEW'
  | 'FAILED_REFUND_ELIGIBLE'
  | 'REFUNDED';

export interface PartnerEventLog {
  id: string;
  transferId: string;
  partnerEventId: string;
  eventType: string;
  signatureValid: boolean;
  accepted: boolean;
  disposition: string;
  receivedAtIso: string;
  payloadSummary: string;
}

export interface SendGloballyTransfer {
  id: string;
  supportRef: string;
  partnerRef: string;
  corridor: 'USD_PHP';
  recipientName: string;
  recipientBank: string;
  senderDebitUsdCents: number;
  lightningSats: number;
  lightningPreimage: string;
  payoutPhpCentavos: number;
  createdAtIso: string;
  deliveryEstimateIso: string;
  escalationThresholdIso: string;
  lastVerifiedAtIso: string;
  stageSenderDebit: 'DEBITED' | 'REFUNDED';
  stageLightning: 'SETTLED';
  stagePartnerDispatch: 'ACCEPTED' | 'CANCELLED_NON_DELIVERY';
  stageRecipientPayout: 'PENDING' | 'AWAITING_CONFIRMATION' | 'ESCALATED' | 'CONFIRMED' | 'NON_DELIVERY_CONFIRMED';
  status: SendGloballyStatus;
  effectiveStatus: SendGloballyStatus;
  partnerOutcomeKnown: boolean;
  nonDeliveryConfirmed: boolean;
  recoverableFundedUsdCents: number;
  refundEligible: boolean;
  terminalOutcome: 'NONE' | 'CONFIRMED_PAYOUT' | 'REFUNDED';
  stateHistory: Array<{
    timestampIso: string;
    fromStatus: string;
    toStatus: string;
    actor: string;
    note: string;
  }>;
  partnerEvents: PartnerEventLog[];
}

export interface SendGloballyState {
  transfers: SendGloballyTransfer[];
  partnerBaseUrl: string;
}

// --- Screen 3: Loan Stress Preview & Executable BTC Payment ---

export type LoanProductType = 'STANDARD' | 'VOLATILITY_PROOF';

export interface LoanPolicyRules {
  productType: LoanProductType;
  label: string;
  maxInitialLtvBps: number; // 5000 = 50.00%, 4000 = 40.00%
  warningLtvBps: number | null; // 6500 for Standard, null for VP
  marginCallLtvBps: number | null; // 7000 for Standard, null for VP
  marginCallCureTargetLtvBps: number | null; // 6500 for Standard
  marginCallCureHours: number | null; // 72 for Standard
  liquidationLtvBps: number | null; // 8500 for Standard, null for VP
  missedPaymentGraceDays: number; // 10 days
}

export interface LoanTimelineEventInput {
  id: string;
  day: number;
  timestampIso: string;
  type:
    | 'ORIGINATION'
    | 'PRICE_CHANGE'
    | 'PARTIAL_REPAYMENT'
    | 'MISSED_PAYMENT'
    | 'TIME_ELAPSED';
  label: string;
  btcUsdCents: number;
  repaymentUsdCents?: number;
  paymentDueUsdCents?: number;
}

export type LoanScenarioStatus =
  | 'ACTIVE'
  | 'WARNING_65'
  | 'MARGIN_CALL_70'
  | 'PAYMENT_OVERDUE_GRACE'
  | 'PARTIAL_LIQUIDATION_LTV_85'
  | 'PARTIAL_LIQUIDATION_MARGIN_EXPIRED'
  | 'PARTIAL_LIQUIDATION_PAYMENT_DEFAULT';

export interface LoanStepOutcome {
  productType: LoanProductType;
  status: LoanScenarioStatus;
  collateralSats: number;
  collateralUsdCents: number;
  principalUsdCents: number;
  overduePaymentUsdCents: number;
  ltvBps: number;
  marginCallDeadlineIso: string | null;
  graceDeadlineIso: string | null;
  liquidatedSatsThisStep: number;
  ruleApplied: string;
  explanation: string;
}

export interface LoanTimelineStep {
  event: LoanTimelineEventInput;
  standard: LoanStepOutcome;
  volatilityProof: LoanStepOutcome;
}

export interface LoanStressReplay {
  policies: {
    standard: LoanPolicyRules;
    volatilityProof: LoanPolicyRules;
  };
  steps: LoanTimelineStep[];
}

export type LoanPaymentQuoteStatus =
  | 'PREVIEW'
  | 'RESERVED'
  | 'COMPLETED'
  | 'CANCELED'
  | 'EXPIRED';

export interface LoanPaymentQuote {
  id: string;
  purpose: string;
  usdAmountCents: number;
  btcSpotCentsSnapshot: number;
  requiredSats: number;
  availableSatsSnapshot: number;
  quoteHash: string;
  status: LoanPaymentQuoteStatus;
  createdAtIso: string;
  expiresAtIso: string;
  isExpiredNow: boolean;
  isStaleNow: boolean;
  staleReason: string | null;
  reservedAtIso: string | null;
  completedAtIso: string | null;
  releasedAtIso: string | null;
  idempotencyKey: string;
}

export interface LoanWorkbenchState {
  replay: LoanStressReplay;
  activeQuote: LoanPaymentQuote | null;
  quoteHistory: LoanPaymentQuote[];
  memberLiveLoanPrincipalUsdCents: number;
  memberLiveLoanPaidUsdCents: number;
}

export interface WorkbenchSnapshot {
  simulation: SimulationState;
  ledger: LedgerSnapshot;
  autoWithdrawal: AutoWithdrawalPreview;
  sendGlobally: SendGloballyState;
  loans: LoanWorkbenchState;
  auditEvents: Array<{
    id: string;
    timestampIso: string;
    area: string;
    action: string;
    outcome: 'OK' | 'BLOCKED' | 'REPLAY' | 'CONFLICT';
    detail: string;
  }>;
}
