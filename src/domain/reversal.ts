// How much cashback a refund takes back.
import { Cents, mulDivRoundHalfUp } from './money';

export interface ReversalInput {
  /** Cashback earned on the target (one clearing, or the sum over an order's clearings). */
  earnedCents: Cents;
  /** Posted amount of the target. */
  postedCents: Cents;
  /** Net refunded base after this event: refunds + open chargebacks - representments. */
  newBaseCents: Cents;
  /** Cashback already reversed on this target (net of reinstatements). */
  priorReversedCents: Cents;
  /** Upper bound on further reversal across every target that touches the same clearings. */
  availableCents: Cents;
}

export interface ReversalResult {
  /** Positive = take cashback back; negative = reinstate (after a representment). */
  deltaCents: Cents;
  /** Cumulative reversal the target should carry after this event. */
  targetReversedCents: Cents;
  /** Refunded base beyond the posted amount; never reverses anything, goes to review. */
  excessBaseCents: Cents;
}

/**
 * DR-04 / DR-08: cumulative pro-rata reversal.
 *   reversed_total_k = round_half_up( E x min(base_k, P) / P )
 *   delta_k          = reversed_total_k - reversed_total_(k-1)
 * The total is exact at a full refund and independent of refund order, so partial refunds
 * never leave rounding residue and never over-reverse.
 */
export function cumulativeReversal(input: ReversalInput): ReversalResult {
  const { earnedCents, postedCents, priorReversedCents, availableCents } = input;

  if (postedCents <= 0) {
    throw new RangeError('posted amount must be positive');
  }

  const base = Math.max(0, input.newBaseCents);
  const clampedBase = Math.min(base, postedCents);
  const excessBaseCents = base - clampedBase;
  const desiredTotal = mulDivRoundHalfUp(earnedCents, clampedBase, postedCents);
  let deltaCents = desiredTotal - priorReversedCents;

  if (deltaCents > 0) {
    deltaCents = Math.min(deltaCents, Math.max(0, availableCents));
  }

  return { deltaCents, targetReversedCents: priorReversedCents + deltaCents, excessBaseCents };
}
