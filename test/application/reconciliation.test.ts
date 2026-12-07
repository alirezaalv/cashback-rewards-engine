import path from 'path';

import { loadCases } from '../../scripts/case-runner';
import { memoryServices } from '../helpers/memory-wiring';

const caseFile = loadCases(path.join(__dirname, '../../cases/cases.json'));

async function loaded(ids: string[]): Promise<ReturnType<typeof memoryServices>> {
  const services = memoryServices();

  await services.plans.seed(caseFile.planVersions);

  for (const testCase of caseFile.cases.filter((c) => ids.includes(c.id))) {
    // Event keys are global (source:type:sourceEventId), so cases sharing a store need distinct ids.
    for (const delivery of testCase.deliveries) {
      await services.ingest.ingest({ ...delivery, sourceEventId: `${testCase.id}-${String(delivery.sourceEventId)}` });
    }
  }

  return services;
}

describe('control totals vs an independent settlement file', () => {
  it('matches daily posted totals per source and flags a missing clearing', async () => {
    const { reconciliation } = await loaded(['S01', 'S02']);
    const rows = await reconciliation.controlTotals([
      { date: '2026-12-02', source: 'processor', count: 1, totalCents: 7200 },
      { date: '2026-12-04', source: 'processor', count: 1, totalCents: 95_000 },
      { date: '2026-12-06', source: 'processor', count: 2, totalCents: 15_000 },
    ]);

    expect(rows.map((r) => [r.date, r.status, r.differenceCents])).toEqual([
      ['2026-12-02', 'MATCHED', 0],
      ['2026-12-04', 'MATCHED', 0],
      ['2026-12-06', 'MISMATCH', -5000],
    ]);
  });

  it('reports recorded days the settlement file does not have', async () => {
    const { reconciliation } = await loaded(['S01']);
    const rows = await reconciliation.controlTotals([]);

    expect(rows).toEqual([expect.objectContaining({ date: '2026-12-02', recordedTotalCents: 7200, status: 'MISMATCH' })]);
  });
});

describe('reconciliation report', () => {
  it('flags missing and unexpected purchases against the expectation', async () => {
    const { reconciliation } = await loaded(['S01']);
    const report = await reconciliation.reconcile('acct_S01', { purchases: { C1: 188, C9: 50 } });

    expect(report.rows.map((r) => [r.purchaseKey, r.status, r.differenceCents])).toEqual([
      ['C1', 'MATCHED', 0],
      ['C9', 'MISSING', -50],
    ]);

    const unexpected = await reconciliation.reconcile('acct_S01', { purchases: {} });

    expect(unexpected.rows[0]).toMatchObject({ purchaseKey: 'C1', status: 'UNEXPECTED', differenceCents: 188 });
  });

  it('lists pending items and open reviews', async () => {
    const services = await loaded(['S08', 'S11']);
    const s08 = await services.reconciliation.reconcile('acct_S08', null);

    expect(s08.checks.openReviews.map((r) => r.type)).toEqual(['missing_purchase_time']);
    expect(s08.checks.clearingsWithoutEarn).toEqual([]);
  });
});

describe('explanation', () => {
  it('includes order-level adjustments that reference a clearing', async () => {
    const { explanation } = await loaded(['S07']);
    const c1 = await explanation.explain('acct_S07', 'C1');

    expect(c1?.netCents).toBe(480);
    expect(c1?.entries.map((e) => e.kind)).toEqual(['EARN', 'REVERSAL']);
    expect(c1?.summary).toContain('order-level adjustment');
    expect(await explanation.explain('acct_S07', 'NOPE')).toBeNull();
  });
});

describe('idempotency scope', () => {
  it('treats a reused processor event id on another account as a conflict, not a new event', async () => {
    const services = memoryServices();

    await services.plans.seed(caseFile.planVersions);

    const s01 = caseFile.cases.find((c) => c.id === 'S01');
    const s02 = caseFile.cases.find((c) => c.id === 'S02');

    for (const delivery of [...(s01?.deliveries ?? []), ...(s02?.deliveries ?? [])]) {
      await services.ingest.ingest(delivery);
    }

    const conflicts = (await services.reconciliation.reconcile('acct_S02', null)).checks.payloadConflicts;

    expect(conflicts.map((c) => c.eventKey)).toEqual(['app:ENROLL:enr-1', 'processor:AUTHORIZATION:auth-1', 'processor:CLEARING:clr-1', 'processor:REFUND:ref-1']);
  });
});
