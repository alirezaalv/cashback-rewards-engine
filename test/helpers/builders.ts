import { PaymentEvent } from '../../src/domain/events';
import { PlanVersion } from '../../src/domain/plans';

export const PLANS: PlanVersion[] = [
  {
    id: 'CAT_GROCERY@1',
    planCode: 'CAT_GROCERY',
    version: 1,
    name: 'Grocery Category Plan',
    effectiveFrom: '2026-01-01T07:00:00Z',
    rules: [
      { categories: ['grocery'], rateBps: 400, monthlyCapCents: 100_000, overCapRateBps: 100 },
      { categories: ['gas'], rateBps: 300, monthlyCapCents: 100_000, overCapRateBps: 100 },
      { categories: ['*'], rateBps: 100, monthlyCapCents: null, overCapRateBps: 0 },
    ],
  },
  {
    id: 'FLAT@1',
    planCode: 'FLAT',
    version: 1,
    name: 'Flat Plan',
    effectiveFrom: '2026-01-01T07:00:00Z',
    rules: [{ categories: ['*'], rateBps: 100, monthlyCapCents: null, overCapRateBps: 0 }],
  },
  {
    id: 'GROCERY_PLUS@1',
    planCode: 'GROCERY_PLUS',
    version: 1,
    name: 'Grocery Plus Plan',
    effectiveFrom: '2026-01-01T07:00:00Z',
    rules: [
      { categories: ['grocery'], rateBps: 500, monthlyCapCents: 100_000, overCapRateBps: 50 },
      { categories: ['*'], rateBps: 50, monthlyCapCents: null, overCapRateBps: 0 },
    ],
  },
];

export const ACCOUNT = 'acct_T';

let counter = 0;
const nextId = (prefix: string): string => {
  counter += 1;

  return `${prefix}-${counter}`;
};

type Without<T, K extends keyof T> = Omit<T, K>;
type EventOf<T extends PaymentEvent['type']> = Extract<PaymentEvent, { type: T }>;

function make<T extends PaymentEvent['type']>(
  type: T,
  fields: Without<EventOf<T>, 'type' | 'source' | 'sourceEventId' | 'accountId'> &
    Partial<Pick<EventOf<T>, 'source' | 'sourceEventId' | 'accountId'>>,
): EventOf<T> {
  return {
    source: 'processor',
    sourceEventId: nextId(type.toLowerCase()),
    accountId: ACCOUNT,
    type,
    ...fields,
  } as unknown as EventOf<T>;
}

export const ev = {
  enroll: (planCode = 'CAT_GROCERY', effectiveAt = '2026-11-15T17:00:00Z'): EventOf<'ENROLL'> =>
    make('ENROLL', { planCode, effectiveAt, source: 'app' }),
  switchPlan: (planCode: string, effectiveAt: string): EventOf<'SWITCH_PLAN'> =>
    make('SWITCH_PLAN', { planCode, effectiveAt, source: 'app' }),
  auth: (authId: string, amountCents: number, authorizedAt: string, mcc = '5411'): EventOf<'AUTHORIZATION'> =>
    make('AUTHORIZATION', { authId, amountCents, authorizedAt, mcc }),
  increment: (authId: string, amountCents: number, at: string): EventOf<'AUTH_INCREMENT'> =>
    make('AUTH_INCREMENT', { authId, amountCents, at }),
  authReversal: (authId: string, amountCents: number, at: string): EventOf<'AUTH_REVERSAL'> =>
    make('AUTH_REVERSAL', { authId, amountCents, at }),
  clearing: (
    clearingId: string,
    billingAmountCents: number,
    postedAt: string,
    extra: Partial<EventOf<'CLEARING'>> = {},
  ): EventOf<'CLEARING'> => make('CLEARING', { clearingId, billingAmountCents, postedAt, mcc: '5411', ...extra }),
  refund: (refundId: string, billingAmountCents: number, postedAt: string, link: Partial<EventOf<'REFUND'>>): EventOf<'REFUND'> =>
    make('REFUND', { refundId, billingAmountCents, postedAt, ...link }),
  chargeback: (chargebackId: string, clearingId: string, amountCents: number, postedAt: string): EventOf<'CHARGEBACK'> =>
    make('CHARGEBACK', { chargebackId, clearingId, amountCents, postedAt }),
  representment: (
    representmentId: string,
    chargebackId: string,
    amountCents: number,
    postedAt: string,
  ): EventOf<'REPRESENTMENT'> => make('REPRESENTMENT', { representmentId, chargebackId, amountCents, postedAt }),
  redeem: (amountCents: number, at: string): EventOf<'REDEMPTION'> => make('REDEMPTION', { amountCents, at, source: 'app' }),
  decide: (
    reviewId: string,
    decision: 'APPLY' | 'DISMISS' | 'LINK',
    extra: Partial<EventOf<'REVIEW_DECISION'>> = {},
  ): EventOf<'REVIEW_DECISION'> =>
    make('REVIEW_DECISION', { reviewId, decision, decidedBy: 'ops@example.test', at: '2026-12-30T18:00:00Z', source: 'ops', ...extra }),
  correction: (amountCents: number, purchaseKey: string, references: string[] = []): EventOf<'CORRECTION'> =>
    make('CORRECTION', {
      amountCents,
      purchaseKey,
      reason: 'test correction',
      references,
      approvedBy: 'finance@example.test',
      at: '2026-12-30T18:00:00Z',
      source: 'ops',
    }),
};
