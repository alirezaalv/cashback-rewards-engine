# Decisions

The 12 rules the engine applies. **Every one is my design assumption and needs sign-off from Neo.** None is Neo's documented behaviour. Neo's public pages say a category switch "takes effect immediately" and that rewards may be "fully or partially rescinded" on a refund. They say nothing more specific.

Case numbers (S01, S02 …) link to worked examples in [`cases/`](../cases/README.md).

| # | Question | What the engine does | Sign-off |
|---|---|---|---|
| [DR-01](#dr-01) | Which plan applies to a purchase? | The plan the customer was on at purchase time | Product, Finance, Support |
| [DR-02](#dr-02) | What counts as "purchase time"? | Authorization time; if missing, the merchant's date; if missing, a person decides | Product, Support |
| [DR-03](#dr-03) | In what order is the monthly cap used up? | In the order events arrive; earlier amounts are never changed | Finance |
| [DR-04](#dr-04) | How does a refund reverse capped cashback? | In proportion to the amount refunded | Finance, Product |
| [DR-05](#dr-05) | Does switching plan reset the cap? | No | Product, Finance |
| [DR-06](#dr-06) | Does a refund give cap room back? | No | Finance |
| [DR-07](#dr-07) | When is a reversal booked? | On the refund date; the balance can go negative | Finance, Collections |
| [DR-08](#dr-08) | How is cashback rounded? | To the nearest cent, half up, once per purchase | Finance |
| [DR-09](#dr-09) | Can a plan's rates be edited? | No. A new version is published; old purchases keep their rate | Product, Engineering |
| [DR-10](#dr-10) | How long is the switch cooldown? | 90 calendar days in Edmonton time | Product |
| [DR-11](#dr-11) | How are chargebacks handled? | Like refunds, and the same cashback is never reversed twice | Finance, Disputes |
| [DR-12](#dr-12) | What about duplicate or unlinked refunds? | Exact repeats are ignored; doubtful ones wait for a person | Ops, Finance |

<a id="dr-01"></a>
## DR-01: Which plan applies to a purchase?

**In short:** the plan the customer was on when they made the purchase, even if they switch before it posts.

- **Why it needs deciding.** Neo says a switch "takes effect immediately" but not what happens to a purchase that is still pending at that moment.
- **Rule.** The plan in force at the purchase time applies ([DR-02](#dr-02) defines purchase time). A switch counts from exactly its own timestamp.
- **Example (S01).** $72 purchase at 09:55, switch at 10:00. Purchase time gives $2.88 − $1.00 = **$1.88**. Posting time would give $0.72 − $0.25 = **$0.47**. `simulatePolicy` shows this difference for any account without saving anything.
- **Other options.** The plan at posting time.
- **Sign-off.** Product (what the customer was promised), Finance (cost), Support (what we tell customers).

<a id="dr-02"></a>
## DR-02: What counts as "purchase time"?

**In short:** the authorization time. If there is none, the merchant's date. If there is neither, a person decides and nothing is earned until then.

- **Why it needs deciding.** Some purchases post with no authorization, and some carry only a date, which can be a day off from Edmonton time.
- **Rule.** In order: (1) the time of the original authorization (a later top-up of the authorization does not change it); (2) the merchant's local date and time on the posted record; (3) neither, so the purchase is held for review. If only a date is known and a plan switch happened within a day either side, the customer gets the **higher** of the two plans' cashback.
- **Example (S04).** $50 grocery purchase with only a date, on switch day: the 4% plan gives $2.00, the flat plan $0.50, so **$2.00** applies. **(S08)** no authorization and no date: held.
- **Other options.** Always use the posting date; send every unclear case to a person.
- **Sign-off.** Product, Support.

<a id="dr-03"></a>
## DR-03: In what order is the monthly cap used up?

**In short:** in the order events reach the engine. An amount already shown to a customer is never recalculated.

- **Rule.** Each event gets a sequence number per account as it is saved. Cap room is used in that order, within the calendar month of the purchase time.
- **Consequence.** Two customers with identical spending can earn slightly different amounts if their purchases post in a different order. Accepted, because the alternative changes amounts customers have already seen.
- **Other options.** Re-sort by purchase time and restate the month.
- **Sign-off.** Finance.

<a id="dr-04"></a>
## DR-04: How does a refund reverse capped cashback?

**In short:** in proportion. Refund 40% of the purchase, lose 40% of its cashback.

- **Rule.** Reversal = cashback earned × amount refunded ÷ amount posted.
- **Example (S02).** A $100 purchase earned $2.50 ($50 at 4% under the cap, $50 at 1% over it). A $40 refund reverses **$1.00**.
- **Other options.** Take back the 1% part first ($0.40, kinder to the customer) or the 4% part first ($1.60, kinder to the program).
- **Sign-off.** Finance, Product.

<a id="dr-05"></a>
## DR-05: Does switching plan reset the cap?

**In short:** no. The cap counts spending per category per calendar month, whatever plan the customer is on.

- **Example.** $900 of groceries under one plan leaves $100 of room under the next plan's $1,000 grocery cap (test: "does not reset cap usage when the customer switches plans mid-month").
- **Other options.** Reset on switch, which lets a customer switch to get a fresh cap.
- **Sign-off.** Product, Finance.

<a id="dr-06"></a>
## DR-06: Does a refund give cap room back?

**In short:** no. A refund takes back cashback but the spending still counts toward the cap.

- **Example (S02).** After both refunds, December grocery spending still counts as $1,050.
- **Other options.** Give the room back, which would mean recalculating later purchases in the month (against [DR-03](#dr-03)).
- **Sign-off.** Finance.

<a id="dr-07"></a>
## DR-07: When is a reversal booked?

**In short:** on the day the refund posts, not back in the month of the purchase. If the cashback was already spent, the balance goes negative and is flagged.

- **Why.** Neo's Rewards Policy (March 2024) says reversed rewards are charged to the product, which fits a negative balance.
- **Example (S12).** $4.00 earned in November and redeemed; refunded in December; balance **−$4.00** and a review opens.
- **Other options.** Stop at zero and absorb the loss.
- **Sign-off.** Finance, Collections.

<a id="dr-08"></a>
## DR-08: How is cashback rounded?

**In short:** to the nearest cent, halves up, once per purchase. Refunds are rounded on the running total, so partial refunds never leave a stray cent.

- **Rule.** Cashback = round(sum over rate tiers of cents × rate). Total reversed so far = round(earned × min(refunded, posted) ÷ posted); each refund reverses the difference from what was already reversed. Whole cents and basis points only, no floating point.
- **Example.** A full refund always reverses exactly what was earned, in any number of parts and any order (tested on random inputs).
- **Other options.** Round each refund on its own: three one-third refunds of a 97-cent earn would reverse only 96 cents.
- **Sign-off.** Finance.

<a id="dr-09"></a>
## DR-09: Can a plan's rates be edited?

**In short:** no. Changing rates means publishing a new version that starts in the future. Old purchases and their refunds keep the rate they earned at.

- **Example (S13).** An old system priced a refund at the current 1% instead of the 4% the purchase earned, over-crediting $0.75. Under this rule that cannot happen, because a reversal uses the stored cashback and never recalculates.
- **Other options.** Edit rates in place, which silently changes past refunds.
- **Sign-off.** Product, Engineering.

<a id="dr-10"></a>
## DR-10: How long is the switch cooldown?

**In short:** 90 calendar days in Edmonton time from the last switch. Enrolling does not start a cooldown.

- **Rule.** Also rejected: switching to the plan the customer is already on, and a switch dated before a purchase that has already earned.
- **Example (S14).** Switch on Dec 1 at 10:00; the next is allowed on Mar 1 2027 at 10:00. One second earlier is rejected.
- **Other options.** 90 × 24 hours, which drifts by an hour when the clocks change.
- **Sign-off.** Product.

<a id="dr-11"></a>
## DR-11: How are chargebacks handled?

**In short:** a chargeback takes cashback back like a refund does. If the merchant wins the dispute, the cashback is given back. A chargeback and a refund on the same purchase never both take the same cashback.

- **Rule.** Refunds and open chargebacks on a purchase are added together, capped at the posted amount, and [DR-08](#dr-08) is applied to that total. Anything beyond the posted amount goes to a person.
- **Example (S09).** Earn $4.00, chargeback −$4.00, merchant wins +$4.00, refund −$4.00, second chargeback $0.00 plus a review.
- **Other options.** Ignore chargebacks.
- **Sign-off.** Finance, Disputes.

<a id="dr-12"></a>
## DR-12: What about duplicate or unlinked refunds?

**In short:** the same event delivered twice is ignored. Anything doubtful waits for a person and changes nothing meanwhile.

- **Rule.**
  - Same event id, same content: ignored (S01).
  - Same event id, different content: the first is kept and the conflict is logged (S10).
  - New id, same amount, same purchase, within 3 days: held as a possible duplicate (S11).
  - Refund that names no purchase: held until someone links it.
- **Note.** Event ids are unique across all accounts. An id reused on another account is treated as a conflict, because it points to a mapping error upstream.
- **Other options.** Match refunds to purchases automatically by merchant and amount.
- **Sign-off.** Ops, Finance.
