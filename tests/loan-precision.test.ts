import { describe, expect, it } from 'vitest';
import { DEFAULT_LOAN_TIMELINE_EVENTS, simulateLoanStressReplay } from '../src/server/loanEngine.js';

const [origination, shock] = DEFAULT_LOAN_TIMELINE_EVENTS;

function compare(priceCents: number, standardPrincipalUsdCents = 10_000_000) {
  return simulateLoanStressReplay(
    [origination, { ...shock, btcUsdCents: priceCents }],
    { standardPrincipalUsdCents }
  ).steps[1];
}

describe('Loan rules before display rounding', () => {
  it.each([
    [7_692_308, 'ACTIVE'],
    [7_143_000, 'WARNING_65'],
    [5_882_400, 'MARGIN_CALL_70'],
  ] as const)('does not trigger the next threshold early at %i cents', (price, status) => {
    const { standard } = compare(price);
    expect(standard.status).toBe(status);
    expect(standard.liquidatedSatsThisStep).toBe(0);
  });

  it.each([
    [6_500_000, 'WARNING_65'],
    [7_000_000, 'MARGIN_CALL_70'],
    [8_500_000, 'PARTIAL_LIQUIDATION_LTV_85'],
  ] as const)('triggers at the exact threshold for principal %i cents', (principal, status) => {
    expect(compare(5_000_000, principal).standard.status).toBe(status);
  });

  it('rejects even a penny above the initial limit', () => {
    expect(() => compare(7_000_000, 10_000_001)).toThrow(/exceeds/);
  });

  it('keeps a margin call open one cent above the cure target', () => {
    const replay = simulateLoanStressReplay([origination, shock,
      { ...DEFAULT_LOAN_TIMELINE_EVENTS[2], repaymentUsdCents: 899_999 }]);
    expect(replay.steps[2].standard.status).toBe('MARGIN_CALL_70');
  });

  it('isolates the contract difference using equal principals and collateral', () => {
    const {standard, volatilityProof} = compare(5_500_000, 8_000_000);
    expect(standard.ltvBps).toBe(7273);
    expect(volatilityProof.ltvBps).toBe(7273);
    expect(standard.status).toBe('MARGIN_CALL_70');
    expect(volatilityProof.status).toBe('ACTIVE');
  });
});
