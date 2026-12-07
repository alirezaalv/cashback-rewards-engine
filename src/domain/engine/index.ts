// The engine: given an account's state and one event, returns the new state and the journal entries.
// It uses no database, clock or randomness, so replaying the same events always gives the same result.
import { PaymentEvent } from '../events';
import { AccountState, JournalEntry, Outcome } from '../state';

import { chargeback, representment } from './disputes';
import { enroll, switchPlan } from './plan-changes';
import { adjustAuth, authorize, clear } from './purchases';
import { refund } from './refunds';
import { decide } from './reviews';
import { EngineContext, Run } from './run';
import { correct, importLegacy, redeem } from './wallet';

export { SEMANTIC_DUPLICATE_WINDOW_DAYS } from './refunds';
export { EngineContext } from './run';

export interface ApplyResult {
  state: AccountState;
  entries: JournalEntry[];
  outcome: Outcome;
}

/** Sends each event type to the file that handles it. */
function dispatch(run: Run, event: PaymentEvent): Outcome {
  switch (event.type) {
    case 'ENROLL': {
      return enroll(run, event);
    }

    case 'SWITCH_PLAN': {
      return switchPlan(run, event);
    }

    case 'AUTHORIZATION': {
      return authorize(run, event);
    }

    case 'AUTH_INCREMENT': {
      return adjustAuth(run, event);
    }

    case 'AUTH_REVERSAL': {
      return adjustAuth(run, event);
    }

    case 'CLEARING': {
      return clear(run, event, {});
    }

    case 'REFUND': {
      return refund(run, event, {});
    }

    case 'CHARGEBACK': {
      return chargeback(run, event);
    }

    case 'REPRESENTMENT': {
      return representment(run, event);
    }

    case 'REDEMPTION': {
      return redeem(run, event);
    }

    case 'CORRECTION': {
      return correct(run, event);
    }

    case 'LEGACY_IMPORT': {
      return importLegacy(run, event);
    }

    case 'REVIEW_DECISION': {
      return decide(run, event);
    }

    default: {
      const exhaustive: never = event;

      throw new Error(`unhandled event ${JSON.stringify(exhaustive)}`);
    }
  }
}

/** Re-runs events that were waiting for something this event just delivered (for example a refund waiting for its purchase). */
function drainReleases(run: Run): string[] {
  const released: string[] = [];

  while (run.releaseQueue.length > 0) {
    const key = run.releaseQueue.shift() as string;
    const ready = run.state.pending.filter((p) => p.waitingFor === key);

    if (ready.length === 0) {
      continue;
    }

    run.state.pending = run.state.pending.filter((p) => p.waitingFor !== key);

    for (const item of ready) {
      released.push(item.eventKey);
      dispatch(run, item.event);
    }
  }

  return released;
}

/**
 * The rewards engine is a pure fold: (state, event, plan versions, policy) -> (state, entries, outcome).
 * No clock, no I/O, no randomness: replaying the stored events in seq order rebuilds the same journal.
 */
export function applyEvent(previous: AccountState, event: PaymentEvent, context: EngineContext): ApplyResult {
  if (event.accountId !== previous.accountId) {
    throw new Error(`event for ${event.accountId} applied to state of ${previous.accountId}`);
  }

  const run = new Run(structuredClone(previous), context);
  const outcome = dispatch(run, event);
  const released = drainReleases(run);

  if (released.length > 0) {
    outcome.released = released;
  }

  return { state: run.state, entries: run.entries, outcome };
}

export function foldEvents(
  accountId: string,
  events: readonly PaymentEvent[],
  context: EngineContext,
  initial: AccountState,
): { state: AccountState; entries: JournalEntry[]; outcomes: Outcome[] } {
  let state = initial;
  const entries: JournalEntry[] = [];
  const outcomes: Outcome[] = [];

  for (const event of events) {
    if (event.accountId !== accountId) {
      continue;
    }

    const result = applyEvent(state, event, context);

    state = result.state;
    entries.push(...result.entries);
    outcomes.push(result.outcome);
  }

  return { state, entries, outcomes };
}
