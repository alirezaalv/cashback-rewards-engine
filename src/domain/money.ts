/**
 * Money is integer cents. Rates are integer basis points (1 bp = 0.01%).
 * All division goes through BigInt so intermediate products never lose precision.
 */
export type Cents = number;
export type Bps = number;

export const BPS_PER_UNIT = 10_000;

export function assertCents(value: number, label = 'amount'): Cents {
  if (!Number.isSafeInteger(value)) {
    throw new TypeError(`${label} must be an integer number of cents, got ${value}`);
  }

  return value;
}

/**
 * Rounds numerator / denominator to the nearest integer, halves away from zero.
 * Works for negative numerators so reinstatements round symmetrically with reversals.
 */
export function divRoundHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) {
    throw new RangeError('denominator must be positive');
  }

  const negative = numerator < 0n;
  const magnitude = negative ? -numerator : numerator;
  const rounded = (2n * magnitude + denominator) / (2n * denominator);

  return negative ? -rounded : rounded;
}

/** Earn on one tier, in "cent-bps" units (cents x bps). Summed across tiers, then rounded once. */
export function tierUnits(baseCents: Cents, rateBps: Bps): bigint {
  return BigInt(assertCents(baseCents, 'tier base')) * BigInt(assertCents(rateBps, 'rate'));
}

export function unitsToCents(units: bigint): Cents {
  return Number(divRoundHalfUp(units, BigInt(BPS_PER_UNIT)));
}

/** round(a * b / c), half up, exact. */
export function mulDivRoundHalfUp(a: Cents, b: Cents, c: Cents): Cents {
  return Number(divRoundHalfUp(BigInt(a) * BigInt(b), BigInt(c)));
}

export function formatCad(cents: Cents): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);

  return `${sign}$${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

export function formatBps(bps: Bps): string {
  return `${(bps / 100).toFixed(2)}%`;
}
