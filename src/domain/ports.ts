// The storage interface the application needs. MongoDB and the in-memory store both implement it.
import { PaymentEvent } from './events';
import { PlanVersion } from './plans';
import { AccountState, JournalEntry, Outcome } from './state';

export interface StoredEvent {
  eventKey: string;
  accountId: string;
  seq: number;
  payloadHash: string;
  event: PaymentEvent;
  outcome: Outcome;
  receivedAt: string;
}

export type DeliveryResult = 'ACCEPTED' | 'DUPLICATE' | 'PAYLOAD_CONFLICT' | 'INVALID';

export interface DeliveryRecord {
  deliveryId: string;
  eventKey: string | null;
  accountId: string | null;
  payloadHash: string | null;
  result: DeliveryResult;
  detail?: string;
  deliveredAt: string;
  receivedAt: string;
}

export interface RecordedJournalEntry extends JournalEntry {
  /** Order of the entry within its seq, as the engine produced it. */
  position: number;
  recordedAt: string;
}

/** Read-only view. Simulation, explanation and reconciliation only ever receive this. */
export interface ReadRepositories {
  getState(accountId: string): Promise<AccountState | null>;
  listEvents(accountId: string): Promise<StoredEvent[]>;
  getEvent(eventKey: string): Promise<StoredEvent | null>;
  listJournal(accountId: string): Promise<RecordedJournalEntry[]>;
  listDeliveries(accountId: string): Promise<DeliveryRecord[]>;
  listPlanVersions(): Promise<PlanVersion[]>;
  listAccountIds(): Promise<string[]>;
}

/** Writes allowed inside one ingest transaction. */
export interface TransactionRepositories {
  getEvent(eventKey: string): Promise<StoredEvent | null>;
  getState(accountId: string): Promise<AccountState | null>;
  insertEvent(event: StoredEvent): Promise<void>;
  /** Optimistic: fails with ConcurrencyError unless the stored state is at expectedSeq. */
  saveState(state: AccountState, expectedSeq: number): Promise<void>;
  insertJournal(entries: RecordedJournalEntry[]): Promise<void>;
  insertDelivery(delivery: DeliveryRecord): Promise<void>;
}

export interface UnitOfWork {
  /** Runs fn atomically; retries on transient conflicts. All writes commit together or not at all. */
  run<T>(fn: (tx: TransactionRepositories) => Promise<T>): Promise<T>;
}

export interface PlanRepository {
  getPlanVersion(id: string): Promise<PlanVersion | null>;
  insertPlanVersion(plan: PlanVersion, publishedAt: string): Promise<void>;
}

export class ConcurrencyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConcurrencyError';
  }
}

export type Clock = () => string;
