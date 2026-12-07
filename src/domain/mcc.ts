/**
 * Merchant category code → spend category. The category comes from the clearing record (the final
 * record), not the authorization. Codes are real ISO 18245 MCCs; the grouping is a design assumption.
 */
export const INELIGIBLE = 'ineligible';
export const OTHER = 'other';

const MCC_CATEGORIES: Record<string, string> = {
  // grocery
  '5411': 'grocery',
  '5422': 'grocery',
  '5499': 'grocery',
  // gas
  '5541': 'gas',
  '5542': 'gas',
  // dining
  '5812': 'dining',
  '5813': 'dining',
  '5814': 'dining',
  // shopping
  '5311': 'shopping',
  '5651': 'shopping',
  '5732': 'shopping',
  '5942': 'shopping',
  // recurring bills
  '4814': 'recurring',
  '4899': 'recurring',
  '4900': 'recurring',
  // never earn: cash-like, transfers, gambling, government payments
  '4829': INELIGIBLE,
  '6010': INELIGIBLE,
  '6011': INELIGIBLE,
  '6012': INELIGIBLE,
  '6051': INELIGIBLE,
  '7995': INELIGIBLE,
  '9311': INELIGIBLE,
};

export function categoryOf(mcc: string): string {
  return MCC_CATEGORIES[mcc] ?? OTHER;
}
