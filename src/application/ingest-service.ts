// Takes one incoming event and saves its result in one database transaction:
// duplicate check, engine calculation, journal entries and the new balance.
import { randomUUID } from 'crypto';

import { ZodError } from 'zod';

import { applyEvent } from '../domain/engine';
import { eventKeyOf, parseEvent, payloadHashOf } from '../domain/events';
import { PlanVersion } from '../domain/plans';
import {
  Clock,
  DeliveryResult,
  ReadRepositories,
  RecordedJournalEntry,
  StoredEvent,
  UnitOfWork,
} from '../domain/ports';
import { emptyState, JournalEntry, Outcome, Policy } from '../domain/state';
import { isBalanced } from '../domain/journal';

export interface IngestResult {
  eventKey: string | null;
  delivery: DeliveryResult;
  detail?: string;
  outcome?: Outcome;
  entries: JournalEntry[];
  seq?: number;
}

export interface IngestOptions {
  deliveredAt?: string;
}

/** Test hook: lets integration tests crash the transaction after the journal write. */
export type FaultInjector = (stage: 'after_journal_insert') => void;

/**
 * One delivery = one atomic unit: delivery log + idempotency check + event + journal entries + account
 * state all commit together, or none of them do. A retry after a crash therefore cannot award twice.
 */
export class IngestService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly reads: ReadRepositories,
    private readonly clock: Clock,
    private readonly policy: Policy = 'PURCHASE_TIME',
    private readonly faultInjector?: FaultInjector,
  ) {}

  async ingest(raw: unknown, options: IngestOptions = {}): Promise<IngestResult> {
    const receivedAt = this.clock();
    const deliveredAt = options.deliveredAt ?? receivedAt;
    let event;

    try {
      event = parseEvent(raw);
    } catch (error) {
      const detail =
        error instanceof ZodError
          ? error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
          : String(error);

      await this.uow.run(async (tx) => {
        await tx.insertDelivery({
          deliveryId: randomUUID(),
          eventKey: null,
          accountId:
            typeof raw === 'object' && raw && 'accountId' in raw
              ? String((raw as { accountId: unknown }).accountId)
              : null,
          payloadHash: null,
          result: 'INVALID',
          detail,
          deliveredAt,
          receivedAt,
        });
      });

      return { eventKey: null, delivery: 'INVALID', detail, entries: [] };
    }

    const eventKey = eventKeyOf(event);
    const payloadHash = payloadHashOf(event);
    const planVersions = await this.reads.listPlanVersions();

    return this.uow.run(async (tx) => {
      const deliveryId = randomUUID();
      const existing = await tx.getEvent(eventKey);

      if (existing) {
        const result: DeliveryResult =
          existing.payloadHash === payloadHash ? 'DUPLICATE' : 'PAYLOAD_CONFLICT';
        const detail =
          result === 'DUPLICATE'
            ? `already processed at seq ${existing.seq}`
            : `same key as seq ${existing.seq} but a different payload; original kept, this delivery ignored`;

        await tx.insertDelivery({
          deliveryId,
          eventKey,
          accountId: event.accountId,
          payloadHash,
          result,
          detail,
          deliveredAt,
          receivedAt,
        });

        return {
          eventKey,
          delivery: result,
          detail,
          outcome: existing.outcome,
          entries: [],
          seq: existing.seq,
        };
      }

      const previous = (await tx.getState(event.accountId)) ?? emptyState(event.accountId);
      const { state, entries, outcome } = applyEvent(previous, event, {
        planVersions: planVersions as PlanVersion[],
        policy: this.policy,
      });

      for (const entry of entries) {
        if (!isBalanced(entry.lines)) {
          throw new Error(`unbalanced journal entry ${entry.entryId}`);
        }
      }

      const stored: StoredEvent = {
        eventKey,
        accountId: event.accountId,
        seq: state.seq,
        payloadHash,
        event,
        outcome,
        receivedAt,
      };
      const recorded: RecordedJournalEntry[] = entries.map((entry, position) => ({
        ...entry,
        position,
        recordedAt: receivedAt,
      }));

      await tx.insertDelivery({
        deliveryId,
        eventKey,
        accountId: event.accountId,
        payloadHash,
        result: 'ACCEPTED',
        deliveredAt,
        receivedAt,
      });
      await tx.insertEvent(stored);
      await tx.insertJournal(recorded);
      this.faultInjector?.('after_journal_insert');
      await tx.saveState(state, previous.seq);

      return { eventKey, delivery: 'ACCEPTED', outcome, entries, seq: state.seq };
    });
  }
}
