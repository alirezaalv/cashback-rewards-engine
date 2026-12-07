// The shapes of an account's state and of a journal entry.
import { EarnTier } from './earn';
import { PaymentEvent } from './events';
import { Cents } from './money';
import { PlanAssignment } from './plans';

export type Policy = 'PURCHASE_TIME' | 'POSTING_TIME';

export type PurchaseTimeSource =
  | 'auth_instant'
  | 'clearing_local_date'
  | 'clearing_local_date_ambiguous'
  | 'manual_review'
  | 'posting_time_policy';

export interface AuthRecord {
  authId: string;
  authorizedAt: string;
  amountCents: Cents;
  mcc: string;
  status: 'OPEN' | 'REVERSED';
  estimatedCents: Cents;
  estimatedPlanCode: string | null;
  eventKey: string;
}

export interface ClearingRecord {
  clearingId: string;
  authId: string | null;
  orderRef: string | null;
  mcc: string;
  category: string;
  billingAmountCents: Cents;
  postedAt: string;
  purchaseAt: string;
  purchaseTimeSource: PurchaseTimeSource;
  capMonth: string;
  planCode: string;
  planVersionId: string;
  earnedCents: Cents;
  /** Cashback reversed against this clearing, from any target (net of reinstatements). */
  reversedCents: Cents;
  eventKey: string;
  earnEntryId: string;
}

export interface TargetRecord {
  /** 'clearing:<id>' or 'order:<ref>' or 'auth:<id>' */
  targetKey: string;
  clearingIds: string[];
  refundBaseCents: Cents;
  chargebackBaseCents: Cents;
  reversedCents: Cents;
  refunds: { eventKey: string; refundId: string; amountCents: Cents; postedAt: string }[];
  chargebacks: Record<string, { amountCents: Cents; representedCents: Cents; clearingId: string }>;
}

export type ReviewType =
  | 'missing_purchase_time'
  | 'no_plan_assignment'
  | 'unmatched_refund'
  | 'possible_duplicate_refund'
  | 'refund_exceeds_posted'
  | 'negative_wallet'
  | 'representment_exceeds_chargeback';

export interface ReviewItem {
  reviewId: string;
  type: ReviewType;
  eventKey: string;
  status: 'OPEN' | 'RESOLVED';
  detail: string;
  /** Event parked until the review is decided (only for actionable reviews). */
  heldEvent?: PaymentEvent;
  resolution?: { decision: string; decidedBy: string; at: string; eventKey: string };
}

export interface PendingItem {
  waitingFor: string;
  eventKey: string;
  event: PaymentEvent;
}

export interface AccountState {
  accountId: string;
  seq: number;
  assignments: PlanAssignment[];
  auths: Record<string, AuthRecord>;
  clearings: Record<string, ClearingRecord>;
  orders: Record<string, string[]>;
  authClearings: Record<string, string[]>;
  targets: Record<string, TargetRecord>;
  /** capUsage[YYYY-MM][category] = eligible posted spend counted against caps (DR-05, DR-06). */
  capUsage: Record<string, Record<string, Cents>>;
  pending: PendingItem[];
  reviews: ReviewItem[];
  walletCents: Cents;
  latestPurchaseAt: string | null;
  lastSwitchAt: string | null;
}

export function emptyState(accountId: string): AccountState {
  return {
    accountId,
    seq: 0,
    assignments: [],
    auths: {},
    clearings: {},
    orders: {},
    authClearings: {},
    targets: {},
    capUsage: {},
    pending: [],
    reviews: [],
    walletCents: 0,
    latestPurchaseAt: null,
    lastSwitchAt: null,
  };
}

export type EntryKind = 'EARN' | 'REVERSAL' | 'REINSTATEMENT' | 'REDEMPTION' | 'CORRECTION' | 'MIGRATED';

export interface JournalLine {
  ledgerAccount: string;
  debitCents: Cents;
  creditCents: Cents;
}

export interface JournalEntry {
  entryId: string;
  accountId: string;
  seq: number;
  eventKey: string;
  kind: EntryKind;
  /** Effect on the customer's rewards balance: earn +, reversal -. */
  amountCents: Cents;
  /** Grouping key for reconciliation: clearingId, or the refund target when it spans clearings. */
  purchaseKey: string | null;
  policy: Policy;
  effectiveAt: string;
  calc: EntryCalc;
  lines: JournalLine[];
}

export interface EntryCalc {
  explanation: string;
  planCode?: string;
  planVersionId?: string;
  purchaseAt?: string;
  purchaseTimeSource?: PurchaseTimeSource;
  capMonth?: string;
  category?: string;
  postedCents?: Cents;
  tiers?: EarnTier[];
  capCents?: Cents | null;
  capUsedBeforeCents?: Cents;
  capUsedAfterCents?: Cents;
  candidates?: { planCode: string; planVersionId: string; earnedCents: Cents }[];
  targetKey?: string;
  earnedCents?: Cents;
  baseBeforeCents?: Cents;
  baseAfterCents?: Cents;
  reversedBeforeCents?: Cents;
  reversedAfterCents?: Cents;
  references?: string[];
}

export type OutcomeStatus =
  'APPLIED' | 'RECORDED' | 'PENDING_MATCH' | 'HELD_FOR_REVIEW' | 'REJECTED' | 'NO_EARN';

export interface Outcome {
  status: OutcomeStatus;
  reason?: string;
  reviewIds?: string[];
  /** Pending events this event released and processed. */
  released?: string[];
}
