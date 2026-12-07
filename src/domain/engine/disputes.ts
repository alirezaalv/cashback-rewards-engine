// Chargebacks and representments (DR-11).
import { eventKeyOf, PaymentEvent } from '../events';
import { formatCad } from '../money';
import { Outcome, TargetRecord } from '../state';

import { rebalanceTarget, targetFor } from './rebalance';
import { Run } from './run';

function findChargeback(
  run: Run,
  chargebackId: string,
): { target: TargetRecord; chargeback: TargetRecord['chargebacks'][string] } | undefined {
  for (const target of Object.values(run.state.targets)) {
    const chargeback = target.chargebacks[chargebackId];

    if (chargeback) {
      return { target, chargeback };
    }
  }

  return undefined;
}

export function chargeback(run: Run, event: Extract<PaymentEvent, { type: 'CHARGEBACK' }>): Outcome {
  const eventKey = eventKeyOf(event);

  if (!run.state.clearings[event.clearingId]) {
    run.state.pending.push({ waitingFor: `clearing:${event.clearingId}`, eventKey, event });

    return { status: 'PENDING_MATCH', reason: `waiting for clearing:${event.clearingId}` };
  }

  const target = targetFor(run, `clearing:${event.clearingId}`, [event.clearingId]);

  if (findChargeback(run, event.chargebackId)) {
    return { status: 'REJECTED', reason: 'duplicate_chargeback_id' };
  }

  target.chargebacks[event.chargebackId] = {
    amountCents: event.amountCents,
    representedCents: 0,
    clearingId: event.clearingId,
  };
  target.chargebackBaseCents += event.amountCents;
  run.releaseQueue.push(`chargeback:${event.chargebackId}`);

  return rebalanceTarget(
    run,
    target,
    eventKey,
    event.postedAt,
    `Chargeback ${formatCad(event.amountCents)}`,
    event.amountCents,
  );
}

export function representment(run: Run, event: Extract<PaymentEvent, { type: 'REPRESENTMENT' }>): Outcome {
  const eventKey = eventKeyOf(event);
  const found = findChargeback(run, event.chargebackId);

  if (!found) {
    run.state.pending.push({ waitingFor: `chargeback:${event.chargebackId}`, eventKey, event });

    return { status: 'PENDING_MATCH', reason: `waiting for chargeback:${event.chargebackId}` };
  }

  const { target, chargeback } = found;
  const open = chargeback.amountCents - chargeback.representedCents;
  const applied = Math.min(open, event.amountCents);
  const reviewIds: string[] = [];

  if (event.amountCents > open) {
    reviewIds.push(
      run.openInfoReview(
        'representment_exceeds_chargeback',
        eventKey,
        `representment ${formatCad(event.amountCents)} exceeds open chargeback ${formatCad(open)}`,
      ),
    );
  }

  chargeback.representedCents += applied;
  target.chargebackBaseCents -= applied;

  const outcome = rebalanceTarget(
    run,
    target,
    eventKey,
    event.postedAt,
    `Representment ${formatCad(applied)}`,
    -applied,
  );

  if (reviewIds.length > 0) {
    outcome.reviewIds = [...(outcome.reviewIds ?? []), ...reviewIds];
  }

  return outcome;
}
