// Balance movements that are not earned on a purchase: redemption, manual correction, imported history.
import { eventKeyOf, PaymentEvent } from '../events';
import { formatCad } from '../money';
import { Outcome } from '../state';

import { Run } from './run';

export function redeem(run: Run, event: Extract<PaymentEvent, { type: 'REDEMPTION' }>): Outcome {
  if (event.amountCents > run.state.walletCents) {
    return { status: 'REJECTED', reason: 'insufficient_rewards_balance' };
  }

  run.addEntry(eventKeyOf(event), 'REDEMPTION', -event.amountCents, null, event.at, {
    explanation: `Redeemed ${formatCad(event.amountCents)} from the rewards balance.`,
  });

  return { status: 'APPLIED' };
}

export function correct(run: Run, event: Extract<PaymentEvent, { type: 'CORRECTION' }>): Outcome {
  run.addEntry(eventKeyOf(event), 'CORRECTION', event.amountCents, event.purchaseKey ?? null, event.at, {
    explanation: `Correction ${formatCad(event.amountCents)} approved by ${event.approvedBy}: ${event.reason}`,
    references: event.references,
  });

  return { status: 'APPLIED' };
}

export function importLegacy(run: Run, event: Extract<PaymentEvent, { type: 'LEGACY_IMPORT' }>): Outcome {
  for (const legacy of event.entries) {
    run.addEntry(eventKeyOf(event), 'MIGRATED', legacy.amountCents, legacy.purchaseKey, event.at, {
      explanation: `Migrated ${legacy.kind} ${formatCad(legacy.amountCents)} from legacy entry ${legacy.legacyEntryId}${
        legacy.note ? ` (${legacy.note})` : ''
      }. Imported as recorded; not recalculated.`,
      references: [legacy.legacyEntryId],
    });
  }

  return { status: 'APPLIED' };
}
