// Recalculates how much cashback is reversed on a purchase after a refund or dispute changes it (DR-04, DR-08).
import { Cents, formatCad } from '../money';
import { cumulativeReversal } from '../reversal';
import { ClearingRecord, EntryKind, Outcome, TargetRecord } from '../state';

import { Run } from './run';

/** Spreads a group reversal over its clearings in proportion to what each still has, remainder by order. */
function allocateToClearings(run: Run, clearings: ClearingRecord[], deltaCents: Cents): void {
  if (clearings.length === 1 && clearings[0]) {
    clearings[0].reversedCents += deltaCents;

    return;
  }

  const remaining = clearings.map((c) =>
    deltaCents > 0 ? c.earnedCents - c.reversedCents : c.reversedCents,
  );
  const total = remaining.reduce((sum, r) => sum + r, 0);
  const magnitude = Math.abs(deltaCents);
  const shares = remaining.map((r) => (total === 0 ? 0 : Math.floor((magnitude * r) / total)));
  let leftover = magnitude - shares.reduce((sum, s) => sum + s, 0);

  for (let index = 0; leftover > 0 && index < clearings.length; index += 1) {
    const room = (remaining[index] ?? 0) - (shares[index] ?? 0);
    const extra = Math.min(room, leftover);

    shares[index] = (shares[index] ?? 0) + extra;
    leftover -= extra;
  }

  clearings.forEach((clearing, index) => {
    clearing.reversedCents += Math.sign(deltaCents) * (shares[index] ?? 0);
  });
}

export function targetFor(run: Run, targetKey: string, clearingIds: string[]): TargetRecord {
  const existing = run.state.targets[targetKey];

  if (existing) {
    // Order/auth groups can grow when later clearings of the same order arrive.
    existing.clearingIds = [...new Set([...existing.clearingIds, ...clearingIds])];

    return existing;
  }

  const created: TargetRecord = {
    targetKey,
    clearingIds: [...clearingIds],
    refundBaseCents: 0,
    chargebackBaseCents: 0,
    reversedCents: 0,
    refunds: [],
    chargebacks: {},
  };

  run.state.targets[targetKey] = created;

  return created;
}

/** Recomputes the cumulative reversal for a target after its refunded base changed. */
export function rebalanceTarget(
  run: Run,
  target: TargetRecord,
  eventKey: string,
  effectiveAt: string,
  label: string,
  baseDeltaCents: Cents,
): Outcome {
  const clearings = target.clearingIds
    .map((id) => run.state.clearings[id])
    .filter((c): c is ClearingRecord => !!c);
  const earned = clearings.reduce((sum, c) => sum + c.earnedCents, 0);
  const posted = clearings.reduce((sum, c) => sum + c.billingAmountCents, 0);
  const available = clearings.reduce((sum, c) => sum + (c.earnedCents - c.reversedCents), 0);
  const baseAfter = target.refundBaseCents + target.chargebackBaseCents;
  const baseBefore = baseAfter - baseDeltaCents;
  const result = cumulativeReversal({
    earnedCents: earned,
    postedCents: posted,
    newBaseCents: baseAfter,
    priorReversedCents: target.reversedCents,
    availableCents: available,
  });
  const reviewIds: string[] = [];

  if (result.excessBaseCents > 0) {
    reviewIds.push(
      run.openInfoReview(
        'refund_exceeds_posted',
        eventKey,
        `refunded base ${formatCad(baseAfter)} exceeds posted ${formatCad(posted)} on ${target.targetKey}; excess ${formatCad(
          result.excessBaseCents,
        )} reverses nothing`,
      ),
    );
  }

  if (result.deltaCents === 0) {
    return {
      status: 'APPLIED',
      reason: 'no_cashback_change',
      reviewIds: reviewIds.length > 0 ? reviewIds : undefined,
    };
  }

  allocateToClearings(run, clearings, result.deltaCents);

  const kind: EntryKind = result.deltaCents > 0 ? 'REVERSAL' : 'REINSTATEMENT';
  const share = `(${formatCad(Math.min(baseAfter, posted))} refunded / ${formatCad(posted)} posted)`;
  const explanation =
    kind === 'REVERSAL'
      ? `${label} on ${target.targetKey}: cumulative reversal = ${formatCad(earned)} x ${share} = ${formatCad(
          result.targetReversedCents,
        )}; already reversed ${formatCad(target.reversedCents)}; this entry reverses ${formatCad(result.deltaCents)}.`
      : `${label} on ${target.targetKey}: refunded base is now ${share}; cumulative reversal is now ${formatCad(
          result.targetReversedCents,
        )}, so ${formatCad(-result.deltaCents)} is reinstated.`;

  run.addEntry(
    eventKey,
    kind,
    -result.deltaCents,
    target.targetKey.startsWith('clearing:') ? (target.clearingIds[0] ?? null) : target.targetKey,
    effectiveAt,
    {
      explanation,
      targetKey: target.targetKey,
      earnedCents: earned,
      postedCents: posted,
      baseBeforeCents: baseBefore,
      baseAfterCents: baseAfter,
      reversedBeforeCents: target.reversedCents,
      reversedAfterCents: result.targetReversedCents,
      references: clearings.map((c) => c.earnEntryId),
    },
  );
  target.reversedCents = result.targetReversedCents;

  return { status: 'APPLIED', reviewIds: reviewIds.length > 0 ? reviewIds : undefined };
}
