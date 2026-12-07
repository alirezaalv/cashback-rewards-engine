// Enrolment and plan switches, including the 90-day cooldown (DR-10).
import { eventKeyOf, PaymentEvent } from '../events';
import { assignmentAt, planVersionAt } from '../plans';
import { Outcome } from '../state';
import { cooldownEndsAt, isBefore, parseInstant, toIso } from '../time';

import { Run } from './run';

export function enroll(run: Run, event: Extract<PaymentEvent, { type: 'ENROLL' }>): Outcome {
  if (run.state.assignments.length > 0) {
    return { status: 'REJECTED', reason: 'already_enrolled' };
  }

  if (!planVersionAt(run.context.planVersions, event.planCode, event.effectiveAt)) {
    return { status: 'REJECTED', reason: 'unknown_plan' };
  }

  run.state.assignments.push({
    planCode: event.planCode,
    effectiveAt: toIso(parseInstant(event.effectiveAt)),
    eventKey: eventKeyOf(event),
    kind: 'ENROLL',
  });
  run.releaseQueue.push(`assignment:${run.state.accountId}`);

  return { status: 'RECORDED' };
}

export function switchPlan(run: Run, event: Extract<PaymentEvent, { type: 'SWITCH_PLAN' }>): Outcome {
  const effectiveAt = toIso(parseInstant(event.effectiveAt));
  const last = run.state.assignments.at(-1);

  if (!last) {
    return { status: 'REJECTED', reason: 'not_enrolled' };
  }

  if (isBefore(effectiveAt, last.effectiveAt)) {
    return { status: 'REJECTED', reason: 'out_of_order_switch' };
  }

  if (assignmentAt(run.state.assignments, effectiveAt)?.planCode === event.planCode) {
    return { status: 'REJECTED', reason: 'same_plan' };
  }

  if (!planVersionAt(run.context.planVersions, event.planCode, effectiveAt)) {
    return { status: 'REJECTED', reason: 'unknown_plan' };
  }

  if (run.state.lastSwitchAt && isBefore(effectiveAt, cooldownEndsAt(run.state.lastSwitchAt))) {
    return {
      status: 'REJECTED',
      reason: `cooldown_active_until_${cooldownEndsAt(run.state.lastSwitchAt)}`,
    };
  }

  // A switch can never reprice a purchase that has already earned (no retroactive switches).
  if (run.state.latestPurchaseAt && !isBefore(run.state.latestPurchaseAt, effectiveAt)) {
    return { status: 'REJECTED', reason: 'retroactive_switch' };
  }

  run.state.assignments.push({
    planCode: event.planCode,
    effectiveAt,
    eventKey: eventKeyOf(event),
    kind: 'SWITCH',
  });
  run.state.lastSwitchAt = effectiveAt;

  return { status: 'RECORDED' };
}
