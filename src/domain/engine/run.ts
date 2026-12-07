// What every event handler shares while one event is applied: the state, the entries written so far,
// and the helpers that write a journal entry or open a review.
import { deterministicId, PaymentEvent } from '../events';
import { linesFor } from '../journal';
import { Cents, formatCad } from '../money';
import { PlanVersion } from '../plans';
import { AccountState, EntryCalc, EntryKind, JournalEntry, Outcome, Policy, ReviewType } from '../state';
import { parseInstant, toIso } from '../time';

export interface EngineContext {
  planVersions: readonly PlanVersion[];
  policy: Policy;
}

/**
 * Everything one event needs while it is applied: the account state being changed, the journal
 * entries written so far, and the keys that may release events waiting for a match.
 */
export class Run {
  readonly entries: JournalEntry[] = [];
  readonly releaseQueue: string[] = [];
  readonly seq: number;
  private readonly entryCounters = new Map<string, number>();

  constructor(
    readonly state: AccountState,
    readonly context: EngineContext,
  ) {
    this.seq = state.seq + 1;
    state.seq = this.seq;
  }

  /** Holds an event until a person decides what to do with it. */
  openReview(type: ReviewType, eventKey: string, detail: string, heldEvent: PaymentEvent): Outcome {
    const reviewId = deterministicId('review', this.state.accountId, eventKey, type);

    this.state.reviews.push({ reviewId, type, eventKey, status: 'OPEN', detail, heldEvent });

    return { status: 'HELD_FOR_REVIEW', reason: type, reviewIds: [reviewId] };
  }

  /** Flags something for a person to look at; the event itself has already been applied. */
  openInfoReview(type: ReviewType, eventKey: string, detail: string): string {
    const reviewId = deterministicId('review', this.state.accountId, eventKey, type, this.seq);

    this.state.reviews.push({ reviewId, type, eventKey, status: 'OPEN', detail });

    return reviewId;
  }

  /** Writes one journal entry and moves the rewards balance by the same amount. */
  addEntry(
    eventKey: string,
    kind: EntryKind,
    amountCents: Cents,
    purchaseKey: string | null,
    effectiveAt: string,
    calc: EntryCalc,
  ): JournalEntry {
    const counterKey = `${eventKey}|${kind}`;
    const n = this.entryCounters.get(counterKey) ?? 0;

    this.entryCounters.set(counterKey, n + 1);

    const entry: JournalEntry = {
      entryId: deterministicId(this.state.accountId, this.seq, eventKey, kind, n),
      accountId: this.state.accountId,
      seq: this.seq,
      eventKey,
      kind,
      amountCents,
      purchaseKey,
      policy: this.context.policy,
      effectiveAt: toIso(parseInstant(effectiveAt)),
      calc: JSON.parse(JSON.stringify(calc)) as EntryCalc,
      lines: linesFor(kind, amountCents, this.state.accountId),
    };

    this.entries.push(entry);
    this.state.walletCents += amountCents;

    if (amountCents < 0 && this.state.walletCents < 0 && kind !== 'REDEMPTION') {
      this.openInfoReview(
        'negative_wallet',
        eventKey,
        `rewards balance is ${formatCad(this.state.walletCents)} after ${kind.toLowerCase()} (cashback already redeemed)`,
      );
    }

    return entry;
  }
}
