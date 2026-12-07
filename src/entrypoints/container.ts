// Wires the services to the database. The only place that knows about both.
import { readFileSync } from 'fs';

import { ExplanationService } from '../application/explanation-service';
import { IngestService } from '../application/ingest-service';
import { PlanService } from '../application/plan-service';
import { Expectation, ReconciliationService } from '../application/reconciliation-service';
import { SimulationService } from '../application/simulation-service';
import { Clock, ReadRepositories } from '../domain/ports';
import { MongoStore } from '../infrastructure/mongo/mongo-store';

export interface Container {
  reads: ReadRepositories;
  ingest: IngestService;
  plans: PlanService;
  explanation: ExplanationService;
  reconciliation: ReconciliationService;
  simulation: SimulationService;
  clock: Clock;
  /** Dev only: lets internal mutations take an effectiveAt (for scripted walkthroughs). */
  allowBackdating: boolean;
  expectationFor(accountId: string): { expectation: Expectation | null; source: string };
  close(): Promise<void>;
}

export const systemClock: Clock = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

interface ExpectationFile {
  cases?: {
    accountId: string;
    expected: {
      purchases: Record<string, number>;
      reconciliation?: { expectedPurchases: Record<string, number> };
    };
  }[];
}

/** Independent expectations (hand-written) keyed by account. In production this is a finance-owned source. */
function loadExpectations(path: string | undefined): Map<string, Expectation> {
  const map = new Map<string, Expectation>();

  if (!path) {
    return map;
  }

  const file = JSON.parse(readFileSync(path, 'utf8')) as ExpectationFile;

  for (const c of file.cases ?? []) {
    map.set(c.accountId, { purchases: c.expected.reconciliation?.expectedPurchases ?? c.expected.purchases });
  }

  return map;
}

/** Composition root: the only place that knows both the application layer and the adapters. */
export async function createContainer(env: NodeJS.ProcessEnv = process.env): Promise<Container> {
  const uri = env.MONGO_URI ?? 'mongodb://localhost:27017/?replicaSet=rs0&directConnection=true';
  const store = await MongoStore.connect(uri, env.MONGO_DB ?? 'cashback');
  const clock = systemClock;
  const expectations = loadExpectations(env.EXPECTATIONS_PATH);

  return {
    reads: store,
    ingest: new IngestService(store, store, clock, 'PURCHASE_TIME'),
    plans: new PlanService(store, store, clock),
    explanation: new ExplanationService(store),
    reconciliation: new ReconciliationService(store),
    simulation: new SimulationService(store, 'PURCHASE_TIME'),
    clock,
    allowBackdating: env.ALLOW_BACKDATED_INTERNAL_EVENTS === 'true',
    expectationFor: (accountId): { expectation: Expectation | null; source: string } => {
      const expectation = expectations.get(accountId) ?? null;

      return { expectation, source: expectation ? `file:${env.EXPECTATIONS_PATH}` : 'none' };
    },
    close: (): Promise<void> => store.close(),
  };
}
