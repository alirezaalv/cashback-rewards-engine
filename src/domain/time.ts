import { DateTime } from 'luxon';

/** The program's business time zone (DR-10 / cap months). Neo is headquartered in Calgary. */
export const BUSINESS_ZONE = 'America/Edmonton';

export const COOLDOWN_DAYS = 90;

export function parseInstant(iso: string): DateTime {
  const parsed = DateTime.fromISO(iso, { setZone: true });

  if (!parsed.isValid) {
    throw new TypeError(`invalid ISO instant: ${iso}`);
  }

  if (!/(?:Z|[+-]\d{2}:?\d{2})$/.test(iso)) {
    throw new TypeError(`instant must carry a UTC offset: ${iso}`);
  }

  return parsed.toUTC();
}

export function toIso(instant: DateTime): string {
  return instant.toUTC().toISO({ suppressMilliseconds: true }) ?? '';
}

/** Calendar month (YYYY-MM) of an instant in the business zone. */
export function capMonthOf(iso: string): string {
  return parseInstant(iso).setZone(BUSINESS_ZONE).toFormat('yyyy-MM');
}

export function capMonthOfLocalDate(localDate: string): string {
  return localDate.slice(0, 7);
}

export function localDateOf(iso: string): string {
  return parseInstant(iso).setZone(BUSINESS_ZONE).toFormat('yyyy-MM-dd');
}

/**
 * Window of instants a merchant-local date could correspond to, wherever the merchant is
 * (DR-02): from the start of the previous business day to the end of the next one.
 */
export function ambiguityWindow(localDate: string): { from: string; to: string } {
  const day = DateTime.fromISO(localDate, { zone: BUSINESS_ZONE });

  if (!day.isValid) {
    throw new TypeError(`invalid local date: ${localDate}`);
  }

  return {
    from: toIso(day.minus({ days: 1 }).startOf('day')),
    to: toIso(day.plus({ days: 2 }).startOf('day')),
  };
}

/** Representative instant for a merchant-local date: noon in the business zone. */
export function noonOf(localDate: string): string {
  return toIso(DateTime.fromISO(localDate, { zone: BUSINESS_ZONE }).set({ hour: 12 }));
}

/** DR-10: the earliest instant a new switch is allowed, 90 business-zone calendar days later. */
export function cooldownEndsAt(lastSwitchIso: string): string {
  return toIso(parseInstant(lastSwitchIso).setZone(BUSINESS_ZONE).plus({ days: COOLDOWN_DAYS }));
}

export function isBefore(a: string, b: string): boolean {
  return parseInstant(a).toMillis() < parseInstant(b).toMillis();
}

export function compareInstants(a: string, b: string): number {
  return parseInstant(a).toMillis() - parseInstant(b).toMillis();
}

export function daysBetween(a: string, b: string): number {
  return Math.abs(parseInstant(b).diff(parseInstant(a), 'days').days);
}

/** A merchant-local wall-clock time read in the business zone (DST-aware). */
export function localDateTimeToInstant(localDateTime: string): string {
  const local = DateTime.fromISO(localDateTime, { zone: BUSINESS_ZONE });

  if (!local.isValid) {
    throw new TypeError(`invalid local date-time: ${localDateTime}`);
  }

  return toIso(local);
}
