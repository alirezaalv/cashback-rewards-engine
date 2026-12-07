# Architecture

## The four layers

The layout follows the layering rules in Neo's public lint config (`eslint-config-neo`), which the linter enforces.

| Layer | Folder | What it holds |
|---|---|---|
| Domain | `src/domain` | The rules: money, time, plans, the engine. No database, no network |
| Application | `src/application` | Five services: ingest, plans, explanation, reconciliation, simulation |
| Infrastructure | `src/infrastructure` | Storage: MongoDB, and an in-memory copy with the same behaviour |
| Entrypoints | `src/entrypoints` | GraphQL API, Lambda handler, and the wiring between layers |

## What happens to one incoming event

```mermaid
sequenceDiagram
  participant Q as Queue or API
  participant I as Ingest service
  participant DB as MongoDB
  participant E as Engine
  Q->>I: event
  I->>I: check the shape, build its unique key
  I->>DB: start transaction
  I->>DB: seen this key before?
  alt yes
    I->>DB: log it as a duplicate (or a conflict if the content differs)
  else no
    I->>DB: read the account's state
    I->>E: state + event
    E-->>I: new state + journal entries
    I->>DB: save event, journal entries, new state
  end
  I->>DB: commit, or retry if another event got there first
```

- **Duplicates.** The event key (`source:type:sourceEventId`) is unique in the database. If the same event arrives twice at once, one is saved and the other is logged as `DUPLICATE`.
- **Two events for one account at once.** Both try to update the same account record; MongoDB rejects the second, which retries on the fresh state. Monthly cap room is therefore never used twice. Tested with 20 purchases racing for one cap.
- **A crash halfway.** Nothing is visible until commit, so a retry awards the cashback once. Tested by forcing a failure after the journal write.
- **Order.** Each account's events get a sequence number inside the transaction. Replaying them in that order must rebuild the same journal and state exactly (`replayCheck`).

## The engine

A function with no database, clock or randomness: given an account's state and one event, it returns the new state and the journal entries. Everything that changes an account is an event, including plan switches, a person's review decision and manual corrections. That is why replay is exact.

| File in `src/domain/engine/` | Handles |
|---|---|
| `index.ts` | the entry point; sends each event to its handler |
| `plan-changes.ts` | enrolment, plan switch, cooldown |
| `purchases.ts` | authorization (estimate only) and posting (the cashback is earned) |
| `purchase-time.ts` | when a purchase happened ([DR-02](decisions.md#dr-02)) |
| `refunds.ts` | finding the purchase a refund belongs to; duplicate checks |
| `disputes.ts` | chargebacks and representments |
| `rebalance.ts` | how much cashback is reversed after a refund or dispute |
| `wallet.ts` | redemption, correction, imported history |
| `reviews.ts` | a person's decision on a held event |
| `run.ts` | writing a journal entry, opening a review |

The arithmetic is in `src/domain/earn.ts` (rates and caps) and `src/domain/reversal.ts` (refunds).

An event that arrives before the thing it depends on (a refund before its purchase) is kept waiting in the account's state and applied in the same transaction as the event it was waiting for.

## The journal

Entries are only ever added, never edited or deleted. Each entry stores its own working: plan version, purchase time and where it came from, cap month, rate tiers, cap used before and after, and the entries it refers to. The explanation service reads this back and never recalculates.

Each entry is also a balanced pair of accounting lines, checked before saving:

| Movement | Debit | Credit |
|---|---|---|
| Earn, reinstatement, positive correction | `rewards_expense` | `rewards_payable:<account>` |
| Reversal, negative correction | `rewards_payable:<account>` | `rewards_expense` |
| Redemption | `rewards_payable:<account>` | `cash_clearing` |
| Imported history | `legacy_migration` | `rewards_payable:<account>` |

## Reading the journal

- **Explanation.** The journal entries, their stored working and the delivery log for one purchase.
- **Reconciliation.** The journal totals per purchase against expectations that come from somewhere else (hand-written here; a finance-owned source in production). It also checks that every posted purchase has an earn and every refund has an effect or a stated reason. **It does not import the engine**, so an engine bug cannot make both sides agree.
- **Simulation.** The engine run over the stored events under another rule. It is given read access only, and a test confirms the database is unchanged afterwards.

## Not done yet (ranked by risk of a wrong dollar amount)

1. **Matching real processor messages (first to fix).** The engine assumes refunds and chargebacks already point at their purchase. In production that link comes from processor fields and is often missing. Next step: build the adapter against a sample of real messages and measure how many refunds arrive unlinked.
2. **Sign-off on the 12 rules.** They are assumptions; five of them change customer balances (DR-01, DR-03, DR-04, DR-05, DR-07).
3. **Real plan terms.** Rates, caps and merchant categories are made up. Provincial exclusions and balance-based boosts are not modelled.
4. **Access control.** The API has no authentication. Production needs service auth for ingest and role-based access for reviews and corrections.
5. **Ageing of held items.** Held and waiting events have no timeout or alert.
6. **Very active accounts.** Every event rewrites one account record, which is correct but limits throughput per account; the record also grows with history.
7. **Imported history.** Imported entries cannot be refunded against yet.
8. **Expectation source.** Reconciliation reads expectations from a file; production needs a finance-owned source and scheduled runs.
9. **Monitoring.** No metrics or traces yet for duplicates, conflicts, retries, the review backlog or reconciliation drift.
10. **Id validation.** Ids are used as record keys, so they must be checked for characters MongoDB does not allow in keys.
