// Authorizations (an estimate only, nothing is credited) and posted purchases (the cashback is earned here).
import { calculateEarn, EarnCalculation } from '../earn';
import { ClearingEvent, eventKeyOf, PaymentEvent } from '../events';
import { categoryOf, INELIGIBLE } from '../mcc';
import { Cents, formatBps, formatCad } from '../money';
import { assignmentAt,  PlanVersion, planVersionAt } from '../plans';
import { ClearingRecord, Outcome, PurchaseTimeSource } from '../state';
import {
  
  BUSINESS_ZONE,
  capMonthOf,
  
  isBefore,
  
  
  parseInstant,
  toIso,
} from '../time';

import { ClearingOverrides, resolvePurchaseTime } from './purchase-time';
import { Run } from './run';

function estimateEarn(
  run: Run,
  at: string,
  mcc: string,
  amountCents: Cents,
): { cents: Cents; planCode: string | null } {
  const assignment = assignmentAt(run.state.assignments, at);
  const plan = assignment ? planVersionAt(run.context.planVersions, assignment.planCode, at) : undefined;

  if (!assignment || !plan) {
    return { cents: 0, planCode: null };
  }

  const usage = run.state.capUsage[capMonthOf(at)] ?? {};

  return {
    cents: calculateEarn(plan, categoryOf(mcc), amountCents, usage).earnedCents,
    planCode: plan.planCode,
  };
}

function describeEarn(
  run: Run,
  event: ClearingEvent,
  resolved: { purchaseAt: string; source: PurchaseTimeSource; capMonth: string },
  plan: PlanVersion,
  calc: EarnCalculation,
  ambiguous: boolean,
): string {
  const when = `${parseInstant(resolved.purchaseAt).setZone(BUSINESS_ZONE).toFormat('yyyy-MM-dd HH:mm')} Edmonton`;
  const sourceText: Record<PurchaseTimeSource, string> = {
    auth_instant: 'authorization time',
    clearing_local_date: "merchant's transaction date",
    clearing_local_date_ambiguous: "merchant's transaction date (ambiguous around a plan switch)",
    manual_review: 'purchase time set in review',
    posting_time_policy: 'posting time (posting-time policy)',
  };

  if (calc.ineligible) {
    return `Posted ${formatCad(event.billingAmountCents)} at MCC ${event.mcc}: not eligible for cashback.`;
  }

  const tiers = calc.tiers.map((t) => `${formatCad(t.baseCents)} x ${formatBps(t.rateBps)}`).join(' + ');
  const cap =
    calc.capCents === null
      ? ''
      : ` ${resolved.capMonth} cap: ${formatCad(calc.capUsedBeforeCents)} of ${formatCad(calc.capCents)} used before this purchase.`;
  const choice = ambiguous ? ' Plan was ambiguous, so the higher-earning plan was applied (DR-02).' : '';

  return `Purchase at ${when} (${sourceText[resolved.source]}) falls under ${plan.name} (${plan.id}). Earn on posted ${formatCad(
    event.billingAmountCents,
  )}: ${tiers || '$0.00'} = ${formatCad(calc.earnedCents)}.${cap}${choice}`;
}

export function authorize(run: Run, event: Extract<PaymentEvent, { type: 'AUTHORIZATION' }>): Outcome {
  if (run.state.auths[event.authId]) {
    return { status: 'REJECTED', reason: 'duplicate_auth_id' };
  }

  const authorizedAt = toIso(parseInstant(event.authorizedAt));
  const estimate = estimateEarn(run, authorizedAt, event.mcc, event.amountCents);

  run.state.auths[event.authId] = {
    authId: event.authId,
    authorizedAt,
    amountCents: event.amountCents,
    mcc: event.mcc,
    status: 'OPEN',
    estimatedCents: estimate.cents,
    estimatedPlanCode: estimate.planCode,
    eventKey: eventKeyOf(event),
  };
  run.releaseQueue.push(`auth:${event.authId}`);

  return { status: 'RECORDED', reason: `estimated ${formatCad(estimate.cents)}, not credited until posting` };
}

export function adjustAuth(
  run: Run,
  event: Extract<PaymentEvent, { type: 'AUTH_INCREMENT' | 'AUTH_REVERSAL' }>,
): Outcome {
  const auth = run.state.auths[event.authId];

  if (!auth) {
    return { status: 'REJECTED', reason: 'unknown_auth' };
  }

  if (event.type === 'AUTH_INCREMENT') {
    // An incremental auth changes the amount, never the purchase time (DR-02).
    auth.amountCents += event.amountCents;
  } else {
    auth.amountCents = Math.max(0, auth.amountCents - event.amountCents);

    if (auth.amountCents === 0) {
      auth.status = 'REVERSED';
    }
  }

  const estimate = estimateEarn(run, auth.authorizedAt, auth.mcc, auth.amountCents);

  auth.estimatedCents = estimate.cents;
  auth.estimatedPlanCode = estimate.planCode;

  return { status: 'RECORDED' };
}

export function clear(run: Run, event: ClearingEvent, overrides: ClearingOverrides): Outcome {
  const eventKey = eventKeyOf(event);

  if (run.state.clearings[event.clearingId]) {
    return { status: 'REJECTED', reason: 'duplicate_clearing_id' };
  }

  const resolved = resolvePurchaseTime(run, event, overrides);

  if ('pendingOn' in resolved) {
    run.state.pending.push({ waitingFor: resolved.pendingOn, eventKey, event });

    return { status: 'PENDING_MATCH', reason: `waiting for ${resolved.pendingOn}` };
  }

  if ('review' in resolved) {
    return run.openReview(resolved.review, eventKey, resolved.detail, event);
  }

  const category = categoryOf(event.mcc);
  const monthUsage = run.state.capUsage[resolved.capMonth] ?? {};
  const candidates: { plan: PlanVersion; calc: EarnCalculation }[] = [];

  for (const planCode of resolved.planCodes) {
    const plan = planVersionAt(run.context.planVersions, planCode, resolved.purchaseAt);

    if (plan) {
      candidates.push({ plan, calc: calculateEarn(plan, category, event.billingAmountCents, monthUsage) });
    }
  }

  if (candidates.length === 0) {
    return run.openReview(
      'no_plan_assignment',
      eventKey,
      `no plan in force at ${resolved.purchaseAt}`,
      event,
    );
  }

  // DR-02: when the plan is ambiguous, the customer gets the higher earn. Ties keep the earlier plan.
  let chosen = candidates[0] as (typeof candidates)[number];

  for (const candidate of candidates.slice(1)) {
    if (candidate.calc.earnedCents > chosen.calc.earnedCents) {
      chosen = candidate;
    }
  }

  const { plan, calc } = chosen;

  if (category !== INELIGIBLE) {
    const month = (run.state.capUsage[resolved.capMonth] ??= {});

    month[category] = (month[category] ?? 0) + event.billingAmountCents;
  }

  const explanation = describeEarn(run, event, resolved, plan, calc, candidates.length > 1);
  const entry = run.addEntry(eventKey, 'EARN', calc.earnedCents, event.clearingId, event.postedAt, {
    explanation,
    planCode: plan.planCode,
    planVersionId: plan.id,
    purchaseAt: resolved.purchaseAt,
    purchaseTimeSource: resolved.source,
    capMonth: resolved.capMonth,
    category,
    postedCents: event.billingAmountCents,
    tiers: calc.tiers,
    capCents: calc.capCents,
    capUsedBeforeCents: calc.capUsedBeforeCents,
    capUsedAfterCents: calc.capUsedAfterCents,
    candidates:
      candidates.length > 1
        ? candidates.map((c) => ({
            planCode: c.plan.planCode,
            planVersionId: c.plan.id,
            earnedCents: c.calc.earnedCents,
          }))
        : undefined,
  });

  const record: ClearingRecord = {
    clearingId: event.clearingId,
    authId: event.authId ?? null,
    orderRef: event.orderRef ?? null,
    mcc: event.mcc,
    category,
    billingAmountCents: event.billingAmountCents,
    postedAt: toIso(parseInstant(event.postedAt)),
    purchaseAt: resolved.purchaseAt,
    purchaseTimeSource: resolved.source,
    capMonth: resolved.capMonth,
    planCode: plan.planCode,
    planVersionId: plan.id,
    earnedCents: calc.earnedCents,
    reversedCents: 0,
    eventKey,
    earnEntryId: entry.entryId,
  };

  run.state.clearings[event.clearingId] = record;

  if (event.orderRef) {
    (run.state.orders[event.orderRef] ??= []).push(event.clearingId);
    run.releaseQueue.push(`order:${event.orderRef}`);
  }

  if (event.authId) {
    (run.state.authClearings[event.authId] ??= []).push(event.clearingId);
    run.releaseQueue.push(`authref:${event.authId}`);
  }

  if (!run.state.latestPurchaseAt || isBefore(run.state.latestPurchaseAt, resolved.purchaseAt)) {
    run.state.latestPurchaseAt = resolved.purchaseAt;
  }

  run.releaseQueue.push(`clearing:${event.clearingId}`);

  return calc.earnedCents === 0
    ? { status: 'NO_EARN', reason: calc.ineligible ? 'ineligible_mcc' : 'zero_rate' }
    : { status: 'APPLIED' };
}
