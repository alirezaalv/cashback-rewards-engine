import { createHash } from 'crypto';

import { z } from 'zod';

/**
 * Canonical, processor-agnostic events. A processor adapter maps its own messages
 * (auth advice, clearing/IPM record, credit presentment, chargeback) onto these.
 * All amounts are CAD billing amounts in integer cents; all instants carry an offset.
 */
const cents = z.number().int();
const positiveCents = cents.positive();
const instant = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/, 'ISO instant with offset');
const localDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');
const localDateTime = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/, 'local date-time, no offset');
const id = z.string().min(1).max(128);
const mcc = z.string().regex(/^\d{4}$/);

const base = {
  source: id,
  sourceEventId: id,
  accountId: id,
};

export const EnrollSchema = z.object({
  ...base,
  type: z.literal('ENROLL'),
  planCode: id,
  effectiveAt: instant,
});
export const SwitchPlanSchema = z.object({
  ...base,
  type: z.literal('SWITCH_PLAN'),
  planCode: id,
  effectiveAt: instant,
});
export const AuthorizationSchema = z.object({
  ...base,
  type: z.literal('AUTHORIZATION'),
  authId: id,
  amountCents: positiveCents,
  mcc,
  authorizedAt: instant,
  merchant: z.string().optional(),
});
export const AuthIncrementSchema = z.object({
  ...base,
  type: z.literal('AUTH_INCREMENT'),
  authId: id,
  amountCents: positiveCents,
  at: instant,
});
export const AuthReversalSchema = z.object({
  ...base,
  type: z.literal('AUTH_REVERSAL'),
  authId: id,
  amountCents: positiveCents,
  at: instant,
});
export const ClearingSchema = z.object({
  ...base,
  type: z.literal('CLEARING'),
  clearingId: id,
  authId: id.optional(),
  orderRef: id.optional(),
  billingAmountCents: positiveCents,
  mcc,
  transactionLocalDateTime: localDateTime.optional(),
  transactionDate: localDate.optional(),
  postedAt: instant,
  merchant: z.string().optional(),
});
export const RefundSchema = z.object({
  ...base,
  type: z.literal('REFUND'),
  refundId: id,
  clearingId: id.optional(),
  orderRef: id.optional(),
  authId: id.optional(),
  billingAmountCents: positiveCents,
  postedAt: instant,
  merchant: z.string().optional(),
});
export const ChargebackSchema = z.object({
  ...base,
  type: z.literal('CHARGEBACK'),
  chargebackId: id,
  clearingId: id,
  amountCents: positiveCents,
  postedAt: instant,
});
export const RepresentmentSchema = z.object({
  ...base,
  type: z.literal('REPRESENTMENT'),
  representmentId: id,
  chargebackId: id,
  amountCents: positiveCents,
  postedAt: instant,
});
export const RedemptionSchema = z.object({
  ...base,
  type: z.literal('REDEMPTION'),
  amountCents: positiveCents,
  at: instant,
});
export const ReviewDecisionSchema = z.object({
  ...base,
  type: z.literal('REVIEW_DECISION'),
  reviewId: id,
  decision: z.enum(['APPLY', 'DISMISS', 'LINK']),
  linkClearingId: id.optional(),
  manualPurchaseAt: instant.optional(),
  decidedBy: z.string().min(1),
  at: instant,
});
export const CorrectionSchema = z.object({
  ...base,
  type: z.literal('CORRECTION'),
  amountCents: cents.refine((v) => v !== 0, 'correction cannot be zero'),
  purchaseKey: id.optional(),
  reason: z.string().min(1),
  references: z.array(id).default([]),
  approvedBy: z.string().min(1),
  at: instant,
});
export const LegacyImportSchema = z.object({
  ...base,
  type: z.literal('LEGACY_IMPORT'),
  at: instant,
  entries: z
    .array(
      z.object({
        legacyEntryId: id,
        purchaseKey: id,
        kind: z.enum(['EARN', 'REVERSAL']),
        amountCents: cents,
        note: z.string().optional(),
      }),
    )
    .min(1),
});

export const PaymentEventSchema = z.discriminatedUnion('type', [
  EnrollSchema,
  SwitchPlanSchema,
  AuthorizationSchema,
  AuthIncrementSchema,
  AuthReversalSchema,
  ClearingSchema,
  RefundSchema,
  ChargebackSchema,
  RepresentmentSchema,
  RedemptionSchema,
  ReviewDecisionSchema,
  CorrectionSchema,
  LegacyImportSchema,
]);

export type PaymentEvent = z.infer<typeof PaymentEventSchema>;
export type EventType = PaymentEvent['type'];
export type ClearingEvent = z.infer<typeof ClearingSchema>;
export type RefundEvent = z.infer<typeof RefundSchema>;
export type AuthorizationEvent = z.infer<typeof AuthorizationSchema>;

/** Envelope fields vary between deliveries of the same event and are excluded from the payload hash. */
export const ENVELOPE_FIELDS = ['deliveredAt', 'deliveryAttempt', 'traceId', 'receivedAt'] as const;

export function parseEvent(input: unknown): PaymentEvent {
  const stripped =
    input && typeof input === 'object'
      ? Object.fromEntries(
          Object.entries(input as Record<string, unknown>).filter(
            ([key]) => !(ENVELOPE_FIELDS as readonly string[]).includes(key),
          ),
        )
      : input;

  return PaymentEventSchema.parse(stripped);
}

/** Idempotency scope: one business event per (source, type, sourceEventId). */
export function eventKeyOf(event: Pick<PaymentEvent, 'source' | 'type' | 'sourceEventId'>): string {
  return `${event.source}:${event.type}:${event.sourceEventId}`;
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }

  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : (a > b ? 1 : 0)));

    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }

  return JSON.stringify(value);
}

/** Hash of the canonical business payload (sorted keys, envelope removed). */
export function payloadHashOf(event: PaymentEvent): string {
  return createHash('sha256').update(canonicalJson(event)).digest('hex');
}

export function deterministicId(...parts: (string | number)[]): string {
  return createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 24);
}
