# cashback-rewards-engine

> Independent project. Not affiliated with Neo Financial. All data is made up, and every rule is my own assumption.

This is the back end for a cashback program. It reads card events (a purchase, a refund, a plan switch), works out the cashback, and keeps a record that explains every cent. It is an API only, with no screens, built on Neo's public stack: TypeScript, Node, MongoDB, GraphQL and an AWS Lambda handler.

## The example: why did this customer earn $1.88?

| # | What happens | Cashback |
|---|---|---|
| 1 | 09:55: card approved for $100.00 at a grocer. The customer is on the 4% grocery plan | $0.00 (pending) |
| 2 | 10:00: the customer switches to the 1% plan | |
| 3 | Next day: the purchase is finalized at **$72.00** | $72.00 × 4% = **+$2.88** |
| 4 | The store refunds $25.00 | $2.88 × 25/72 = **−$1.00** |
| 5 | The same refund message arrives a second time | no change |
| | **Balance** | **$1.88** |

The purchase earns 4%, not 1%, because the customer was on the 4% plan when they paid.

## Run it

You need Node 20 or newer. There is no database to install.

```bash
npm install
```

```bash
npm run demo
```

In a few seconds it prints the example above step by step, then the three things below.

## What it does

### 1. It explains every amount

Ask the API about any purchase and it answers from its saved record (shortened here):

> Net cashback is $1.88 (earn $2.88, reversal −$1.00). Purchase at 09:55 falls under the Grocery Category Plan. $72.00 × 4% = $2.88. One repeated delivery changed nothing.

### 2. It shows what a rule choice costs

Neo's help centre says a plan switch "takes effect immediately". It does not say what happens to a purchase that is approved but not yet finalized. There are two ways to read it:

| Which plan counts? | This purchase earns |
|---|---|
| The plan when the customer paid (what this engine does) | **$1.88** |
| The plan when the purchase was finalized | **$0.47** |

That is a $1.41 difference on one purchase. Product, Engineering and Finance should pick one on purpose. The engine can re-run any customer under the other rule, without saving anything, so the cost of each choice can be measured first.

There are 12 choices like this (refunds, monthly caps, rounding, chargebacks, duplicates). Each one is written up with a short answer, a dollar example and who should approve it: [docs/decisions.md](docs/decisions.md).

### 3. It checks its own numbers

Any calculation can have a bug. So a second check, called reconciliation, compares what was recorded with what each purchase *should* have earned, taken from a separate source.

Example ([case S13](cases/S13.md)): a customer history brought over from an older system.

| | Cashback on the purchase |
|---|---|
| Recorded | $2.63 |
| Should be | $1.88 |
| **Found** | **$0.75 too much** |

The older system took back the refund at 1%, although the purchase had earned 4%. Two rules keep this check honest:

- The "should be" number never comes from the engine. If it did, a bug would make both sides agree.
- A mistake is fixed by adding a correcting entry. Nothing already recorded is edited.

## The 14 cases

Each case has a result worked out by hand, and a page that shows the events, what was recorded and the arithmetic.

| Case | Situation | What the engine does |
|---|---|---|
| [S01](cases/S01.md) | The example above | $1.88; the repeated refund changes nothing |
| [S02](cases/S02.md) | A purchase goes over the monthly cap, then is refunded in two parts | Earns at two rates; the refunds take back exactly what was earned |
| [S03](cases/S03.md) | A late-night purchase on the last day of the month | Counts toward the month it was made in, Edmonton time |
| [S04](cases/S04.md) | A purchase with a date but no time, on the day of a plan switch | The customer gets the better of the two plans |
| [S05](cases/S05.md) | A refund arrives before its purchase | Waits, then applies when the purchase arrives |
| [S06](cases/S06.md) | A refund is larger than the purchase | Takes back only what was earned and flags the rest |
| [S07](cases/S07.md) | One order shipped in two parts, refunded as one | Splits the take-back across both parts |
| [S08](cases/S08.md) | A purchase with no approval step, or with no time at all | Uses the store's date; with no time, a person decides |
| [S09](cases/S09.md) | A dispute, the store wins it, a refund, then a second dispute | Never takes the same cashback back twice |
| [S10](cases/S10.md) | The same message sent again with a different amount | Keeps the first one and logs the conflict |
| [S11](cases/S11.md) | A second refund for the same amount within 3 days | Held for a person to check |
| [S12](cases/S12.md) | A refund after the cashback was already spent | Balance goes below zero and is flagged |
| [S13](cases/S13.md) | A history from an older system with a pricing error | The check finds $0.75 too much |
| [S14](cases/S14.md) | A second plan switch inside the 90-day wait | Rejected until day 90 |

`npm test` runs 111 tests. They cover these 14 cases on the real database, hundreds of random event sequences, and failures such as 20 purchases competing for one monthly cap, one refund delivered 10 times at once, and a crash in the middle of saving.

## How it is built

```mermaid
flowchart LR
  IN[Card events] --> ING[Receive<br/>check, drop repeats]
  ING --> ENG[Calculate]
  ENG --> JRN[(Record<br/>add only, never edit)]
  JRN --> EXP[Explain]
  JRN --> REC[Check the numbers]
  ENG -.-> SIM[Try another rule<br/>saves nothing]
```

- Each event is saved all at once or not at all, so a crash cannot pay cashback twice.
- The calculation uses no database and no clock. Running the same events again always gives the same result.
- Money is kept in whole cents, never in decimals that can drift.

| Folder | What is in it |
|---|---|
| [`src/domain`](src/domain) | The rules. Start with [`earn.ts`](src/domain/earn.ts) (rates and caps) and [`reversal.ts`](src/domain/reversal.ts) (refunds), then [`engine/`](src/domain/engine), one small file per kind of event |
| [`src/application`](src/application) | Five services: receive events, manage plans, explain, check the numbers, try another rule |
| [`src/infrastructure`](src/infrastructure) | Storage: MongoDB, plus an in-memory copy for the demo |
| [`src/entrypoints`](src/entrypoints) | The GraphQL API and the Lambda handler |
| [`cases`](cases) | The 14 cases |
| [`docs`](docs) | [Decisions](docs/decisions.md) and [architecture](docs/architecture.md) |

A few words you will see in the code: *authorization* is the card approval, *clearing* is the finalized purchase, the *journal* is the saved record, and a *reversal* is cashback taken back.

## Try the API

```bash
npm start
```

Open http://localhost:4000 and run:

```graphql
query {
  purchaseExplanation(accountId: "acct_S01", purchaseKey: "C1") { net { formatted } summary }
  simulatePolicy(accountId: "acct_S01", policy: POSTING_TIME) { actual { formatted } simulated { formatted } persisted }
  reconciliation(accountId: "acct_S13") { mismatchCount rows { purchaseKey expectedCents recordedCents differenceCents } }
}
```

## What it would need before real use

This runs on made-up data. Three things are missing before it could run on real customers:

1. **Neo's real payment messages.** The engine expects every refund to say which purchase it belongs to. Real refunds often do not.
2. **Neo's approval of the 12 rules.** They are my assumptions, not Neo's policy.
3. **Neo's real rates, caps and store categories.**

The longer list is at the end of [docs/architecture.md](docs/architecture.md).

## Notes

I built this with Claude Code as the coding agent and reviewed it myself. The expected results were worked out by hand first, and the engine was checked against them.

MIT licence.
