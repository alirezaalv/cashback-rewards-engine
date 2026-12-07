/**
 * The whole project in one terminal run:  npm run demo
 * Uses the in-memory store, so there is nothing to install or start.
 * Every number printed comes from the engine; none is typed in here.
 */
import path from 'path';

import { ExplanationService } from '../src/application/explanation-service';
import { IngestService } from '../src/application/ingest-service';
import { PlanService } from '../src/application/plan-service';
import { ReconciliationService } from '../src/application/reconciliation-service';
import { CaseDefinition, CaseFile, loadCases, runCase } from './case-runner';
import { SimulationService } from '../src/application/simulation-service';
import { formatBps, formatCad } from '../src/domain/money';
import { PlanVersion, ruleFor } from '../src/domain/plans';
import { MemoryStore } from '../src/infrastructure/memory/memory-store';

const clock = (): string => '2026-12-31T00:00:00Z';

interface Services {
  ingest: IngestService;
  plans: PlanService;
  reads: MemoryStore;
  reconciliation: ReconciliationService;
  simulation: SimulationService;
  explanation: ExplanationService;
}

function newServices(): Services {
  const store = new MemoryStore();

  return {
    ingest: new IngestService(store, store, clock),
    plans: new PlanService(store, store, clock),
    reads: store,
    reconciliation: new ReconciliationService(store),
    simulation: new SimulationService(store),
    explanation: new ExplanationService(store),
  };
}

function findCase(caseFile: CaseFile, id: string): CaseDefinition {
  const found = caseFile.cases.find((c) => c.id === id);

  if (!found) {
    throw new Error(`case ${id} is missing from cases/cases.json`);
  }

  return found;
}

function heading(text: string): void {
  console.log(`\n${text}\n${'-'.repeat(text.length)}`);
}

function signed(cents: number): string {
  return cents > 0 ? `+${formatCad(cents)}` : formatCad(cents);
}

/** Engine results in plain words. */
const PLAIN: Record<string, string> = {
  RECORDED: 'noted',
  APPLIED: 'cashback changed',
  DUPLICATE: 'ignored, already received',
};

/** A plan by its name and its grocery rate, for example "Grocery Category Plan (4.00% on groceries)". */
function planLabel(plans: readonly PlanVersion[], planCode: unknown): string {
  const plan = plans.find((p) => p.planCode === planCode);
  const rule = plan ? ruleFor(plan, 'grocery') : undefined;

  return plan && rule ? `${plan.name} (${formatBps(rule.rateBps)} on groceries)` : String(planCode);
}

/** Plain-language label for one incoming event. */
function describe(delivery: Record<string, unknown>, repeat: boolean, plans: readonly PlanVersion[]): string {
  const amount = formatCad(Number(delivery.billingAmountCents ?? delivery.amountCents ?? 0));

  if (repeat) {
    return 'The same refund is delivered again';
  }

  switch (delivery.type) {
    case 'ENROLL': {
      return `Enrols on ${planLabel(plans, delivery.planCode)}`;
    }

    case 'AUTHORIZATION': {
      return `Card authorized for ${amount} at a grocer`;
    }

    case 'SWITCH_PLAN': {
      return `Switches to ${planLabel(plans, delivery.planCode)}`;
    }

    case 'CLEARING': {
      return `Purchase posts at ${amount}`;
    }

    case 'REFUND': {
      return `Refund of ${amount} on that purchase`;
    }

    default: {
      return String(delivery.type);
    }
  }
}

async function main(): Promise<void> {
  const caseFile = loadCases(path.resolve('cases/cases.json'));

  console.log('Cashback rewards engine: demo on synthetic data');

  // 1. The headline story, one event at a time.
  const story = findCase(caseFile, 'S01');
  const s01 = newServices();

  await s01.plans.seed(caseFile.planVersions);
  heading('1. The question: why did this customer earn $1.88?');

  const plans = await s01.plans.list();

  const seen = new Set<string>();
  let balance = 0;

  for (const [index, delivery] of story.deliveries.entries()) {
    const id = String(delivery.sourceEventId);
    const result = await s01.ingest.ingest(delivery, {
      deliveredAt: typeof delivery.deliveredAt === 'string' ? delivery.deliveredAt : undefined,
    });
    const change = result.entries.map((entry) => entry.amountCents).reduce((sum, cents) => sum + cents, 0);
    const status = result.delivery === 'ACCEPTED' ? (result.outcome?.status ?? '') : result.delivery;

    balance += change;
    console.log(
      `  ${index + 1}  ${describe(delivery, seen.has(id), plans).padEnd(54)} ${(PLAIN[status] ?? status).padEnd(26)} ${(change === 0 ? '' : signed(change)).padStart(7)}   balance ${formatCad(balance)}`,
    );
    seen.add(id);
  }

  // 2. The stored explanation (read from the journal, not recalculated).
  const explanation = await s01.explanation.explain(story.accountId, 'C1');

  heading('2. The answer, as the API explains it');

  for (const sentence of (explanation?.summary ?? 'no explanation found').split(/(?<=\.) (?=[\dA-Z])/)) {
    console.log(`  ${sentence}`);
  }

  // 3. The same events under the other timing rule. Nothing is written.
  const comparison = await s01.simulation.compare(story.accountId, 'POSTING_TIME');

  heading('3. The decision: which moment picks the plan?');
  console.log(`  Plan at purchase time (what the engine does)   ${formatCad(comparison.actualWalletCents)}`);
  console.log(
    `  Plan at posting time (simulated, not saved)    ${formatCad(comparison.simulatedWalletCents)}`,
  );
  console.log(
    `  Difference on this one purchase                ${formatCad(Math.abs(comparison.differenceCents))}`,
  );
  console.log("  Neo's public documents do not say which applies. See docs/decisions.md (DR-01).");

  // 4. Reconciliation against an expectation the engine did not compute.
  const legacy = findCase(caseFile, 'S13');
  const s13 = newServices();

  await s13.plans.seed(caseFile.planVersions);

  for (const delivery of legacy.deliveries) {
    await s13.ingest.ingest(delivery);
  }

  const expected = legacy.expected as { reconciliation?: { expectedPurchases: Record<string, number> } };
  const report = await s13.reconciliation.reconcile(legacy.accountId, {
    purchases: expected.reconciliation?.expectedPurchases ?? {},
  });

  heading('4. Catching a mistake: a history migrated from an old system');

  for (const row of report.rows) {
    const direction = row.differenceCents > 0 ? 'over-credited' : 'under-credited';

    console.log(
      `  Purchase ${row.purchaseKey}: recorded ${formatCad(row.recordedCents)}, should be ${
        row.expectedCents === null ? 'nothing' : formatCad(row.expectedCents)
      }: ${direction} by ${formatCad(Math.abs(row.differenceCents))}`,
    );
  }

  console.log('  The old system priced the refund at 1% instead of 4%. The expected side is hand-written,');
  console.log('  so an engine bug cannot make both sides agree.');

  // 5. Every case, each on its own fresh store.
  heading('5. All 14 cases against results worked out by hand');

  let passed = 0;

  for (const testCase of caseFile.cases) {
    const services = newServices();
    const result = await runCase(caseFile, testCase, services);

    passed += result.passed ? 1 : 0;
    console.log(
      `  ${result.passed ? 'PASS' : 'FAIL'}  ${testCase.id}  ${formatCad(result.actual.walletCents).padStart(8)}  ${testCase.title}`,
    );
  }

  console.log(`\n${passed}/${caseFile.cases.length} cases match. Details for each: cases/`);
  process.exit(passed === caseFile.cases.length ? 0 : 1);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
