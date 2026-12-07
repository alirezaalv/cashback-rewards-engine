// Works out when a purchase happened (DR-02).
import { ClearingEvent } from '../events';
import { assignmentAt, planCodesInWindow } from '../plans';
import { PurchaseTimeSource, ReviewType } from '../state';
import {
  ambiguityWindow,
  capMonthOf,
  capMonthOfLocalDate,
  localDateTimeToInstant,
  noonOf,
  parseInstant,
  toIso,
} from '../time';

import { Run } from './run';

export interface ClearingOverrides {
  manualPurchaseAt?: string;
}

/**
 * DR-02: decides when a purchase happened, which picks its plan and its cap month.
 * Order: a time set by a person in review, the authorization time, the merchant's local date,
 * and if none exists the purchase is held for review.
 */
export function resolvePurchaseTime(
  run: Run,
  event: ClearingEvent,
  overrides: ClearingOverrides,
):
  | { purchaseAt: string; capMonth: string; source: PurchaseTimeSource; planCodes: string[] }
  | { pendingOn: string }
  | { review: ReviewType; detail: string } {
  const withPlan = (
    purchaseAt: string,
    capMonth: string,
    source: PurchaseTimeSource,
  ):
    | { purchaseAt: string; capMonth: string; source: PurchaseTimeSource; planCodes: string[] }
    | { review: ReviewType; detail: string } => {
    const assignment = assignmentAt(run.state.assignments, purchaseAt);

    return assignment
      ? { purchaseAt, capMonth, source, planCodes: [assignment.planCode] }
      : { review: 'no_plan_assignment', detail: `no plan in force at ${purchaseAt}` };
  };

  if (overrides.manualPurchaseAt) {
    const at = toIso(parseInstant(overrides.manualPurchaseAt));

    return withPlan(at, capMonthOf(at), 'manual_review');
  }

  if (run.context.policy === 'POSTING_TIME') {
    const at = toIso(parseInstant(event.postedAt));

    return withPlan(at, capMonthOf(at), 'posting_time_policy');
  }

  if (event.authId) {
    const auth = run.state.auths[event.authId];

    if (!auth) {
      return { pendingOn: `auth:${event.authId}` };
    }

    return withPlan(auth.authorizedAt, capMonthOf(auth.authorizedAt), 'auth_instant');
  }

  const localDate = (event.transactionLocalDateTime ?? event.transactionDate)?.slice(0, 10);

  if (!localDate) {
    return { review: 'missing_purchase_time', detail: 'clearing has no auth link and no transaction date' };
  }

  // Force post / date-only clearing: the merchant's local date could be any instant in a 3-day window.
  const window = ambiguityWindow(localDate);
  const planCodes = planCodesInWindow(run.state.assignments, window.from, window.to);
  const capMonth = capMonthOfLocalDate(localDate);
  const purchaseAt = event.transactionLocalDateTime
    ? localDateTimeToInstant(event.transactionLocalDateTime)
    : noonOf(localDate);

  if (planCodes.length === 0) {
    return { review: 'no_plan_assignment', detail: `no plan in force around ${localDate}` };
  }

  if (planCodes.length === 1) {
    return { purchaseAt, capMonth, source: 'clearing_local_date', planCodes };
  }

  return { purchaseAt, capMonth, source: 'clearing_local_date_ambiguous', planCodes };
}
