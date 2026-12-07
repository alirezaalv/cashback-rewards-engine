// Answers "why did this purchase earn this amount?" by reading the journal. It never recalculates.
import { formatCad } from '../domain/money';
import { DeliveryResult, ReadRepositories } from '../domain/ports';
import { ClearingRecord, EntryKind } from '../domain/state';

export interface ExplanationEntry {
  entryId: string;
  kind: EntryKind;
  amountCents: number;
  eventKey: string;
  effectiveAt: string;
  explanation: string;
}

export interface PurchaseExplanation {
  accountId: string;
  purchaseKey: string;
  netCents: number;
  summary: string;
  purchase: {
    purchaseAt: string;
    purchaseTimeSource: string;
    postedAt: string;
    postedCents: number;
    category: string;
    planCode: string;
    planVersionId: string;
    capMonth: string;
    authEstimateCents: number | null;
  } | null;
  entries: ExplanationEntry[];
  deliveries: { eventKey: string | null; result: DeliveryResult; deliveredAt: string; detail?: string }[];
}

/**
 * Answers "why did this customer earn X on this purchase?" from what was recorded: the journal entries,
 * their stored working, and the delivery log. It never recalculates.
 */
export class ExplanationService {
  constructor(private readonly reads: ReadRepositories) {}

  async explain(accountId: string, purchaseKey: string): Promise<PurchaseExplanation | null> {
    const [state, journal, deliveries] = await Promise.all([
      this.reads.getState(accountId),
      this.reads.listJournal(accountId),
      this.reads.listDeliveries(accountId),
    ]);
    const clearing: ClearingRecord | undefined = state?.clearings[purchaseKey];
    const relevant = journal.filter(
      (entry) =>
        entry.purchaseKey === purchaseKey ||
        (clearing !== undefined &&
          (entry.calc.references ?? []).includes(clearing.earnEntryId) &&
          entry.kind !== 'EARN'),
    );

    if (relevant.length === 0 && !clearing) {
      return null;
    }

    const eventKeys = new Set(relevant.map((e) => e.eventKey));

    if (clearing) {
      eventKeys.add(clearing.eventKey);
    }

    const auth = clearing?.authId ? state?.auths[clearing.authId] : undefined;

    if (auth) {
      eventKeys.add(auth.eventKey);
    }

    const net = relevant
      .filter((e) => e.purchaseKey === purchaseKey)
      .reduce((sum, e) => sum + e.amountCents, 0);
    const related = deliveries
      .filter((d) => d.eventKey !== null && eventKeys.has(d.eventKey))
      .map((d) => ({ eventKey: d.eventKey, result: d.result, deliveredAt: d.deliveredAt, detail: d.detail }));

    return {
      accountId,
      purchaseKey,
      netCents: net,
      summary: this.summarize(
        purchaseKey,
        net,
        relevant,
        related.filter((d) => d.result !== 'ACCEPTED').length,
      ),
      purchase: clearing
        ? {
            purchaseAt: clearing.purchaseAt,
            purchaseTimeSource: clearing.purchaseTimeSource,
            postedAt: clearing.postedAt,
            postedCents: clearing.billingAmountCents,
            category: clearing.category,
            planCode: clearing.planCode,
            planVersionId: clearing.planVersionId,
            capMonth: clearing.capMonth,
            authEstimateCents: auth ? auth.estimatedCents : null,
          }
        : null,
      entries: relevant.map((e) => ({
        entryId: e.entryId,
        kind: e.kind,
        amountCents: e.amountCents,
        eventKey: e.eventKey,
        effectiveAt: e.effectiveAt,
        explanation: e.calc.explanation,
      })),
      deliveries: related,
    };
  }

  private summarize(
    purchaseKey: string,
    net: number,
    entries: {
      kind: EntryKind;
      amountCents: number;
      purchaseKey: string | null;
      calc: { explanation: string };
    }[],
    ignoredDeliveries: number,
  ): string {
    const own = entries.filter((e) => e.purchaseKey === purchaseKey);
    const parts = own.map((e) => `${e.kind.toLowerCase()} ${formatCad(e.amountCents)}`);
    const shared = entries.filter((e) => e.purchaseKey !== purchaseKey);
    const sharedText =
      shared.length > 0 ? ` ${shared.length} order-level adjustment(s) also reference this purchase.` : '';
    const dupText =
      ignoredDeliveries > 0
        ? ` ${ignoredDeliveries} repeated or conflicting ${ignoredDeliveries === 1 ? 'delivery' : 'deliveries'} changed nothing.`
        : '';
    const first = own[0]?.calc.explanation ?? '';

    return `Net cashback on ${purchaseKey} is ${formatCad(net)} (${parts.join(', ') || 'no entries'}). ${first}${sharedText}${dupText}`.trim();
  }
}
