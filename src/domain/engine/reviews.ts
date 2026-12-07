// Applies a person's decision to an event that was held for review.
import { eventKeyOf, PaymentEvent } from '../events';
import { Outcome, ReviewItem } from '../state';

import { clear } from './purchases';
import { refund } from './refunds';
import { Run } from './run';

function applyHeld(
  run: Run,
  review: ReviewItem,
  held: PaymentEvent,
  decision: Extract<PaymentEvent, { type: 'REVIEW_DECISION' }>,
): Outcome {
  if (held.type === 'CLEARING') {
    if (review.type === 'missing_purchase_time' && !decision.manualPurchaseAt) {
      return { status: 'REJECTED', reason: 'manual_purchase_at_required' };
    }

    return clear(run, held, { manualPurchaseAt: decision.manualPurchaseAt });
  }

  if (held.type === 'REFUND') {
    if (review.type === 'unmatched_refund') {
      if (decision.decision !== 'LINK' || !decision.linkClearingId) {
        return { status: 'REJECTED', reason: 'link_clearing_id_required' };
      }

      if (!run.state.clearings[decision.linkClearingId]) {
        return { status: 'REJECTED', reason: 'unknown_clearing' };
      }

      return refund(run, held, { linkClearingId: decision.linkClearingId, skipDuplicateCheck: true });
    }

    return refund(run, held, { skipDuplicateCheck: true });
  }

  return { status: 'REJECTED', reason: 'review_not_actionable' };
}

export function decide(run: Run, event: Extract<PaymentEvent, { type: 'REVIEW_DECISION' }>): Outcome {
  const review = run.state.reviews.find((r) => r.reviewId === event.reviewId);

  if (!review) {
    return { status: 'REJECTED', reason: 'unknown_review' };
  }

  if (review.status === 'RESOLVED') {
    return { status: 'REJECTED', reason: 'review_already_resolved' };
  }

  const resolve = (): void => {
    review.status = 'RESOLVED';
    review.resolution = {
      decision: event.decision,
      decidedBy: event.decidedBy,
      at: event.at,
      eventKey: eventKeyOf(event),
    };
  };

  if (event.decision === 'DISMISS' || !review.heldEvent) {
    resolve();

    return { status: 'RECORDED', reason: review.heldEvent ? 'held_event_discarded' : 'acknowledged' };
  }

  const held = review.heldEvent;
  const outcome = applyHeld(run, review, held, event);

  if (outcome.status !== 'REJECTED') {
    resolve();
    delete review.heldEvent;
  }

  return outcome;
}
