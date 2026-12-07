// In-memory storage with the same behaviour as the MongoDB store. Used by the demo, the cases and fast tests.
import { PlanVersion } from '../../domain/plans';
import {
  ConcurrencyError,
  DeliveryRecord,
  PlanRepository,
  ReadRepositories,
  RecordedJournalEntry,
  StoredEvent,
  TransactionRepositories,
  UnitOfWork,
} from '../../domain/ports';
import { AccountState } from '../../domain/state';

interface Data {
  events: Map<string, StoredEvent>;
  states: Map<string, AccountState>;
  journal: RecordedJournalEntry[];
  deliveries: DeliveryRecord[];
  plans: Map<string, { plan: PlanVersion; publishedAt: string }>;
}

const clone = <T>(value: T): T => structuredClone(value);

/**
 * In-memory adapter with the same contract as the MongoDB adapter: serialized transactions,
 * copy-on-write commit, unique event keys, optimistic state saves. Used for fast tests and the CLI.
 */
export class MemoryStore implements ReadRepositories, UnitOfWork, PlanRepository {
  private data: Data = {
    events: new Map(),
    states: new Map(),
    journal: [],
    deliveries: [],
    plans: new Map(),
  };
  private queue: Promise<unknown> = Promise.resolve();

  async run<T>(fn: (tx: TransactionRepositories) => Promise<T>): Promise<T> {
    const execute = async (): Promise<T> => {
      const draft: Data = {
        events: new Map(this.data.events),
        states: new Map(this.data.states),
        journal: [...this.data.journal],
        deliveries: [...this.data.deliveries],
        plans: this.data.plans,
      };
      const tx: TransactionRepositories = {
        getEvent: async (key) => clone(draft.events.get(key) ?? null),
        getState: async (accountId) => clone(draft.states.get(accountId) ?? null),
        insertEvent: async (event) => {
          if (draft.events.has(event.eventKey)) {
            throw new ConcurrencyError(`duplicate event key ${event.eventKey}`);
          }

          draft.events.set(event.eventKey, clone(event));
        },
        saveState: async (state, expectedSeq) => {
          const current = draft.states.get(state.accountId)?.seq ?? 0;

          if (current !== expectedSeq) {
            throw new ConcurrencyError(
              `state for ${state.accountId} is at seq ${current}, expected ${expectedSeq}`,
            );
          }

          draft.states.set(state.accountId, clone(state));
        },
        insertJournal: async (entries) => {
          const ids = new Set(draft.journal.map((e) => e.entryId));

          for (const entry of entries) {
            if (ids.has(entry.entryId)) {
              throw new ConcurrencyError(`duplicate entry ${entry.entryId}`);
            }

            draft.journal.push(clone(entry));
          }
        },
        insertDelivery: async (delivery) => {
          draft.deliveries.push(clone(delivery));
        },
      };
      const result = await fn(tx);

      this.data = draft;

      return result;
    };
    const next = this.queue.then(execute, execute);

    this.queue = next.catch(() => undefined);

    return next;
  }

  async getState(accountId: string): Promise<AccountState | null> {
    return clone(this.data.states.get(accountId) ?? null);
  }

  async listEvents(accountId: string): Promise<StoredEvent[]> {
    return clone(
      [...this.data.events.values()].filter((e) => e.accountId === accountId).sort((a, b) => a.seq - b.seq),
    );
  }

  async getEvent(eventKey: string): Promise<StoredEvent | null> {
    return clone(this.data.events.get(eventKey) ?? null);
  }

  async listJournal(accountId: string): Promise<RecordedJournalEntry[]> {
    return clone(this.data.journal.filter((e) => e.accountId === accountId));
  }

  async listDeliveries(accountId: string): Promise<DeliveryRecord[]> {
    return clone(this.data.deliveries.filter((d) => d.accountId === accountId));
  }

  async listPlanVersions(): Promise<PlanVersion[]> {
    return clone([...this.data.plans.values()].map((p) => p.plan));
  }

  async listAccountIds(): Promise<string[]> {
    return [...this.data.states.keys()].sort();
  }

  async getPlanVersion(id: string): Promise<PlanVersion | null> {
    return clone(this.data.plans.get(id)?.plan ?? null);
  }

  async insertPlanVersion(plan: PlanVersion, publishedAt: string): Promise<void> {
    if (this.data.plans.has(plan.id)) {
      throw new ConcurrencyError(`plan version ${plan.id} already exists`);
    }

    this.data.plans.set(plan.id, { plan: clone(plan), publishedAt });
  }

  /** Stable fingerprint of everything stored; used to prove read-only operations write nothing. */
  fingerprint(): string {
    return JSON.stringify({
      events: [...this.data.events.entries()].sort(),
      states: [...this.data.states.entries()].sort(),
      journal: this.data.journal,
      deliveries: this.data.deliveries,
    });
  }
}
