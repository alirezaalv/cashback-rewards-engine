// Reconciliation deliberately does NOT import the engine: if the expected side were computed by the same
// function as the recorded side, a bug would make both agree. Expectations come from an independent source.
import { isBalanced } from '../domain/journal';
import { DeliveryRecord, ReadRepositories } from '../domain/ports';
import { localDateOf } from '../domain/time';

export interface Expectation {
  /** Independently specified net cashback per purchase key, in cents. */
  purchases: Record<string, number>;
  walletCents?: number;
}

export interface ReconciliationRow {
  purchaseKey: string;
  expectedCents: number | null;
  recordedCents: number;
  differenceCents: number;
  status: 'MATCHED' | 'MISMATCH' | 'UNEXPECTED' | 'MISSING';
  entryIds: string[];
}

export interface ReconciliationReport {
  accountId: string;
  recordedWalletCents: number;
  expectedWalletCents: number | null;
  rows: ReconciliationRow[];
  mismatchCount: number;
  checks: {
    journalBalanced: boolean;
    stateMatchesJournal: boolean;
    clearingsWithoutEarn: string[];
    refundsWithoutEffect: string[];
    pending: { eventKey: string; waitingFor: string }[];
    openReviews: { reviewId: string; type: string; eventKey: string; detail: string }[];
    payloadConflicts: DeliveryRecord[];
    invalidDeliveries: DeliveryRecord[];
  };
}

export interface SettlementRow {
  date: string;
  source: string;
  count: number;
  totalCents: number;
}

export interface ControlTotalRow extends SettlementRow {
  recordedCount: number;
  recordedTotalCents: number;
  differenceCents: number;
  status: 'MATCHED' | 'MISMATCH';
}

export class ReconciliationService {
  constructor(private readonly reads: ReadRepositories) {}

  async reconcile(accountId: string, expectation: Expectation | null): Promise<ReconciliationReport> {
    const [state, journal, events, deliveries] = await Promise.all([
      this.reads.getState(accountId),
      this.reads.listJournal(accountId),
      this.reads.listEvents(accountId),
      this.reads.listDeliveries(accountId),
    ]);
    const recorded = new Map<string, { cents: number; entryIds: string[] }>();

    for (const entry of journal) {
      if (entry.purchaseKey === null) {
        continue;
      }

      const row = recorded.get(entry.purchaseKey) ?? { cents: 0, entryIds: [] };

      row.cents += entry.amountCents;
      row.entryIds.push(entry.entryId);
      recorded.set(entry.purchaseKey, row);
    }

    const keys = new Set([...recorded.keys(), ...Object.keys(expectation?.purchases ?? {})]);
    const rows: ReconciliationRow[] = [...keys].sort().map((purchaseKey) => {
      const actual = recorded.get(purchaseKey);
      const expected = expectation?.purchases[purchaseKey];
      const recordedCents = actual?.cents ?? 0;

      if (expected === undefined) {
        return {
          purchaseKey,
          expectedCents: null,
          recordedCents,
          differenceCents: expectation ? recordedCents : 0,
          status: expectation ? 'UNEXPECTED' : 'MATCHED',
          entryIds: actual?.entryIds ?? [],
        };
      }

      const differenceCents = recordedCents - expected;

      return {
        purchaseKey,
        expectedCents: expected,
        recordedCents,
        differenceCents,
        status: actual
          ? (differenceCents === 0
            ? 'MATCHED'
            : 'MISMATCH')
          : (expected === 0
            ? 'MATCHED'
            : 'MISSING'),
        entryIds: actual?.entryIds ?? [],
      };
    });

    const journalWallet = journal.reduce((sum, e) => sum + e.amountCents, 0);
    const entryEventKeys = new Set(journal.map((e) => e.eventKey));
    const earnEventKeys = new Set(journal.filter((e) => e.kind === 'EARN').map((e) => e.eventKey));
    const pendingKeys = new Set((state?.pending ?? []).map((p) => p.eventKey));
    const reviewKeys = new Set(
      (state?.reviews ?? []).filter((r) => r.heldEvent || r.resolution).map((r) => r.eventKey),
    );
    const clearingsWithoutEarn = Object.values(state?.clearings ?? {})
      .filter((c) => !earnEventKeys.has(c.eventKey))
      .map((c) => c.clearingId);
    const refundsWithoutEffect = events
      .filter(
        (e) => e.event.type === 'REFUND' || e.event.type === 'CHARGEBACK' || e.event.type === 'REPRESENTMENT',
      )
      .filter(
        (e) =>
          !entryEventKeys.has(e.eventKey) &&
          !pendingKeys.has(e.eventKey) &&
          !reviewKeys.has(e.eventKey) &&
          e.outcome.status !== 'REJECTED' &&
          e.outcome.reason !== 'no_cashback_change',
      )
      .map((e) => e.eventKey);

    return {
      accountId,
      recordedWalletCents: journalWallet,
      expectedWalletCents: expectation?.walletCents ?? null,
      rows,
      mismatchCount: rows.filter((r) => r.status !== 'MATCHED').length,
      checks: {
        journalBalanced: journal.every((e) => isBalanced(e.lines)),
        stateMatchesJournal: (state?.walletCents ?? 0) === journalWallet,
        clearingsWithoutEarn,
        refundsWithoutEffect,
        pending: (state?.pending ?? []).map((p) => ({ eventKey: p.eventKey, waitingFor: p.waitingFor })),
        openReviews: (state?.reviews ?? [])
          .filter((r) => r.status === 'OPEN')
          .map((r) => ({ reviewId: r.reviewId, type: r.type, eventKey: r.eventKey, detail: r.detail })),
        payloadConflicts: deliveries.filter((d) => d.result === 'PAYLOAD_CONFLICT'),
        invalidDeliveries: deliveries.filter((d) => d.result === 'INVALID'),
      },
    };
  }

  /** Daily posted totals per source (Edmonton date of posting) against an independent settlement file. */
  async controlTotals(settlement: readonly SettlementRow[]): Promise<ControlTotalRow[]> {
    const totals = new Map<string, { count: number; totalCents: number }>();

    for (const accountId of await this.reads.listAccountIds()) {
      for (const stored of await this.reads.listEvents(accountId)) {
        if (stored.event.type !== 'CLEARING') {
          continue;
        }

        const key = `${localDateOf(stored.event.postedAt)}|${stored.event.source}`;
        const total = totals.get(key) ?? { count: 0, totalCents: 0 };

        total.count += 1;
        total.totalCents += stored.event.billingAmountCents;
        totals.set(key, total);
      }
    }

    const rows: ControlTotalRow[] = settlement.map((row) => {
      const total = totals.get(`${row.date}|${row.source}`) ?? { count: 0, totalCents: 0 };

      totals.delete(`${row.date}|${row.source}`);

      return {
        ...row,
        recordedCount: total.count,
        recordedTotalCents: total.totalCents,
        differenceCents: total.totalCents - row.totalCents,
        status: total.count === row.count && total.totalCents === row.totalCents ? 'MATCHED' : 'MISMATCH',
      };
    });

    for (const [key, total] of totals) {
      const [date = '', source = ''] = key.split('|');

      rows.push({
        date,
        source,
        count: 0,
        totalCents: 0,
        recordedCount: total.count,
        recordedTotalCents: total.totalCents,
        differenceCents: total.totalCents,
        status: 'MISMATCH',
      });
    }

    return rows.sort((a, b) => (a.date + a.source).localeCompare(b.date + b.source));
  }
}
