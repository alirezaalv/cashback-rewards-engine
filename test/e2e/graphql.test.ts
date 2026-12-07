import path from 'path';

import { ApolloServer } from '@apollo/server';

import { Container } from '../../src/entrypoints/container';
import { createApolloServer } from '../../src/entrypoints/graphql/server';
import { GraphQLContext } from '../../src/entrypoints/graphql/resolvers';
import { handlePaymentEvent } from '../../src/entrypoints/lambda/handle-payment-event';
import { PLANS } from '../helpers/builders';
import { mongoServices, MongoServices } from '../helpers/mongo-wiring';

type Gql = <T = Record<string, unknown>>(query: string, variables?: Record<string, unknown>) => Promise<T>;

const ACCOUNT = 'acct_S01';
let services: MongoServices;
let container: Container;
let server: ApolloServer<GraphQLContext>;
let gql: Gql;

const casesPath = path.join(__dirname, '../../cases/cases.json');

beforeAll(async () => {
  services = await mongoServices();
  await services.plans.seed(PLANS);
  container = {
    reads: services.reads,
    ingest: services.ingest,
    plans: services.plans,
    explanation: services.explanation,
    reconciliation: services.reconciliation,
    simulation: services.simulation,
    clock: () => '2026-12-31T00:00:00Z',
    allowBackdating: true,
    expectationFor: (accountId) =>
      accountId === ACCOUNT ? { expectation: { purchases: { C1: 188 } }, source: `file:${casesPath}` } : { expectation: null, source: 'none' },
    close: () => services.store.close(),
  };
  server = createApolloServer();

  gql = async (query, variables) => {
    const response = await server.executeOperation({ query, variables }, { contextValue: { container } });

    if (response.body.kind !== 'single') {
      throw new Error('unexpected incremental response');
    }

    if (response.body.singleResult.errors) {
      throw new Error(JSON.stringify(response.body.singleResult.errors));
    }

    return response.body.singleResult.data as never;
  };
});

afterAll(async () => {
  await container.close();
});

const INGEST = /* GraphQL */ `
  mutation Ingest($event: PaymentEventInput!) {
    ingestPaymentEvent(event: $event) {
      delivery
      eventKey
      outcome { status reason released }
      entries { kind amount { cents formatted } purchaseKey explanation lines { ledgerAccount debitCents creditCents } }
    }
  }
`;

describe('GraphQL API: the $1.88 story end to end', () => {
  it('runs S1 through the API', async () => {
    await gql(`mutation { enroll(accountId: "${ACCOUNT}", planCode: "CAT_GROCERY", idempotencyKey: "enr-1", effectiveAt: "2026-11-15T17:00:00Z") { delivery } }`);

    const auth = await gql<{ ingestPaymentEvent: { outcome: { reason: string } } }>(INGEST, {
      event: { type: 'AUTHORIZATION', source: 'processor', sourceEventId: 'auth-1', accountId: ACCOUNT, authId: 'A1', amountCents: 10_000, mcc: '5411', authorizedAt: '2026-12-01T16:55:00Z' },
    });

    expect(auth.ingestPaymentEvent.outcome.reason).toContain('estimated $4.00');

    const switched = await gql<{ switchPlan: { outcome: { status: string } } }>(
      `mutation { switchPlan(accountId: "${ACCOUNT}", planCode: "FLAT", idempotencyKey: "sw-1", effectiveAt: "2026-12-01T17:00:00Z") { outcome { status } } }`,
    );

    expect(switched.switchPlan.outcome.status).toBe('RECORDED');

    const clearing = await gql<{ ingestPaymentEvent: { entries: { amount: { formatted: string }; lines: unknown[] }[] } }>(INGEST, {
      event: { type: 'CLEARING', source: 'processor', sourceEventId: 'clr-1', accountId: ACCOUNT, clearingId: 'C1', authId: 'A1', billingAmountCents: 7200, mcc: '5411', postedAt: '2026-12-02T15:00:00Z' },
    });

    expect(clearing.ingestPaymentEvent.entries[0]?.amount.formatted).toBe('$2.88');
    expect(clearing.ingestPaymentEvent.entries[0]?.lines).toHaveLength(2);

    const refund = { type: 'REFUND', source: 'processor', sourceEventId: 'ref-1', accountId: ACCOUNT, refundId: 'R1', clearingId: 'C1', billingAmountCents: 2500, postedAt: '2026-12-04T18:00:00Z' };
    const first = await gql<{ ingestPaymentEvent: { delivery: string; entries: { amount: { cents: number } }[] } }>(INGEST, { event: refund });
    const again = await gql<{ ingestPaymentEvent: { delivery: string; entries: unknown[] } }>(INGEST, { event: { ...refund, deliveredAt: '2026-12-04T18:05:00Z' } });

    expect(first.ingestPaymentEvent.entries[0]?.amount.cents).toBe(-100);
    expect(again.ingestPaymentEvent).toMatchObject({ delivery: 'DUPLICATE', entries: [] });

    const { purchaseExplanation } = await gql<{
      purchaseExplanation: { net: { formatted: string }; summary: string; purchase: { planCode: string; purchaseTimeSource: string; authEstimate: { cents: number } }; deliveries: { result: string }[] };
    }>(`query { purchaseExplanation(accountId: "${ACCOUNT}", purchaseKey: "C1") {
      net { formatted } summary
      purchase { planCode purchaseTimeSource authEstimate { cents } }
      entries { kind amount { formatted } explanation }
      deliveries { result }
    } }`);

    expect(purchaseExplanation.net.formatted).toBe('$1.88');
    expect(purchaseExplanation.purchase).toMatchObject({ planCode: 'CAT_GROCERY', purchaseTimeSource: 'auth_instant', authEstimate: { cents: 400 } });
    expect(purchaseExplanation.deliveries.map((d) => d.result)).toContain('DUPLICATE');
    expect(purchaseExplanation.summary).toContain('$1.88');

    const { simulatePolicy } = await gql<{ simulatePolicy: { simulated: { cents: number }; difference: { cents: number }; persisted: boolean } }>(
      `query { simulatePolicy(accountId: "${ACCOUNT}", policy: POSTING_TIME) { simulated { cents } difference { cents } persisted } }`,
    );

    expect(simulatePolicy).toEqual({ simulated: { cents: 47 }, difference: { cents: -141 }, persisted: false });

    const { reconciliation } = await gql<{ reconciliation: { mismatchCount: number; recorded: { cents: number }; checks: { journalBalanced: boolean } } }>(
      `query { reconciliation(accountId: "${ACCOUNT}") { mismatchCount recorded { cents } checks { journalBalanced stateMatchesJournal } } }`,
    );

    expect(reconciliation).toMatchObject({ mismatchCount: 0, recorded: { cents: 188 }, checks: { journalBalanced: true } });

    const { replayCheck } = await gql<{ replayCheck: { identical: boolean } }>(`query { replayCheck(accountId: "${ACCOUNT}") { identical differences } }`);

    expect(replayCheck.identical).toBe(true);

    const { account, accountTimeline } = await gql<{ account: { balance: { cents: number }; currentPlanCode: string }; accountTimeline: unknown[] }>(
      `query { account(accountId: "${ACCOUNT}") { balance { cents } currentPlanCode } accountTimeline(accountId: "${ACCOUNT}") { seq type } }`,
    );

    expect(account).toEqual({ balance: { cents: 188 }, currentPlanCode: 'FLAT' });
    expect(accountTimeline).toHaveLength(5);
  });

  it('finds the seeded mismatch, then a correction closes it', async () => {
    await services.ingest.ingest({
      source: 'migration',
      sourceEventId: 'legacy-batch-1',
      accountId: 'acct_S13',
      type: 'LEGACY_IMPORT',
      at: '2026-10-01T06:00:00Z',
      entries: [
        { legacyEntryId: 'L-1', purchaseKey: 'LC1', kind: 'EARN', amountCents: 288 },
        { legacyEntryId: 'L-2', purchaseKey: 'LC1', kind: 'REVERSAL', amountCents: -25 },
      ],
    });

    const query = `query { reconciliation(accountId: "acct_S13", expected: [{ purchaseKey: "LC1", expectedCents: 188 }]) { mismatchCount rows { purchaseKey differenceCents status entryIds } } }`;
    const before = await gql<{ reconciliation: { mismatchCount: number; rows: { differenceCents: number; entryIds: string[] }[] } }>(query);

    expect(before.reconciliation.mismatchCount).toBe(1);
    expect(before.reconciliation.rows[0]?.differenceCents).toBe(75);
    expect(before.reconciliation.rows[0]?.entryIds).toHaveLength(2);

    await gql(`mutation { postCorrection(accountId: "acct_S13", amountCents: -75, reason: "legacy refund priced at 1% instead of 4%", approvedBy: "finance@example.test", idempotencyKey: "corr-1", purchaseKey: "LC1", references: ["L-2"]) { delivery } }`);

    const after = await gql<{ reconciliation: { mismatchCount: number } }>(query);

    expect(after.reconciliation.mismatchCount).toBe(0);
  });

  it('resolves a held review through the API', async () => {
    await gql(INGEST, { event: { type: 'REFUND', source: 'processor', sourceEventId: 'ref-2', accountId: ACCOUNT, refundId: 'R2', clearingId: 'C1', billingAmountCents: 2500, postedAt: '2026-12-05T18:00:00Z' } });

    const { account } = await gql<{ account: { reviews: { reviewId: string; type: string; status: string }[] } }>(
      `query { account(accountId: "${ACCOUNT}") { reviews { reviewId type status } } }`,
    );
    const review = account.reviews.find((r) => r.type === 'possible_duplicate_refund');

    expect(review?.status).toBe('OPEN');

    const decided = await gql<{ resolveReview: { outcome: { status: string } } }>(
      `mutation { resolveReview(accountId: "${ACCOUNT}", reviewId: "${review?.reviewId}", decision: DISMISS, decidedBy: "ops@example.test", idempotencyKey: "dec-1") { outcome { status } } }`,
    );

    expect(decided.resolveReview.outcome.status).toBe('RECORDED');
  });

  it('refuses retroactive or changed plan versions', async () => {
    const plan = (overrides: Record<string, unknown>): string =>
      JSON.stringify({ id: 'FLAT@2', planCode: 'FLAT', version: 2, name: 'Flat Plan', effectiveFrom: '2027-02-01T07:00:00Z', rules: [{ categories: ['*'], rateBps: 150 }], ...overrides }).replaceAll(
        /"(\w+)":/g,
        '$1:',
      );
    const publish = (input: string): Promise<unknown> => gql(`mutation { publishPlanVersion(input: ${input}) { id effectiveFrom } }`);

    await expect(publish(plan({ id: 'FLAT@9', effectiveFrom: '2026-01-01T00:00:00Z' }))).rejects.toThrow('RETROACTIVE_PLAN_VERSION');
    await expect(publish(plan({}))).resolves.toEqual({ publishPlanVersion: { id: 'FLAT@2', effectiveFrom: '2027-02-01T07:00:00.000Z' } });
    await expect(publish(plan({}))).resolves.toBeDefined();
    await expect(publish(plan({ rules: [{ categories: ['*'], rateBps: 175 }] }))).rejects.toThrow('IMMUTABLE_PLAN_VERSION');
  });

  it('refuses backdated internal events when backdating is off', async () => {
    const strict = { ...container, allowBackdating: false };
    const response = await server.executeOperation(
      { query: `mutation { switchPlan(accountId: "x", planCode: "FLAT", idempotencyKey: "k", effectiveAt: "2026-01-01T00:00:00Z") { delivery } }` },
      { contextValue: { container: strict } },
    );

    expect(JSON.stringify(response.body)).toContain('backdating is only enabled in development');
  });
});

describe('Lambda SQS handler', () => {
  it('acknowledges duplicates and invalid payloads, and reports infrastructure failures for retry', async () => {
    const body = JSON.stringify({ type: 'AUTHORIZATION', source: 'processor', sourceEventId: 'auth-L', accountId: 'acct_L', authId: 'AL', amountCents: 500, mcc: '5411', authorizedAt: '2026-12-01T16:55:00Z' });
    const ok = await handlePaymentEvent(
      {
        Records: [
          { messageId: 'm1', body },
          { messageId: 'm2', body },
          { messageId: 'm3', body: '{not json' },
        ],
      },
      container,
    );

    expect(ok.batchItemFailures).toEqual([]);
    expect((await services.reads.listDeliveries('acct_L')).map((d) => d.result).sort()).toEqual(['ACCEPTED', 'DUPLICATE']);

    const broken = { ...container, ingest: { ingest: () => Promise.reject(new Error('db down')) } } as unknown as Container;
    const failed = await handlePaymentEvent({ Records: [{ messageId: 'm4', body }] }, broken);

    expect(failed.batchItemFailures).toEqual([{ itemIdentifier: 'm4' }]);
  });
});
