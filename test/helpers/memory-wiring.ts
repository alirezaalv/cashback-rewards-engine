import { IngestService } from '../../src/application/ingest-service';
import { PlanService } from '../../src/application/plan-service';
import { ReconciliationService } from '../../src/application/reconciliation-service';
import { SimulationService } from '../../src/application/simulation-service';
import { ExplanationService } from '../../src/application/explanation-service';
import { MemoryStore } from '../../src/infrastructure/memory/memory-store';
import { Clock } from '../../src/domain/ports';

export const fixedClock =
  (iso = '2026-12-31T00:00:00Z'): Clock =>
  () =>
    iso;

export interface MemoryServices {
  store: MemoryStore;
  ingest: IngestService;
  plans: PlanService;
  reads: MemoryStore;
  reconciliation: ReconciliationService;
  simulation: SimulationService;
  explanation: ExplanationService;
}

export function memoryServices(clock: Clock = fixedClock()): MemoryServices {
  const store = new MemoryStore();

  return {
    store,
    ingest: new IngestService(store, store, clock),
    plans: new PlanService(store, store, clock),
    reads: store,
    reconciliation: new ReconciliationService(store),
    simulation: new SimulationService(store),
    explanation: new ExplanationService(store),
  };
}
