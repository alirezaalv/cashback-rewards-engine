# The cases

14 of 14 match. Each page below shows the events delivered, the journal entries with the reason for each, and the arithmetic worked by hand. Regenerate with `npm run cases`.

| Case | Result | Balance | Balance if the plan were picked when finalized | Situation |
|---|---|---|---|---|
| [S01](S01.md) | PASS | $1.88 | $0.47 | Why did this customer earn $1.88? A plan switch before the purchase is finalized, a partial refund, and the same refund sent twice |
| [S02](S02.md) | PASS | $38.00 | $38.00 | A purchase goes over the monthly cap, then is refunded in two parts |
| [S03](S03.md) | PASS | $44.10 | $41.70 | A late-night purchase on the last day of the month: which month's cap it uses |
| [S04](S04.md) | PASS | $2.50 | $1.00 | A purchase with a date but no time, on the day of a plan switch |
| [S05](S05.md) | PASS | $1.20 | - | A refund arrives before its purchase |
| [S06](S06.md) | PASS | $0.00 | - | A refund is larger than the purchase |
| [S07](S07.md) | PASS | $6.00 | - | One order shipped in two parts, then refunded as one |
| [S08](S08.md) | PASS | $0.90 | - | A purchase with no approval step, a store type that earns nothing, and a purchase with no time at all |
| [S09](S09.md) | PASS | $0.00 | - | A dispute, the store wins it, a refund, then a second dispute |
| [S10](S10.md) | PASS | $1.88 | - | The same message sent again with a different amount |
| [S11](S11.md) | PASS | $0.88 | - | A second refund for the same amount within 3 days |
| [S12](S12.md) | PASS | -$4.00 | - | A refund after the cashback was already spent |
| [S13](S13.md) | PASS | $2.63 | - | A history from an older system with a pricing error |
| [S14](S14.md) | PASS | $0.00 | - | A second plan switch inside the 90-day wait |

## Reusing `cases.json`

The file is plain JSON and is not tied to this TypeScript code, so another engine can be checked against it.

- `planVersions`: made-up plan terms (categories, rate in basis points, monthly cap, rate above the cap).
- `cases[].deliveries`: the events exactly as delivered, in order, including repeats.
- `cases[].expected`: the result of each delivery, the journal entries (kind, purchase, signed cents), the balance and any open reviews.
- `cases[].derivation`: the arithmetic by hand. Expected values were worked out by hand, never produced by the engine.

To check another engine: replay `deliveries` in order into an empty store and compare with `expected`. The rules behind the numbers are in [docs/decisions.md](../docs/decisions.md).
