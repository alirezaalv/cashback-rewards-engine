// GraphQL resolvers: each one calls a service and shapes the answer.
import { GraphQLError, GraphQLScalarType } from 'graphql';
import { DateTimeScalar } from 'graphql-date-scalars';

import { IngestResult } from '../../application/ingest-service';
import { PlanError } from '../../application/plan-service';
import { PolicyComparison } from '../../application/simulation-service';
import { formatCad } from '../../domain/money';
import { assignmentAt, PlanVersion } from '../../domain/plans';
import { DeliveryRecord } from '../../domain/ports';
import { JournalEntry, Policy } from '../../domain/state';
import { Container } from '../container';

type Resolved = Promise<unknown>;

export interface GraphQLContext {
  container: Container;
}

const toIso = (date: Date): string => date.toISOString().replace(/\.\d{3}Z$/, 'Z');

/** Neo's DateTime scalar, accepting ISO strings on output so domain objects can stay string-based. */
const DateTime = new GraphQLScalarType({
  name: 'DateTime',
  description: DateTimeScalar.description,
  serialize: (value): string => DateTimeScalar.serialize(typeof value === 'string' ? new Date(value) : value),
  parseValue: (value): string => toIso(DateTimeScalar.parseValue(value) as Date),
  parseLiteral: (ast, variables): string => toIso(DateTimeScalar.parseLiteral(ast, variables) as Date),
});

const money = (cents: number): { cents: number; formatted: string } => ({
  cents,
  formatted: formatCad(cents),
});

const entryView = (entry: JournalEntry): Record<string, unknown> => ({
  ...entry,
  amount: money(entry.amountCents),
  explanation: entry.calc.explanation,
  planVersionId: entry.calc.planVersionId ?? null,
});

const ingestView = (result: IngestResult): Record<string, unknown> => ({
  ...result,
  entries: result.entries.map((item) => entryView(item)),
});

const reviewView = (review: {
  reviewId: string;
  type: string;
  eventKey: string;
  detail: string;
  status?: string;
}): Record<string, unknown> => ({
  status: 'OPEN',
  ...review,
});

const deliveryView = (d: DeliveryRecord): Record<string, unknown> => ({
  eventKey: d.eventKey,
  result: d.result,
  deliveredAt: d.deliveredAt,
  detail: d.detail,
});

const compact = <T extends Record<string, unknown>>(input: T): Partial<T> =>
  Object.fromEntries(Object.entries(input).filter(([, v]) => v !== null && v !== undefined)) as Partial<T>;

function internalTime(container: Container, requested: unknown): string {
  if (requested && !container.allowBackdating) {
    throw new GraphQLError('effectiveAt is set by the server; backdating is only enabled in development', {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }

  return typeof requested === 'string' ? requested : container.clock();
}

export const resolvers = {
  DateTime,

  Query: {
    purchaseExplanation: async (
      _: unknown,
      args: { accountId: string; purchaseKey: string },
      { container }: GraphQLContext,
    ): Resolved => {
      const explanation = await container.explanation.explain(args.accountId, args.purchaseKey);

      if (!explanation) {
        return null;
      }

      return {
        ...explanation,
        net: money(explanation.netCents),
        purchase: explanation.purchase
          ? {
              ...explanation.purchase,
              posted: money(explanation.purchase.postedCents),
              authEstimate:
                explanation.purchase.authEstimateCents === null
                  ? null
                  : money(explanation.purchase.authEstimateCents),
            }
          : null,
        entries: explanation.entries.map((e) => ({ ...e, amount: money(e.amountCents) })),
      };
    },

    account: async (_: unknown, args: { accountId: string }, { container }: GraphQLContext): Resolved => {
      const [state, journal] = await Promise.all([
        container.reads.getState(args.accountId),
        container.reads.listJournal(args.accountId),
      ]);

      if (!state) {
        return null;
      }

      return {
        accountId: state.accountId,
        balance: money(state.walletCents),
        currentPlanCode: assignmentAt(state.assignments, container.clock())?.planCode ?? null,
        assignments: state.assignments,
        reviews: state.reviews.map((item) => reviewView(item)),
        pendingEventKeys: state.pending.map((p) => p.eventKey),
        journal: journal.map((item) => entryView(item)),
      };
    },

    accountTimeline: async (
      _: unknown,
      args: { accountId: string },
      { container }: GraphQLContext,
    ): Resolved =>
      (await container.reads.listEvents(args.accountId)).map((stored) => ({
        seq: stored.seq,
        eventKey: stored.eventKey,
        type: stored.event.type,
        receivedAt: stored.receivedAt,
        outcome: stored.outcome,
        payload: JSON.stringify(stored.event),
      })),

    reconciliation: async (
      _: unknown,
      args: { accountId: string; expected?: { purchaseKey: string; expectedCents: number }[] | null },
      { container }: GraphQLContext,
    ): Resolved => {
      const configured = container.expectationFor(args.accountId);
      const expectation = args.expected
        ? { purchases: Object.fromEntries(args.expected.map((e) => [e.purchaseKey, e.expectedCents])) }
        : configured.expectation;
      const report = await container.reconciliation.reconcile(args.accountId, expectation);

      return {
        ...report,
        recorded: money(report.recordedWalletCents),
        expectationSource: args.expected ? 'argument' : configured.source,
        checks: {
          ...report.checks,
          pendingEventKeys: report.checks.pending.map((p) => p.eventKey),
          openReviews: report.checks.openReviews.map((item) => reviewView(item)),
          payloadConflicts: report.checks.payloadConflicts.map((item) => deliveryView(item)),
          invalidDeliveries: report.checks.invalidDeliveries.map((item) => deliveryView(item)),
        },
      };
    },

    simulatePolicy: async (
      _: unknown,
      args: { accountId: string; policy: Policy },
      { container }: GraphQLContext,
    ): Resolved => {
      const comparison: PolicyComparison = await container.simulation.compare(args.accountId, args.policy);

      return {
        ...comparison,
        actual: money(comparison.actualWalletCents),
        simulated: money(comparison.simulatedWalletCents),
        difference: money(comparison.differenceCents),
        persisted: false,
      };
    },

    replayCheck: async (_: unknown, args: { accountId: string }, { container }: GraphQLContext): Resolved =>
      container.simulation.verifyReplay(args.accountId),

    planVersions: async (_: unknown, __: unknown, { container }: GraphQLContext): Resolved =>
      container.plans.list(),
  },

  Mutation: {
    ingestPaymentEvent: async (
      _: unknown,
      args: { event: Record<string, unknown> },
      { container }: GraphQLContext,
    ): Resolved => {
      const { deliveredAt, ...event } = compact(args.event);

      return ingestView(
        await container.ingest.ingest(event, { deliveredAt: deliveredAt as string | undefined }),
      );
    },

    enroll: async (
      _: unknown,
      args: { accountId: string; planCode: string; idempotencyKey: string; effectiveAt?: string },
      { container }: GraphQLContext,
    ): Resolved =>
      ingestView(
        await container.ingest.ingest({
          type: 'ENROLL',
          source: 'app',
          sourceEventId: args.idempotencyKey,
          accountId: args.accountId,
          planCode: args.planCode,
          effectiveAt: internalTime(container, args.effectiveAt),
        }),
      ),

    switchPlan: async (
      _: unknown,
      args: { accountId: string; planCode: string; idempotencyKey: string; effectiveAt?: string },
      { container }: GraphQLContext,
    ): Resolved =>
      ingestView(
        await container.ingest.ingest({
          type: 'SWITCH_PLAN',
          source: 'app',
          sourceEventId: args.idempotencyKey,
          accountId: args.accountId,
          planCode: args.planCode,
          effectiveAt: internalTime(container, args.effectiveAt),
        }),
      ),

    redeem: async (
      _: unknown,
      args: { accountId: string; amountCents: number; idempotencyKey: string },
      { container }: GraphQLContext,
    ): Resolved =>
      ingestView(
        await container.ingest.ingest({
          type: 'REDEMPTION',
          source: 'app',
          sourceEventId: args.idempotencyKey,
          accountId: args.accountId,
          amountCents: args.amountCents,
          at: container.clock(),
        }),
      ),

    resolveReview: async (
      _: unknown,
      args: {
        accountId: string;
        reviewId: string;
        decision: 'APPLY' | 'DISMISS' | 'LINK';
        decidedBy: string;
        idempotencyKey: string;
        linkClearingId?: string | null;
        manualPurchaseAt?: string | null;
      },
      { container }: GraphQLContext,
    ): Resolved =>
      ingestView(
        await container.ingest.ingest(
          compact({
            type: 'REVIEW_DECISION',
            source: 'ops',
            sourceEventId: args.idempotencyKey,
            accountId: args.accountId,
            reviewId: args.reviewId,
            decision: args.decision,
            decidedBy: args.decidedBy,
            linkClearingId: args.linkClearingId,
            manualPurchaseAt: args.manualPurchaseAt,
            at: container.clock(),
          }),
        ),
      ),

    postCorrection: async (
      _: unknown,
      args: {
        accountId: string;
        amountCents: number;
        reason: string;
        approvedBy: string;
        idempotencyKey: string;
        purchaseKey?: string | null;
        references?: string[] | null;
      },
      { container }: GraphQLContext,
    ): Resolved =>
      ingestView(
        await container.ingest.ingest(
          compact({
            type: 'CORRECTION',
            source: 'ops',
            sourceEventId: args.idempotencyKey,
            accountId: args.accountId,
            amountCents: args.amountCents,
            reason: args.reason,
            approvedBy: args.approvedBy,
            purchaseKey: args.purchaseKey,
            references: args.references ?? [],
            at: container.clock(),
          }),
        ),
      ),

    publishPlanVersion: async (
      _: unknown,
      args: { input: PlanVersion },
      { container }: GraphQLContext,
    ): Resolved => {
      try {
        return (await container.plans.publish(args.input)).plan;
      } catch (error) {
        if (error instanceof PlanError) {
          throw new GraphQLError(error.message, { extensions: { code: error.code } });
        }

        throw error;
      }
    },
  },
};
