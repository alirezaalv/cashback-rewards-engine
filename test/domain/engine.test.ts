import { applyEvent, foldEvents } from '../../src/domain/engine';
import { PaymentEvent } from '../../src/domain/events';
import { PlanVersion } from '../../src/domain/plans';
import { AccountState, emptyState, JournalEntry, Outcome, Policy } from '../../src/domain/state';
import { ACCOUNT, ev, PLANS } from '../helpers/builders';

const run = (
  events: PaymentEvent[],
  options: { plans?: PlanVersion[]; policy?: Policy } = {},
): { state: AccountState; entries: JournalEntry[]; outcomes: Outcome[] } =>
  foldEvents(ACCOUNT, events, { planVersions: options.plans ?? PLANS, policy: options.policy ?? 'PURCHASE_TIME' }, emptyState(ACCOUNT));

const amounts = (entries: JournalEntry[]): [string, number][] => entries.map((e) => [e.kind, e.amountCents]);

describe('plan selection at the switch boundary (DR-01)', () => {
  it.each([
    ['2026-12-01T16:59:59Z', 'CAT_GROCERY', 288],
    ['2026-12-01T17:00:00Z', 'FLAT', 72],
  ])('auth at %s uses %s', (authorizedAt, planCode, earned) => {
    const { entries } = run([
      ev.enroll(),
      ev.auth('A1', 10_000, authorizedAt),
      ev.switchPlan('FLAT', '2026-12-01T17:00:00Z'),
      ev.clearing('C1', 7200, '2026-12-02T15:00:00Z', { authId: 'A1' }),
    ]);

    expect(entries[0]?.calc.planCode).toBe(planCode);
    expect(entries[0]?.amountCents).toBe(earned);
  });

  it('posting-time policy uses the plan at posting', () => {
    const { entries } = run(
      [
        ev.enroll(),
        ev.auth('A1', 10_000, '2026-12-01T16:55:00Z'),
        ev.switchPlan('FLAT', '2026-12-01T17:00:00Z'),
        ev.clearing('C1', 7200, '2026-12-02T15:00:00Z', { authId: 'A1' }),
      ],
      { policy: 'POSTING_TIME' },
    );

    expect(entries[0]?.calc.planCode).toBe('FLAT');
    expect(entries[0]?.amountCents).toBe(72);
  });
});

describe('authorizations', () => {
  it('show an estimate on the auth amount but credit nothing; the earn uses the posted amount', () => {
    const result = run([ev.enroll(), ev.auth('A1', 10_000, '2026-12-01T16:55:00Z')]);

    expect(result.entries).toEqual([]);
    expect(result.state.auths.A1?.estimatedCents).toBe(400);
    expect(result.outcomes[1]?.reason).toContain('estimated $4.00');

    const posted = run([
      ev.enroll(),
      ev.auth('A1', 10_000, '2026-12-01T16:55:00Z'),
      ev.clearing('C1', 7200, '2026-12-02T15:00:00Z', { authId: 'A1' }),
    ]);

    expect(posted.entries[0]?.amountCents).toBe(288);
  });

  it('incremental auths change the amount but not the purchase time', () => {
    const { state, entries } = run([
      ev.enroll(),
      ev.auth('A1', 5000, '2026-12-01T16:55:00Z'),
      ev.switchPlan('FLAT', '2026-12-01T17:00:00Z'),
      ev.increment('A1', 2000, '2026-12-01T20:00:00Z'),
      ev.clearing('C1', 7000, '2026-12-02T15:00:00Z', { authId: 'A1' }),
    ]);

    expect(state.auths.A1?.amountCents).toBe(7000);
    expect(entries[0]?.calc.purchaseAt).toBe('2026-12-01T16:55:00Z');
    expect(entries[0]?.amountCents).toBe(280);
  });

  it('a fully reversed auth is marked reversed and never earns', () => {
    const { state, entries } = run([ev.enroll(), ev.auth('A1', 5000, '2026-12-01T16:55:00Z'), ev.authReversal('A1', 5000, '2026-12-01T18:00:00Z')]);

    expect(state.auths.A1?.status).toBe('REVERSED');
    expect(entries).toEqual([]);
  });

  it('a clearing whose auth has not arrived waits for it, then earns at the auth time', () => {
    const result = run([
      ev.enroll(),
      ev.clearing('C1', 7200, '2026-12-02T15:00:00Z', { authId: 'A9' }),
      ev.auth('A9', 7200, '2026-12-01T16:55:00Z'),
    ]);

    expect(result.outcomes[1]?.status).toBe('PENDING_MATCH');
    expect(result.outcomes[2]?.released).toHaveLength(1);
    expect(amounts(result.entries)).toEqual([['EARN', 288]]);
    expect(result.state.pending).toEqual([]);
  });
});

describe('plan switches', () => {
  it('rejects a switch that would reprice a purchase that already earned', () => {
    const { outcomes } = run([
      ev.enroll(),
      ev.auth('A1', 7200, '2026-12-05T16:00:00Z'),
      ev.clearing('C1', 7200, '2026-12-06T15:00:00Z', { authId: 'A1' }),
      ev.switchPlan('FLAT', '2026-12-04T17:00:00Z'),
    ]);

    expect(outcomes[3]).toEqual({ status: 'REJECTED', reason: 'retroactive_switch' });
  });

  it('rejects switching before enrolment and to unknown plans', () => {
    const { outcomes } = run([ev.switchPlan('FLAT', '2026-12-01T17:00:00Z'), ev.enroll(), ev.switchPlan('NOPE', '2026-12-01T17:00:00Z')]);

    expect(outcomes.map((o) => o.reason)).toEqual(['not_enrolled', undefined, 'unknown_plan']);
  });

  it('does not reset cap usage when the customer switches plans mid-month (DR-05)', () => {
    const { entries } = run([
      ev.enroll('CAT_GROCERY', '2026-11-15T17:00:00Z'),
      ev.auth('A1', 90_000, '2026-12-02T16:00:00Z'),
      ev.clearing('C1', 90_000, '2026-12-03T15:00:00Z', { authId: 'A1' }),
      ev.switchPlan('GROCERY_PLUS', '2026-12-04T17:00:00Z'),
      ev.auth('A2', 20_000, '2026-12-05T16:00:00Z'),
      ev.clearing('C2', 20_000, '2026-12-06T15:00:00Z', { authId: 'A2' }),
    ]);

    // 90,000 already counted: GROCERY_PLUS headroom 10,000 at 5% + 10,000 at 0.5% = 500 + 50.
    expect(entries[1]?.calc.capUsedBeforeCents).toBe(90_000);
    expect(entries[1]?.amountCents).toBe(550);
  });
});

describe('plan versions are immutable and never retroactive (DR-09)', () => {
  const v2: PlanVersion = {
    ...(PLANS[0] as PlanVersion),
    id: 'CAT_GROCERY@2',
    version: 2,
    effectiveFrom: '2027-01-01T07:00:00Z',
    rules: [{ categories: ['*'], rateBps: 200, monthlyCapCents: null, overCapRateBps: 0 }],
  };

  it('uses the version in force at purchase time', () => {
    const { entries } = run(
      [
        ev.enroll(),
        ev.auth('A1', 10_000, '2027-01-01T06:59:59Z'),
        ev.auth('A2', 10_000, '2027-01-01T07:00:00Z'),
        ev.clearing('C1', 10_000, '2027-01-02T15:00:00Z', { authId: 'A1' }),
        ev.clearing('C2', 10_000, '2027-01-02T15:00:00Z', { authId: 'A2' }),
      ],
      { plans: [...PLANS, v2] },
    );

    expect(entries.map((e) => [e.calc.planVersionId, e.amountCents])).toEqual([
      ['CAT_GROCERY@1', 400],
      ['CAT_GROCERY@2', 200],
    ]);
  });
});

describe('reviews', () => {
  const base = [ev.enroll(), ev.auth('A1', 7200, '2026-12-01T16:00:00Z'), ev.clearing('C1', 7200, '2026-12-02T15:00:00Z', { authId: 'A1' })];

  it('applies a held possible-duplicate refund only after a human decision', () => {
    const held = run([...base, ev.refund('R1', 2500, '2026-12-04T18:00:00Z', { clearingId: 'C1' }), ev.refund('R2', 2500, '2026-12-05T18:00:00Z', { clearingId: 'C1' })]);
    const review = held.state.reviews.find((r) => r.type === 'possible_duplicate_refund');

    expect(held.state.walletCents).toBe(188);
    expect(review).toBeDefined();

    const applied = applyEvent(held.state, ev.decide(review?.reviewId ?? '', 'APPLY'), { planVersions: PLANS, policy: 'PURCHASE_TIME' });

    expect(amounts(applied.entries)).toEqual([['REVERSAL', -100]]);
    expect(applied.state.walletCents).toBe(88);
    expect(applied.state.reviews.find((r) => r.reviewId === review?.reviewId)?.status).toBe('RESOLVED');

    const again = applyEvent(applied.state, ev.decide(review?.reviewId ?? '', 'APPLY'), { planVersions: PLANS, policy: 'PURCHASE_TIME' });

    expect(again.outcome).toEqual({ status: 'REJECTED', reason: 'review_already_resolved' });
  });

  it('dismissing a held refund discards it', () => {
    const held = run([...base, ev.refund('R1', 2500, '2026-12-04T18:00:00Z', { clearingId: 'C1' }), ev.refund('R2', 2500, '2026-12-05T18:00:00Z', { clearingId: 'C1' })]);
    const review = held.state.reviews.find((r) => r.type === 'possible_duplicate_refund');
    const dismissed = applyEvent(held.state, ev.decide(review?.reviewId ?? '', 'DISMISS'), { planVersions: PLANS, policy: 'PURCHASE_TIME' });

    expect(dismissed.entries).toEqual([]);
    expect(dismissed.state.walletCents).toBe(188);
  });

  it('links an unmatched refund to a clearing chosen in review', () => {
    const held = run([...base, ev.refund('R1', 2500, '2026-12-04T18:00:00Z', {})]);
    const review = held.state.reviews.find((r) => r.type === 'unmatched_refund');
    const context = { planVersions: PLANS, policy: 'PURCHASE_TIME' as const };

    expect(held.outcomes.at(-1)?.status).toBe('HELD_FOR_REVIEW');
    expect(applyEvent(held.state, ev.decide(review?.reviewId ?? '', 'APPLY'), context).outcome.reason).toBe('link_clearing_id_required');

    const linked = applyEvent(held.state, ev.decide(review?.reviewId ?? '', 'LINK', { linkClearingId: 'C1' }), context);

    expect(amounts(linked.entries)).toEqual([['REVERSAL', -100]]);
  });

  it('a clearing with no purchase time earns only after review supplies one', () => {
    const held = run([ev.enroll(), ev.clearing('C1', 7200, '2026-12-02T15:00:00Z')]);
    const review = held.state.reviews[0];
    const context = { planVersions: PLANS, policy: 'PURCHASE_TIME' as const };

    expect(review?.type).toBe('missing_purchase_time');
    expect(applyEvent(held.state, ev.decide(review?.reviewId ?? '', 'APPLY'), context).outcome.reason).toBe('manual_purchase_at_required');

    const applied = applyEvent(held.state, ev.decide(review?.reviewId ?? '', 'APPLY', { manualPurchaseAt: '2026-12-01T16:00:00Z' }), context);

    expect(applied.entries[0]?.calc.purchaseTimeSource).toBe('manual_review');
    expect(applied.entries[0]?.amountCents).toBe(288);
  });
});

describe('refund linking', () => {
  it('a refund that references only the auth waits for the clearing, then reverses against it', () => {
    const { entries, outcomes } = run([
      ev.enroll(),
      ev.auth('A1', 7200, '2026-12-01T16:00:00Z'),
      ev.refund('R1', 2500, '2026-12-02T10:00:00Z', { authId: 'A1' }),
      ev.clearing('C1', 7200, '2026-12-02T15:00:00Z', { authId: 'A1' }),
    ]);

    expect(outcomes[2]?.status).toBe('PENDING_MATCH');
    expect(entries.map((e) => [e.kind, e.purchaseKey, e.amountCents])).toEqual([
      ['EARN', 'C1', 288],
      ['REVERSAL', 'auth:A1', -100],
    ]);
  });

  it('a chargeback plus a merchant refund for the same purchase reverses once', () => {
    const { state } = run([
      ev.enroll(),
      ev.auth('A1', 10_000, '2026-12-01T16:00:00Z'),
      ev.clearing('C1', 10_000, '2026-12-02T15:00:00Z', { authId: 'A1' }),
      ev.chargeback('CB1', 'C1', 10_000, '2026-12-05T15:00:00Z'),
      ev.refund('R1', 10_000, '2026-12-06T15:00:00Z', { clearingId: 'C1' }),
    ]);

    expect(state.walletCents).toBe(0);
    expect(state.clearings.C1?.reversedCents).toBe(400);
  });

  it('order-level reversal never exceeds what clearing-level refunds left', () => {
    const { state, entries } = run([
      ev.enroll(),
      ev.auth('A1', 20_000, '2026-12-01T16:00:00Z'),
      ev.clearing('C1', 12_000, '2026-12-02T15:00:00Z', { authId: 'A1', orderRef: 'O1' }),
      ev.clearing('C2', 8000, '2026-12-03T15:00:00Z', { authId: 'A1', orderRef: 'O1' }),
      ev.refund('R1', 12_000, '2026-12-04T15:00:00Z', { clearingId: 'C1' }),
      ev.refund('R2', 20_000, '2026-12-10T15:00:00Z', { orderRef: 'O1' }),
    ]);

    expect(amounts(entries)).toEqual([
      ['EARN', 480],
      ['EARN', 320],
      ['REVERSAL', -480],
      ['REVERSAL', -320],
    ]);
    expect(state.walletCents).toBe(0);
  });

  it('rejects reusing a refund id and redeeming more than the balance', () => {
    const { outcomes } = run([
      ev.enroll(),
      ev.auth('A1', 7200, '2026-12-01T16:00:00Z'),
      ev.clearing('C1', 7200, '2026-12-02T15:00:00Z', { authId: 'A1' }),
      ev.refund('R1', 1000, '2026-12-03T15:00:00Z', { clearingId: 'C1' }),
      ev.refund('R1', 1000, '2026-12-20T15:00:00Z', { clearingId: 'C1' }),
      ev.redeem(10_000, '2026-12-21T15:00:00Z'),
    ]);

    expect(outcomes.slice(4).map((o) => o.reason)).toEqual(['duplicate_refund_id', 'insufficient_rewards_balance']);
  });
});

describe('corrections', () => {
  it('a correction is a new balanced entry, never an edit', () => {
    const { entries, state } = run([ev.enroll(), ev.correction(-75, 'LC1', ['L-2'])]);

    expect(amounts(entries)).toEqual([['CORRECTION', -75]]);
    expect(entries[0]?.calc.references).toEqual(['L-2']);
    expect(state.walletCents).toBe(-75);
  });
});

describe('purity', () => {
  it('does not mutate the input state and is deterministic', () => {
    const events = [ev.enroll(), ev.auth('A1', 7200, '2026-12-01T16:00:00Z'), ev.clearing('C1', 7200, '2026-12-02T15:00:00Z', { authId: 'A1' })];
    const first = run(events);
    const snapshot = JSON.stringify(first.state);

    applyEvent(first.state, ev.refund('R1', 2500, '2026-12-04T18:00:00Z', { clearingId: 'C1' }), { planVersions: PLANS, policy: 'PURCHASE_TIME' });

    expect(JSON.stringify(first.state)).toBe(snapshot);
    expect(JSON.stringify(run(events))).toBe(JSON.stringify(first));
  });
});
