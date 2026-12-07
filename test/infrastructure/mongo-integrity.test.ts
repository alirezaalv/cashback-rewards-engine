import fc from 'fast-check';

import { foldEvents } from '../../src/domain/engine';
import { PaymentEvent } from '../../src/domain/events';
import { emptyState } from '../../src/domain/state';
import { ACCOUNT, ev, PLANS } from '../helpers/builders';
import { mongoServices, MongoServices } from '../helpers/mongo-wiring';

const withServices = async (
  fn: (s: MongoServices) => Promise<void>,
  options: Parameters<typeof mongoServices>[0] = {},
): Promise<void> => {
  const services = await mongoServices(options);

  try {
    await services.plans.seed(PLANS);
    await fn(services);
  } finally {
    await services.store.close();
  }
};

describe('MongoDB integrity', () => {
  it('20 concurrent clearings racing for one monthly cap give the same total as serial processing', async () => {
    const purchases = Array.from({ length: 20 }, (_, i) => i);
    const setup = [ev.enroll()];
    const auths = purchases.map((i) => ev.auth(`A${i}`, 9000, `2026-12-01T1${i % 10}:0${i % 6}:00Z`));
    const clearings = purchases.map((i) => ev.clearing(`C${i}`, 9000, '2026-12-03T15:00:00Z', { authId: `A${i}` }));
    let concurrentTotal = 0;
    let serialTotal = 0;

    await withServices(async ({ ingest, reads, simulation }) => {
      for (const e of [...setup, ...auths]) {
        await ingest.ingest(e);
      }

      const results = await Promise.all(clearings.map((e) => ingest.ingest(e)));

      expect(results.every((r) => r.delivery === 'ACCEPTED')).toBe(true);

      const state = await reads.getState(ACCOUNT);

      concurrentTotal = state?.walletCents ?? -1;
      // 20 x 9000 = 180,000 grocery: 100,000 at 4% + 80,000 at 1% = 4000 + 800 (+/- per-clearing rounding: none here).
      expect(state?.capUsage['2026-12']?.grocery).toBe(180_000);
      expect((await simulation.verifyReplay(ACCOUNT)).identical).toBe(true);
    });

    await withServices(async ({ ingest, reads }) => {
      for (const e of [...setup, ...auths, ...clearings]) {
        await ingest.ingest(e);
      }

      serialTotal = (await reads.getState(ACCOUNT))?.walletCents ?? -2;
    });

    expect(concurrentTotal).toBe(4800);
    expect(serialTotal).toBe(4800);
  });

  it('ten simultaneous deliveries of the same refund reverse once', async () => {
    await withServices(async ({ ingest, reads }) => {
      for (const e of [ev.enroll(), ev.auth('A1', 10_000, '2026-12-01T16:55:00Z'), ev.clearing('C1', 7200, '2026-12-02T15:00:00Z', { authId: 'A1' })]) {
        await ingest.ingest(e);
      }

      const refund = ev.refund('R1', 2500, '2026-12-04T18:00:00Z', { clearingId: 'C1' });
      const results = await Promise.all(Array.from({ length: 10 }, (_, i) => ingest.ingest({ ...refund, deliveryAttempt: i + 1 })));

      expect(results.filter((r) => r.delivery === 'ACCEPTED')).toHaveLength(1);
      expect(results.filter((r) => r.delivery === 'DUPLICATE')).toHaveLength(9);
      expect((await reads.getState(ACCOUNT))?.walletCents).toBe(188);
      expect((await reads.listJournal(ACCOUNT)).filter((e) => e.kind === 'REVERSAL')).toHaveLength(1);
      expect(await reads.listDeliveries(ACCOUNT)).toHaveLength(13);
    });
  });

  it('a crash after the journal write commits nothing; the retry awards exactly once', async () => {
    let crash = false;

    await withServices(
      async ({ ingest, reads, store }) => {
        await ingest.ingest(ev.enroll());
        await ingest.ingest(ev.auth('A1', 10_000, '2026-12-01T16:55:00Z'));

        const clearing = ev.clearing('C1', 7200, '2026-12-02T15:00:00Z', { authId: 'A1' });

        crash = true;
        await expect(ingest.ingest(clearing)).rejects.toThrow('simulated crash');
        expect(await reads.listJournal(ACCOUNT)).toHaveLength(0);
        expect(await reads.getEvent(`processor:CLEARING:${  clearing.sourceEventId}`)).toBeNull();

        crash = false;

        const retry = await ingest.ingest(clearing);

        expect(retry.delivery).toBe('ACCEPTED');
        expect((await reads.listJournal(ACCOUNT)).map((e) => e.amountCents)).toEqual([288]);
        expect(await store.collections.journal.countDocuments({})).toBe(1);
      },
      {
        faultInjector: (stage) => {
          if (crash && stage === 'after_journal_insert') {
            throw new Error('simulated crash');
          }
        },
      },
    );
  });

  it('simulation and explanation never write', async () => {
    await withServices(async ({ ingest, simulation, explanation, reconciliation, store }) => {
      for (const e of [
        ev.enroll(),
        ev.auth('A1', 10_000, '2026-12-01T16:55:00Z'),
        ev.switchPlan('FLAT', '2026-12-01T17:00:00Z'),
        ev.clearing('C1', 7200, '2026-12-02T15:00:00Z', { authId: 'A1' }),
        ev.refund('R1', 2500, '2026-12-04T18:00:00Z', { clearingId: 'C1' }),
      ]) {
        await ingest.ingest(e);
      }

      const before = await store.fingerprint();
      const comparison = await simulation.compare(ACCOUNT, 'POSTING_TIME');

      await explanation.explain(ACCOUNT, 'C1');
      await reconciliation.reconcile(ACCOUNT, { purchases: { C1: 188 } });
      await simulation.verifyReplay(ACCOUNT);

      expect(comparison.simulatedWalletCents).toBe(47);
      expect(comparison.actualWalletCents).toBe(188);
      expect(await store.fingerprint()).toBe(before);
    });
  });

  it('a payload conflict is logged as a delivery and surfaces in reconciliation', async () => {
    await withServices(async ({ ingest, reconciliation }) => {
      await ingest.ingest(ev.enroll());

      const auth = ev.auth('A1', 10_000, '2026-12-01T16:55:00Z');

      await ingest.ingest(auth);

      const conflict = await ingest.ingest({ ...auth, amountCents: 12_000 });
      const report = await reconciliation.reconcile(ACCOUNT, null);

      expect(conflict.delivery).toBe('PAYLOAD_CONFLICT');
      expect(report.checks.payloadConflicts).toHaveLength(1);
    });
  });

  it('invalid payloads are rejected with a reason and logged', async () => {
    await withServices(async ({ ingest, reconciliation }) => {
      const result = await ingest.ingest({ type: 'CLEARING', accountId: ACCOUNT, source: 'p', sourceEventId: 'x', billingAmountCents: 12.5 });
      const report = await reconciliation.reconcile(ACCOUNT, null);

      expect(result.delivery).toBe('INVALID');
      expect(result.detail).toContain('billingAmountCents');
      expect(report.checks.invalidDeliveries).toHaveLength(1);
    });
  });
});

describe('MongoDB replay property', () => {
  const MCCS = ['5411', '5541', '5812', '6011'];
  const streamArb = fc
    .array(
      fc.record({
        amount: fc.integer({ min: 1, max: 120_000 }),
        mcc: fc.constantFrom(...MCCS),
        day: fc.integer({ min: 1, max: 28 }),
        refund: fc.option(fc.integer({ min: 1, max: 150_000 })),
        duplicate: fc.boolean(),
      }),
      { minLength: 1, maxLength: 8 },
    )
    .map((items) => {
      const events: PaymentEvent[] = [ev.enroll()];
      const deliveries: Record<string, unknown>[] = [events[0] as PaymentEvent];

      items.forEach((item, i) => {
        const day = String(item.day).padStart(2, '0');
        const batch: PaymentEvent[] = [
          ev.auth(`A${i}`, item.amount, `2026-12-${day}T16:00:00Z`, item.mcc),
          ev.clearing(`C${i}`, item.amount, `2027-01-${day}T15:00:00Z`, { authId: `A${i}`, mcc: item.mcc }),
        ];

        if (item.refund !== null) {
          batch.push(ev.refund(`R${i}`, item.refund, `2027-01-${day}T20:00:00Z`, { clearingId: `C${i}` }));
        }

        for (const e of batch) {
          events.push(e);
          deliveries.push(e);

          if (item.duplicate) {
            deliveries.push({ ...e, deliveryAttempt: 2 });
          }
        }
      });

      return { events, deliveries };
    });

  it('ingesting with random duplicate deliveries equals the pure fold without them, and replays identically', async () => {
    await fc.assert(
      fc.asyncProperty(streamArb, async ({ events, deliveries }) => {
        const expected = foldEvents(ACCOUNT, events, { planVersions: PLANS, policy: 'PURCHASE_TIME' }, emptyState(ACCOUNT));

        await withServices(async ({ ingest, reads, simulation }) => {
          for (const delivery of deliveries) {
            await ingest.ingest(delivery);
          }

          const journal = await reads.listJournal(ACCOUNT);

          expect(journal.map((e) => [e.entryId, e.amountCents])).toEqual(expected.entries.map((e) => [e.entryId, e.amountCents]));
          expect((await simulation.verifyReplay(ACCOUNT)).identical).toBe(true);
        });
      }),
      { numRuns: 12 },
    );
  });
});
