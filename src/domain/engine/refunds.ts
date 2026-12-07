// Refunds: finds the purchase a refund belongs to and holds look-alike duplicates (DR-12).
import { eventKeyOf, RefundEvent } from '../events';
import { formatCad } from '../money';
import { Outcome, TargetRecord } from '../state';
import { daysBetween, parseInstant, toIso } from '../time';

import { rebalanceTarget, targetFor } from './rebalance';
import { Run } from './run';

/** Window in which a second refund of the same amount on the same purchase is treated as a possible duplicate. */
export const SEMANTIC_DUPLICATE_WINDOW_DAYS = 3;

export interface RefundOverrides {
  skipDuplicateCheck?: boolean;
  linkClearingId?: string;
}

function locateRefundTarget(
  run: Run,
  event: RefundEvent,
  overrides: RefundOverrides,
): { target: TargetRecord } | { pendingOn: string } | { unmatched: string } {
  const clearingId = overrides.linkClearingId ?? event.clearingId;

  if (clearingId) {
    return run.state.clearings[clearingId]
      ? { target: targetFor(run, `clearing:${clearingId}`, [clearingId]) }
      : { pendingOn: `clearing:${clearingId}` };
  }

  if (event.orderRef) {
    const ids = run.state.orders[event.orderRef];

    return ids?.length
      ? { target: targetFor(run, `order:${event.orderRef}`, ids) }
      : { pendingOn: `order:${event.orderRef}` };
  }

  if (event.authId) {
    const ids = run.state.authClearings[event.authId];

    if (ids?.length) {
      return { target: targetFor(run, `auth:${event.authId}`, ids) };
    }

    return run.state.auths[event.authId]
      ? { pendingOn: `authref:${event.authId}` }
      : { unmatched: `refund references unknown auth ${event.authId}` };
  }

  return { unmatched: 'refund carries no clearing, order or auth reference' };
}

export function refund(run: Run, event: RefundEvent, overrides: RefundOverrides): Outcome {
  const eventKey = eventKeyOf(event);
  const located = locateRefundTarget(run, event, overrides);

  if ('pendingOn' in located) {
    run.state.pending.push({ waitingFor: located.pendingOn, eventKey, event });

    return { status: 'PENDING_MATCH', reason: `waiting for ${located.pendingOn}` };
  }

  if ('unmatched' in located) {
    return run.openReview('unmatched_refund', eventKey, located.unmatched, event);
  }

  const target = located.target;

  if (target.refunds.some((r) => r.refundId === event.refundId)) {
    return { status: 'REJECTED', reason: 'duplicate_refund_id' };
  }

  if (!overrides.skipDuplicateCheck) {
    const lookalike = target.refunds.find(
      (r) =>
        r.amountCents === event.billingAmountCents &&
        daysBetween(r.postedAt, event.postedAt) <= SEMANTIC_DUPLICATE_WINDOW_DAYS,
    );

    if (lookalike) {
      return run.openReview(
        'possible_duplicate_refund',
        eventKey,
        `same amount ${formatCad(event.billingAmountCents)} as refund ${lookalike.refundId} on ${target.targetKey} within ${SEMANTIC_DUPLICATE_WINDOW_DAYS} days`,
        event,
      );
    }
  }

  target.refunds.push({
    eventKey,
    refundId: event.refundId,
    amountCents: event.billingAmountCents,
    postedAt: toIso(parseInstant(event.postedAt)),
  });
  target.refundBaseCents += event.billingAmountCents;

  return rebalanceTarget(
    run,
    target,
    eventKey,
    event.postedAt,
    `Refund ${formatCad(event.billingAmountCents)}`,
    event.billingAmountCents,
  );
}
