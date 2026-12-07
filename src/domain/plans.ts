import { z } from 'zod';

import { Bps, Cents } from './money';
import { compareInstants, isBefore } from './time';

/**
 * A plan version is immutable once published (DR-09). Rates are synthetic design assumptions,
 * shaped like Neo's public structure (category rates with monthly caps), not Neo's real numbers.
 */
export const PlanRuleSchema = z.object({
  /** Spend categories this rule covers; ['*'] means every eligible category no other rule lists. */
  categories: z.array(z.string().min(1)).min(1),
  rateBps: z.number().int().min(0).max(10_000),
  monthlyCapCents: z.number().int().positive().nullable().default(null),
  overCapRateBps: z.number().int().min(0).max(10_000).default(0),
});

export const PlanVersionSchema = z.object({
  id: z.string().min(1),
  planCode: z.string().min(1),
  version: z.number().int().positive(),
  name: z.string().min(1),
  effectiveFrom: z.string(),
  rules: z.array(PlanRuleSchema).min(1),
});

export type PlanRule = z.infer<typeof PlanRuleSchema>;
export type PlanVersion = z.infer<typeof PlanVersionSchema>;

export interface PlanAssignment {
  planCode: string;
  effectiveAt: string;
  eventKey: string;
  kind: 'ENROLL' | 'SWITCH';
}

export const WILDCARD = '*';

export function planVersionAt(
  versions: readonly PlanVersion[],
  planCode: string,
  at: string,
): PlanVersion | undefined {
  return versions
    .filter((v) => v.planCode === planCode && !isBefore(at, v.effectiveFrom))
    .sort((a, b) => compareInstants(b.effectiveFrom, a.effectiveFrom) || b.version - a.version)[0];
}

/** The assignment in force at an instant. A switch is effective at exactly its effectiveAt (inclusive). */
export function assignmentAt(assignments: readonly PlanAssignment[], at: string): PlanAssignment | undefined {
  let current: PlanAssignment | undefined;

  for (const assignment of assignments) {
    if (!isBefore(at, assignment.effectiveAt)) {
      current = assignment;
    }
  }

  return current;
}

/** Every plan code in force at some point in [from, to). */
export function planCodesInWindow(
  assignments: readonly PlanAssignment[],
  from: string,
  to: string,
): string[] {
  const codes: string[] = [];
  const atStart = assignmentAt(assignments, from);

  if (atStart) {
    codes.push(atStart.planCode);
  }

  for (const assignment of assignments) {
    if (isBefore(from, assignment.effectiveAt) && isBefore(assignment.effectiveAt, to)) {
      codes.push(assignment.planCode);
    }
  }

  return [...new Set(codes)];
}

export function ruleFor(plan: PlanVersion, category: string): PlanRule | undefined {
  return (
    plan.rules.find((rule) => rule.categories.includes(category)) ??
    plan.rules.find((rule) => rule.categories.includes(WILDCARD))
  );
}

/**
 * Spend already counted against a rule's cap this month (DR-05: usage is tracked per spend category,
 * independent of plan, so a switch does not reset caps).
 */
export function capUsedFor(
  plan: PlanVersion,
  rule: PlanRule,
  monthUsage: Readonly<Record<string, Cents>>,
): Cents {
  if (rule.categories.includes(WILDCARD)) {
    const listed = new Set(plan.rules.flatMap((r) => r.categories).filter((c) => c !== WILDCARD));

    return Object.entries(monthUsage)
      .filter(([category]) => !listed.has(category))
      .reduce((sum, [, used]) => sum + used, 0);
  }

  return rule.categories.reduce((sum, category) => sum + (monthUsage[category] ?? 0), 0);
}

export function describeRule(rule: PlanRule): { rateBps: Bps; capCents: Cents | null; overCapRateBps: Bps } {
  return { rateBps: rule.rateBps, capCents: rule.monthlyCapCents, overCapRateBps: rule.overCapRateBps };
}
