import { calculateEarn } from '../../src/domain/earn';
import { isBalanced, linesFor } from '../../src/domain/journal';
import { divRoundHalfUp, formatCad, mulDivRoundHalfUp, unitsToCents } from '../../src/domain/money';
import { cumulativeReversal } from '../../src/domain/reversal';
import { ambiguityWindow, capMonthOf, cooldownEndsAt, localDateTimeToInstant } from '../../src/domain/time';
import { PLANS } from '../helpers/builders';

const [CAT, FLAT] = PLANS as [(typeof PLANS)[0], (typeof PLANS)[0]];

describe('money', () => {
  it.each([
    [5n, 10n, 1n],
    [15n, 10n, 2n],
    [25n, 10n, 3n],
    [24n, 10n, 2n],
    [-25n, 10n, -3n],
    [-24n, 10n, -2n],
    [0n, 7n, 0n],
  ])('divRoundHalfUp(%p, %p) = %p', (n, d, want) => {
    expect(divRoundHalfUp(n, d)).toBe(want);
  });

  it('rounds half a cent up and just under half down', () => {
    expect(unitsToCents(5000n)).toBe(1);
    expect(unitsToCents(4999n)).toBe(0);
    expect(mulDivRoundHalfUp(288, 2500, 7200)).toBe(100);
  });

  it('formats CAD', () => {
    expect(formatCad(188)).toBe('$1.88');
    expect(formatCad(-5)).toBe('-$0.05');
    expect(formatCad(100_000)).toBe('$1000.00');
  });
});

describe('earn tiers and caps', () => {
  it('stays in the high tier exactly up to the cap', () => {
    const calc = calculateEarn(CAT, 'grocery', 100_000, {});

    expect(calc.tiers).toEqual([{ baseCents: 100_000, rateBps: 400, label: 'under_cap' }]);
    expect(calc.earnedCents).toBe(4000);
  });

  it('puts everything in the low tier once the cap is used', () => {
    const calc = calculateEarn(CAT, 'grocery', 10_000, { grocery: 100_000 });

    expect(calc.tiers).toEqual([{ baseCents: 10_000, rateBps: 100, label: 'over_cap' }]);
    expect(calc.earnedCents).toBe(100);
  });

  it('splits a purchase that straddles the cap and rounds once', () => {
    const calc = calculateEarn(CAT, 'grocery', 3, { grocery: 99_999 });

    // 1 x 400 + 2 x 100 = 600 units = 0.06 cents -> 0
    expect(calc.tiers.map((t) => t.baseCents)).toEqual([1, 2]);
    expect(calc.earnedCents).toBe(0);
  });

  it('wildcard rule counts only categories no other rule lists', () => {
    const calc = calculateEarn(CAT, 'shopping', 10_000, { grocery: 50_000, shopping: 1000 });

    expect(calc.capCents).toBeNull();
    expect(calc.earnedCents).toBe(100);
  });

  it('ineligible MCC categories never earn', () => {
    expect(calculateEarn(CAT, 'ineligible', 10_000, {}).earnedCents).toBe(0);
    expect(calculateEarn(FLAT, 'ineligible', 10_000, {}).ineligible).toBe(true);
  });
});

describe('cumulative reversal', () => {
  const run = (refunds: number[], earned = 288, posted = 7200): number[] => {
    let base = 0;
    let reversed = 0;

    return refunds.map((amount) => {
      base += amount;

      const result = cumulativeReversal({
        earnedCents: earned,
        postedCents: posted,
        newBaseCents: base,
        priorReversedCents: reversed,
        availableCents: earned - reversed,
      });

      reversed = result.targetReversedCents;

      return result.deltaCents;
    });
  };

  it('reverses $1.00 for a $25 refund of a $72 purchase that earned $2.88', () => {
    expect(run([2500])).toEqual([100]);
  });

  it('reverses exactly the earn when refunds add up to the posted amount, in any order', () => {
    const orders = [
      [1000, 2000, 4200],
      [4200, 2000, 1000],
      [2000, 4200, 1000],
    ];

    for (const order of orders) {
      expect(run(order).reduce((a, b) => a + b, 0)).toBe(288);
    }
  });

  it('per-refund rounding would drift; cumulative does not', () => {
    // Three refunds of 1/3 each on an odd earn: per-refund rounding gives 3 x round(97/3) = 96, not 97.
    const deltas = run([2400, 2400, 2400], 97, 7200);

    expect(deltas.reduce((a, b) => a + b, 0)).toBe(97);
  });

  it('clamps the base at the posted amount and reports the excess', () => {
    const result = cumulativeReversal({
      earnedCents: 200,
      postedCents: 5000,
      newBaseCents: 6000,
      priorReversedCents: 0,
      availableCents: 200,
    });

    expect(result).toEqual({ deltaCents: 200, targetReversedCents: 200, excessBaseCents: 1000 });
  });

  it('never reverses more than is still available on the underlying clearings', () => {
    const result = cumulativeReversal({
      earnedCents: 800,
      postedCents: 20_000,
      newBaseCents: 20_000,
      priorReversedCents: 0,
      availableCents: 300,
    });

    expect(result.deltaCents).toBe(300);
  });

  it('reinstates when the refunded base falls (representment)', () => {
    const result = cumulativeReversal({
      earnedCents: 400,
      postedCents: 10_000,
      newBaseCents: 0,
      priorReversedCents: 400,
      availableCents: 0,
    });

    expect(result.deltaCents).toBe(-400);
  });
});

describe('business time (America/Edmonton)', () => {
  it.each([
    ['2026-11-01T05:59:59Z', '2026-10'],
    ['2026-11-01T06:00:00Z', '2026-11'],
    ['2026-12-01T06:59:59Z', '2026-11'],
    ['2026-12-01T07:00:00Z', '2026-12'],
    ['2027-04-01T05:59:59Z', '2027-03'],
    ['2027-04-01T06:00:00Z', '2027-04'],
  ])('%s falls in cap month %s', (instant, month) => {
    expect(capMonthOf(instant)).toBe(month);
  });

  it('cooldown is 90 Edmonton calendar days and keeps wall-clock time across DST', () => {
    // Feb 1 2027 10:00 MST (17:00Z) + 90 days = May 2 2027 10:00 MDT (16:00Z).
    expect(cooldownEndsAt('2027-02-01T17:00:00Z')).toBe('2027-05-02T16:00:00Z');
    expect(cooldownEndsAt('2026-12-01T17:00:00Z')).toBe('2027-03-01T17:00:00Z');
  });

  it('a merchant-local date spans the previous to the next business day', () => {
    expect(ambiguityWindow('2026-12-01')).toEqual({ from: '2026-11-30T07:00:00Z', to: '2026-12-03T07:00:00Z' });
  });

  it('reads local wall-clock time in the business zone with the right offset', () => {
    expect(localDateTimeToInstant('2026-07-01T10:00:00')).toBe('2026-07-01T16:00:00Z');
    expect(localDateTimeToInstant('2026-12-01T10:00:00')).toBe('2026-12-01T17:00:00Z');
  });

  it('rejects instants without an offset', () => {
    expect(() => capMonthOf('2026-12-01T10:00:00')).toThrow('offset');
  });
});

describe('journal lines', () => {
  it.each([
    ['EARN', 288],
    ['REVERSAL', -100],
    ['REINSTATEMENT', 400],
    ['REDEMPTION', -400],
    ['CORRECTION', -75],
    ['MIGRATED', 263],
  ] as const)('%s %p balances', (kind, amount) => {
    const lines = linesFor(kind, amount, 'acct');

    expect(lines).toHaveLength(2);
    expect(isBalanced(lines)).toBe(true);
  });

  it('earn credits the customer liability; redemption moves it to cash', () => {
    expect(linesFor('EARN', 288, 'a')).toEqual([
      { ledgerAccount: 'rewards_expense', debitCents: 288, creditCents: 0 },
      { ledgerAccount: 'rewards_payable:a', debitCents: 0, creditCents: 288 },
    ]);
    expect(linesFor('REDEMPTION', -400, 'a')[1]).toEqual({ ledgerAccount: 'cash_clearing', debitCents: 0, creditCents: 400 });
  });

  it('zero amounts produce no lines', () => {
    expect(linesFor('EARN', 0, 'a')).toEqual([]);
  });
});
