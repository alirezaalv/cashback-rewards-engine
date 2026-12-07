// Replays an account's stored events under another rule, in memory, and compares the result.
// It has read access only, so it cannot change the journal.
import { foldEvents } from '../domain/engine';
import { canonicalJson } from '../domain/events';
import { ReadRepositories } from '../domain/ports';
import { emptyState, JournalEntry, Policy } from '../domain/state';

export interface PolicyComparison {
  accountId: string;
  policy: Policy;
  actualWalletCents: number;
  simulatedWalletCents: number;
  differenceCents: number;
  purchases: {
    purchaseKey: string;
    actualCents: number;
    simulatedCents: number;
    differenceCents: number;
    actualPlanCode: string | null;
    simulatedPlanCode: string | null;
  }[];
}

export interface ReplayCheck {
  accountId: string;
  identical: boolean;
  differences: string[];
  entryCount: number;
}

const byPurchase = (entries: readonly JournalEntry[]): Map<string, number> => {
  const totals = new Map<string, number>();

  for (const entry of entries) {
    if (entry.purchaseKey !== null) {
      totals.set(entry.purchaseKey, (totals.get(entry.purchaseKey) ?? 0) + entry.amountCents);
    }
  }

  return totals;
};

const planByPurchase = (entries: readonly JournalEntry[]): Map<string, string> =>
  new Map(
    entries
      .filter((e) => e.kind === 'EARN' && e.purchaseKey !== null && e.calc.planCode)
      .map((e) => [e.purchaseKey as string, e.calc.planCode as string]),
  );

/**
 * Re-runs an account's stored events under another policy, in memory. It only ever receives a
 * ReadRepositories, which has no write methods, so it cannot touch the real journal. Every cap month
 * is recomputed, because a different policy can move purchases between months and cap buckets.
 */
export class SimulationService {
  constructor(
    private readonly reads: ReadRepositories,
    private readonly livePolicy: Policy = 'PURCHASE_TIME',
  ) {}

  async compare(accountId: string, policy: Policy): Promise<PolicyComparison> {
    const [events, journal, planVersions] = await Promise.all([
      this.reads.listEvents(accountId),
      this.reads.listJournal(accountId),
      this.reads.listPlanVersions(),
    ]);
    const simulated = foldEvents(
      accountId,
      events.map((e) => e.event),
      { planVersions, policy },
      emptyState(accountId),
    );
    const actualTotals = byPurchase(journal);
    const simulatedTotals = byPurchase(simulated.entries);
    const actualPlans = planByPurchase(journal);
    const simulatedPlans = planByPurchase(simulated.entries);
    const keys = [...new Set([...actualTotals.keys(), ...simulatedTotals.keys()])].sort();
    const actualWallet = journal.reduce((sum, e) => sum + e.amountCents, 0);
    const simulatedWallet = simulated.entries.reduce((sum, e) => sum + e.amountCents, 0);

    return {
      accountId,
      policy,
      actualWalletCents: actualWallet,
      simulatedWalletCents: simulatedWallet,
      differenceCents: simulatedWallet - actualWallet,
      purchases: keys.map((purchaseKey) => {
        const actualCents = actualTotals.get(purchaseKey) ?? 0;
        const simulatedCents = simulatedTotals.get(purchaseKey) ?? 0;

        return {
          purchaseKey,
          actualCents,
          simulatedCents,
          differenceCents: simulatedCents - actualCents,
          actualPlanCode: actualPlans.get(purchaseKey) ?? null,
          simulatedPlanCode: simulatedPlans.get(purchaseKey) ?? null,
        };
      }),
    };
  }

  /** Rebuilds the account from its stored events and checks the result equals what is stored. */
  async verifyReplay(accountId: string): Promise<ReplayCheck> {
    const [events, journal, state, planVersions] = await Promise.all([
      this.reads.listEvents(accountId),
      this.reads.listJournal(accountId),
      this.reads.getState(accountId),
      this.reads.listPlanVersions(),
    ]);
    const rebuilt = foldEvents(
      accountId,
      events.map((e) => e.event),
      { planVersions, policy: this.livePolicy },
      emptyState(accountId),
    );
    const differences: string[] = [];
    const strip = (entries: readonly JournalEntry[]): string =>
      canonicalJson(entries.map((entry) => ({ ...entry, recordedAt: undefined, position: undefined })));

    if (strip(rebuilt.entries) !== strip(journal)) {
      differences.push(
        `journal differs: rebuilt ${rebuilt.entries.length} entries, stored ${journal.length}`,
      );
    }

    if (canonicalJson(rebuilt.state) !== canonicalJson(state ?? emptyState(accountId))) {
      differences.push('account state differs from the rebuilt state');
    }

    events.forEach((stored, index) => {
      if (canonicalJson(stored.outcome) !== canonicalJson(rebuilt.outcomes[index])) {
        differences.push(`outcome differs for ${stored.eventKey}`);
      }
    });

    return { accountId, identical: differences.length === 0, differences, entryCount: journal.length };
  }
}
