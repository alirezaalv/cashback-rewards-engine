// MongoDB storage. Each incoming event is saved in one transaction and retried if another event got there first.
import { ClientSession, Collection, Db, MongoClient, MongoServerError } from 'mongodb';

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

type WithId<T> = T & { _id: string };

const DUPLICATE_KEY = 11_000;
const MAX_ATTEMPTS = 20;

const strip = <T>(doc: (T & { _id?: unknown }) | null): T | null => {
  if (!doc) {
    return null;
  }

  const { _id, ...rest } = doc;

  return rest as unknown as T;
};

export interface MongoCollections {
  events: Collection<WithId<StoredEvent>>;
  states: Collection<WithId<AccountState>>;
  journal: Collection<WithId<RecordedJournalEntry>>;
  deliveries: Collection<WithId<DeliveryRecord>>;
  plans: Collection<WithId<{ plan: PlanVersion; publishedAt: string }>>;
}

/**
 * MongoDB adapter. Each ingest runs in one multi-document transaction (requires a replica set).
 * Concurrency control: the account state document is saved with an optimistic seq check, and the
 * events collection has a unique _id per idempotency key, so two deliveries racing for the same
 * account (or the same event) cannot both commit. Losers retry and see the winner's result.
 */
export class MongoStore implements ReadRepositories, UnitOfWork, PlanRepository {
  readonly collections: MongoCollections;

  constructor(
    private readonly client: MongoClient,
    db: Db,
  ) {
    this.collections = {
      events: db.collection('events'),
      states: db.collection('account_states'),
      journal: db.collection('journal_entries'),
      deliveries: db.collection('deliveries'),
      plans: db.collection('plan_versions'),
    };
  }

  static async connect(uri: string, dbName: string): Promise<MongoStore> {
    // ignoreUndefined keeps optional fields absent instead of null, so replays compare equal.
    const client = await MongoClient.connect(uri, {
      ignoreUndefined: true,
      serverSelectionTimeoutMS: 10_000,
    });
    const store = new MongoStore(client, client.db(dbName));

    await store.ensureIndexes();

    return store;
  }

  async ensureIndexes(): Promise<void> {
    await Promise.all([
      this.collections.events.createIndex({ accountId: 1, seq: 1 }, { unique: true }),
      this.collections.journal.createIndex({ accountId: 1, seq: 1, position: 1 }),
      this.collections.journal.createIndex({ accountId: 1, purchaseKey: 1 }),
      this.collections.deliveries.createIndex({ accountId: 1, receivedAt: 1 }),
      this.collections.deliveries.createIndex({ eventKey: 1 }),
    ]);
  }

  async close(): Promise<void> {
    await this.client.close();
  }

  async run<T>(fn: (tx: TransactionRepositories) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      const session = this.client.startSession();

      try {
        return await session.withTransaction(async () => fn(this.transactional(session)), {
          readConcern: { level: 'snapshot' },
          writeConcern: { w: 'majority' },
        });
      } catch (error) {
        const retryable =
          error instanceof ConcurrencyError ||
          (error instanceof MongoServerError &&
            (error.code === DUPLICATE_KEY || error.hasErrorLabel('TransientTransactionError')));

        if (!retryable || attempt >= MAX_ATTEMPTS) {
          throw error;
        }

        await new Promise((resolve) => setTimeout(resolve, Math.min(50, attempt * 5)));
      } finally {
        await session.endSession();
      }
    }
  }

  private transactional(session: ClientSession): TransactionRepositories {
    const { events, states, journal, deliveries } = this.collections;

    return {
      getEvent: async (eventKey) => strip<StoredEvent>(await events.findOne({ _id: eventKey }, { session })),
      getState: async (accountId) =>
        strip<AccountState>(await states.findOne({ _id: accountId }, { session })),
      insertEvent: async (event): Promise<void> => {
        await events.insertOne({ _id: event.eventKey, ...event }, { session });
      },
      saveState: async (state, expectedSeq): Promise<void> => {
        if (expectedSeq === 0) {
          await states.insertOne({ _id: state.accountId, ...state }, { session });

          return;
        }

        const result = await states.replaceOne(
          { _id: state.accountId, seq: expectedSeq },
          { ...state },
          { session },
        );

        if (result.matchedCount !== 1) {
          throw new ConcurrencyError(`account ${state.accountId} moved past seq ${expectedSeq}`);
        }
      },
      insertJournal: async (entries): Promise<void> => {
        if (entries.length > 0) {
          await journal.insertMany(
            entries.map((entry) => ({ _id: entry.entryId, ...entry })),
            { session },
          );
        }
      },
      insertDelivery: async (delivery): Promise<void> => {
        await deliveries.insertOne({ _id: delivery.deliveryId, ...delivery }, { session });
      },
    };
  }

  async getState(accountId: string): Promise<AccountState | null> {
    return strip<AccountState>(await this.collections.states.findOne({ _id: accountId }));
  }

  async listEvents(accountId: string): Promise<StoredEvent[]> {
    const docs = await this.collections.events.find({ accountId }).sort({ seq: 1 }).toArray();

    return docs.map((d) => strip<StoredEvent>(d) as StoredEvent);
  }

  async getEvent(eventKey: string): Promise<StoredEvent | null> {
    return strip<StoredEvent>(await this.collections.events.findOne({ _id: eventKey }));
  }

  async listJournal(accountId: string): Promise<RecordedJournalEntry[]> {
    const docs = await this.collections.journal.find({ accountId }).sort({ seq: 1, position: 1 }).toArray();

    return docs.map((d) => strip<RecordedJournalEntry>(d) as RecordedJournalEntry);
  }

  async listDeliveries(accountId: string): Promise<DeliveryRecord[]> {
    const docs = await this.collections.deliveries.find({ accountId }).sort({ receivedAt: 1 }).toArray();

    return docs.map((d) => strip<DeliveryRecord>(d) as DeliveryRecord);
  }

  async listPlanVersions(): Promise<PlanVersion[]> {
    const docs = await this.collections.plans.find({}).toArray();

    return docs.map((d) => d.plan);
  }

  async listAccountIds(): Promise<string[]> {
    const docs = await this.collections.states.find({}, { projection: { _id: 1 } }).toArray();

    return docs.map((d) => d._id).sort();
  }

  async getPlanVersion(id: string): Promise<PlanVersion | null> {
    return (await this.collections.plans.findOne({ _id: id }))?.plan ?? null;
  }

  async insertPlanVersion(plan: PlanVersion, publishedAt: string): Promise<void> {
    try {
      await this.collections.plans.insertOne({ _id: plan.id, plan, publishedAt });
    } catch (error) {
      if (error instanceof MongoServerError && error.code === DUPLICATE_KEY) {
        throw new ConcurrencyError(`plan version ${plan.id} already exists`);
      }

      throw error;
    }
  }

  /** Hash-free fingerprint of every collection, used to prove read-only operations write nothing. */
  async fingerprint(): Promise<string> {
    const dump = async (c: Collection<WithId<unknown>>): Promise<unknown[]> =>
      c.find({}).sort({ _id: 1 }).toArray();

    return JSON.stringify(
      await Promise.all([
        dump(this.collections.events as unknown as Collection<WithId<unknown>>),
        dump(this.collections.states as unknown as Collection<WithId<unknown>>),
        dump(this.collections.journal as unknown as Collection<WithId<unknown>>),
        dump(this.collections.deliveries as unknown as Collection<WithId<unknown>>),
      ]),
    );
  }
}
