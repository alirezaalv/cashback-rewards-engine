// How much cashback a purchase earns: the rate for its category, split at the monthly cap.
import { Bps, Cents, tierUnits, unitsToCents } from './money';
import { capUsedFor, PlanVersion, ruleFor } from './plans';
import { INELIGIBLE } from './mcc';

export interface EarnTier {
  baseCents: Cents;
  rateBps: Bps;
  label: 'under_cap' | 'over_cap' | 'uncapped';
}

export interface EarnCalculation {
  earnedCents: Cents;
  tiers: EarnTier[];
  ruleCategories: string[];
  capCents: Cents | null;
  capUsedBeforeCents: Cents;
  capUsedAfterCents: Cents;
  ineligible: boolean;
}

/**
 * DR-08: earn = round_half_up( sum over tiers of (base cents x bps) / 10,000 ), once per clearing.
 * Tiers split the amount at the remaining monthly cap headroom.
 */
export function calculateEarn(
  plan: PlanVersion,
  category: string,
  amountCents: Cents,
  monthUsage: Readonly<Record<string, Cents>>,
): EarnCalculation {
  if (category === INELIGIBLE) {
    return {
      earnedCents: 0,
      tiers: [],
      ruleCategories: [],
      capCents: null,
      capUsedBeforeCents: 0,
      capUsedAfterCents: 0,
      ineligible: true,
    };
  }

  const rule = ruleFor(plan, category);

  if (!rule) {
    return {
      earnedCents: 0,
      tiers: [{ baseCents: amountCents, rateBps: 0, label: 'uncapped' }],
      ruleCategories: [],
      capCents: null,
      capUsedBeforeCents: 0,
      capUsedAfterCents: 0,
      ineligible: false,
    };
  }

  const usedBefore = capUsedFor(plan, rule, monthUsage);
  let tiers: EarnTier[];

  if (rule.monthlyCapCents === null) {
    tiers = [{ baseCents: amountCents, rateBps: rule.rateBps, label: 'uncapped' }];
  } else {
    const headroom = Math.max(0, rule.monthlyCapCents - usedBefore);
    const under = Math.min(amountCents, headroom);
    const over = amountCents - under;

    tiers = [];

    if (under > 0) {
      tiers.push({ baseCents: under, rateBps: rule.rateBps, label: 'under_cap' });
    }

    if (over > 0) {
      tiers.push({ baseCents: over, rateBps: rule.overCapRateBps, label: 'over_cap' });
    }
  }

  const units = tiers.reduce((sum, tier) => sum + tierUnits(tier.baseCents, tier.rateBps), 0n);

  return {
    earnedCents: unitsToCents(units),
    tiers,
    ruleCategories: rule.categories,
    capCents: rule.monthlyCapCents,
    capUsedBeforeCents: usedBefore,
    capUsedAfterCents: usedBefore + amountCents,
    ineligible: false,
  };
}
