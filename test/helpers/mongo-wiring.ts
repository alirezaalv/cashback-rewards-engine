import { randomUUID } from 'crypto';

import { ExplanationService } from '../../src/application/explanation-service';
import { FaultInjector, IngestService } from '../../src/application/ingest-service';
import { PlanService } from '../../src/application/plan-service';
import { ReconciliationService } from '../../src/application/reconciliation-service';
import { SimulationService } from '../../src/application/simulation-service';
import { Clock } from '../../src/domain/ports';
import { MongoStore } from '../../src/infrastructure/mongo/mongo-store';

export const tickingClock = (startIso = '2026-12-31T00:00:00Z'): Clock => {
  let ms = Date.parse(startIso);

  return () => {
    ms += 1;

    return new Date(ms).toISOString();
  };
};

export interface MongoServices {
  store: MongoStore;
  ingest: IngestService;
  plans: PlanService;
  reads: MongoStore;
  reconciliation: ReconciliationService;
  simulation: SimulationService;
  explanation: ExplanationService;
}

export async function mongoServices(options: { faultInjector?: FaultInjector; clock?: Clock } = {}): Promise<MongoServices> {
  const uri = process.env.MONGO_URI;

  if (!uri) {
    throw new Error('MONGO_URI is not set (jest globalSetup starts an in-memory replica set)');
  }

  const store = await MongoStore.connect(uri, `test_${randomUUID().slice(0, 8)}`);
  const clock = options.clock ?? tickingClock();

  return {
    store,
    ingest: new IngestService(store, store, clock, 'PURCHASE_TIME', options.faultInjector),
    plans: new PlanService(store, store, clock),
    reads: store,
    reconciliation: new ReconciliationService(store),
    simulation: new SimulationService(store),
    explanation: new ExplanationService(store),
  };
}
