import fc from 'fast-check';

import { foldEvents } from '../../src/domain/engine';
import { PaymentEvent } from '../../src/domain/events';
import { isBalanced } from '../../src/domain/journal';
import { emptyState } from '../../src/domain/state';
import { ACCOUNT, PLANS } from '../helpers/builders';

const context = { planVersions: PLANS, policy: 'PURCHASE_TIME' as const };
const MCCS = ['5411', '5541', '5812', '5311', '6011', '7299'];
const DAY = 86_400_000;
const START = Date.parse('2026-12-01T07:00:00Z');
const iso = (ms: number): string => new Date(ms).toISOString().replace('.000Z', 'Z');

interface Purchase {
  amount: number;
  mcc: string;
  dayOffset: number;
  minuteOffset: number;
}

interface Adjustment {
  kind: 'refund' | 'chargeback' | 'representment' | 'orderRefund';
  purchase: number;
  amount: number;
  dayOffset: number;
}

const purchaseArb = fc.record({
  amount: fc.integer({ min: 1, max: 150_000 }),
  mcc: fc.constantFrom(...MCCS),
  dayOffset: fc.integer({ min: 0, max: 40 }),
  minuteOffset: fc.integer({ min: 0, max: 1439 }),
});

const adjustmentArb = fc.record({
  kind: fc.constantFrom<Adjustment['kind']>('refund', 'refund', 'chargeback', 'representment', 'orderRefund'),
  purchase: fc.nat(),
  amount: fc.integer({ min: 1, max: 200_000 }),
  dayOffset: fc.integer({ min: 1, max: 60 }),
});

function buildStream(
  purchases: Purchase[],
  adjustments: Adjustment[],
  switchDay: number | null,
): PaymentEvent[] {
  const events: PaymentEvent[] = [
    { source: 'app', sourceEventId: 'enr', accountId: ACCOUNT, type: 'ENROLL', planCode: 'CAT_GROCERY', effectiveAt: '2026-11-01T17:00:00Z' },
  ];

  if (switchDay !== null) {
    events.push({ source: 'app', sourceEventId: 'sw', accountId: ACCOUNT, type: 'SWITCH_PLAN', planCode: 'FLAT', effectiveAt: iso(START + switchDay * DAY) });
  }

  purchases.forEach((p, i) => {
    const authAt = START + p.dayOffset * DAY + p.minuteOffset * 60_000;

    events.push(
      { source: 'p', sourceEventId: `a${i}`, accountId: ACCOUNT, type: 'AUTHORIZATION', authId: `A${i}`, amountCents: p.amount, mcc: p.mcc, authorizedAt: iso(authAt) },
      {
        source: 'p',
        sourceEventId: `c${i}`,
        accountId: ACCOUNT,
        type: 'CLEARING',
        clearingId: `C${i}`,
        authId: `A${i}`,
        orderRef: `O${i % 3}`,
        billingAmountCents: p.amount,
        mcc: p.mcc,
        postedAt: iso(authAt + DAY),
      },
    );
  });

  adjustments.forEach((a, j) => {
    if (purchases.length === 0) {
      return;
    }

    const i = a.purchase % purchases.length;
    const purchase = purchases[i] as Purchase;
    const at = iso(START + (purchase.dayOffset + a.dayOffset) * DAY);

    if (a.kind === 'refund') {
      events.push({ source: 'p', sourceEventId: `r${j}`, accountId: ACCOUNT, type: 'REFUND', refundId: `R${j}`, clearingId: `C${i}`, billingAmountCents: a.amount, postedAt: at });
    } else if (a.kind === 'orderRefund') {
      events.push({ source: 'p', sourceEventId: `r${j}`, accountId: ACCOUNT, type: 'REFUND', refundId: `R${j}`, orderRef: `O${i % 3}`, billingAmountCents: a.amount, postedAt: at });
    } else if (a.kind === 'chargeback') {
      events.push({ source: 'p', sourceEventId: `cb${j}`, accountId: ACCOUNT, type: 'CHARGEBACK', chargebackId: `CB${j}`, clearingId: `C${i}`, amountCents: a.amount, postedAt: at });
    } else {
      events.push({ source: 'p', sourceEventId: `rp${j}`, accountId: ACCOUNT, type: 'REPRESENTMENT', representmentId: `RP${j}`, chargebackId: `CB${Math.max(0, j - 1)}`, amountCents: a.amount, postedAt: at });
    }
  });

  return events;
}

const streamArb = fc
  .tuple(fc.array(purchaseArb, { maxLength: 12 }), fc.array(adjustmentArb, { maxLength: 15 }), fc.option(fc.integer({ min: 0, max: 30 })))
  .map(([purchases, adjustments, switchDay]) => buildStream(purchases, adjustments, switchDay));

describe('engine invariants (fast-check)', () => {
  it('every entry balances; the balance equals the journal sum', () => {
    fc.assert(
      fc.property(streamArb, (events) => {
        const { state, entries } = foldEvents(ACCOUNT, events, context, emptyState(ACCOUNT));

        expect(entries.every((e) => isBalanced(e.lines))).toBe(true);
        expect(state.walletCents).toBe(entries.reduce((sum, e) => sum + e.amountCents, 0));
      }),
      { numRuns: 300 },
    );
  });

  it('a purchase is never reversed below zero or above its earn', () => {
    fc.assert(
      fc.property(streamArb, (events) => {
        const { state, entries } = foldEvents(ACCOUNT, events, context, emptyState(ACCOUNT));

        for (const clearing of Object.values(state.clearings)) {
          expect(clearing.reversedCents).toBeGreaterThanOrEqual(0);
          expect(clearing.reversedCents).toBeLessThanOrEqual(clearing.earnedCents);
        }

        const earned = entries.filter((e) => e.kind === 'EARN').reduce((s, e) => s + e.amountCents, 0);
        const netAdjustments = entries.filter((e) => e.kind === 'REVERSAL' || e.kind === 'REINSTATEMENT').reduce((s, e) => s + e.amountCents, 0);

        expect(-netAdjustments).toBeGreaterThanOrEqual(0);
        expect(-netAdjustments).toBeLessThanOrEqual(earned);
      }),
      { numRuns: 300 },
    );
  });

  it('earn stays between the lowest and highest rate a rule allows', () => {
    fc.assert(
      fc.property(streamArb, (events) => {
        const { state } = foldEvents(ACCOUNT, events, context, emptyState(ACCOUNT));

        for (const c of Object.values(state.clearings)) {
          const ineligible = c.category === 'ineligible';
          const low = ineligible ? 0 : Math.floor((c.billingAmountCents * 100) / 10_000);
          const high = ineligible ? 0 : Math.ceil((c.billingAmountCents * 400) / 10_000);

          expect(c.earnedCents).toBeGreaterThanOrEqual(low);
          expect(c.earnedCents).toBeLessThanOrEqual(high);
        }
      }),
      { numRuns: 300 },
    );
  });

  it('total reversal after a set of refunds does not depend on their order', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 100, max: 200_000 }),
        fc.array(fc.integer({ min: 1, max: 50_000 }), { minLength: 1, maxLength: 6 }),
        (posted, refundAmounts) => {
          const head: PaymentEvent[] = [
            { source: 'app', sourceEventId: 'enr', accountId: ACCOUNT, type: 'ENROLL', planCode: 'CAT_GROCERY', effectiveAt: '2026-11-01T17:00:00Z' },
            { source: 'p', sourceEventId: 'a', accountId: ACCOUNT, type: 'AUTHORIZATION', authId: 'A', amountCents: posted, mcc: '5411', authorizedAt: '2026-12-01T17:00:00Z' },
            { source: 'p', sourceEventId: 'c', accountId: ACCOUNT, type: 'CLEARING', clearingId: 'C', authId: 'A', billingAmountCents: posted, mcc: '5411', postedAt: '2026-12-02T17:00:00Z' },
          ];
          // Refunds are spaced 10 days apart so the semantic-duplicate window never holds one.
          const refunds = (amounts: number[]): PaymentEvent[] =>
            amounts.map((amount, k) => ({
              source: 'p',
              sourceEventId: `r${k}`,
              accountId: ACCOUNT,
              type: 'REFUND' as const,
              refundId: `R${k}`,
              clearingId: 'C',
              billingAmountCents: amount,
              postedAt: iso(Date.parse('2026-12-03T17:00:00Z') + k * 10 * DAY),
            }));
          const forward = foldEvents(ACCOUNT, [...head, ...refunds(refundAmounts)], context, emptyState(ACCOUNT));
          const backward = foldEvents(ACCOUNT, [...head, ...refunds([...refundAmounts].reverse())], context, emptyState(ACCOUNT));

          expect(forward.state.walletCents).toBe(backward.state.walletCents);
        },
      ),
      { numRuns: 300 },
    );
  });

  it('replaying the same events always gives the same journal and state', () => {
    fc.assert(
      fc.property(streamArb, (events) => {
        const a = foldEvents(ACCOUNT, events, context, emptyState(ACCOUNT));
        const b = foldEvents(ACCOUNT, structuredClone(events), context, emptyState(ACCOUNT));

        expect(JSON.stringify(b)).toBe(JSON.stringify(a));
      }),
      { numRuns: 100 },
    );
  });
});
