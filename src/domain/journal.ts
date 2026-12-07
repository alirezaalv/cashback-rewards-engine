import { Cents } from './money';
import { EntryKind, JournalLine } from './state';

/**
 * Double-entry view of every rewards movement. The customer's rewards balance is a liability
 * (rewards_payable:<account>); earning cashback is an expense to the program.
 *   EARN / REINSTATEMENT / positive CORRECTION : Dr rewards_expense       Cr rewards_payable:<acct>
 *   REVERSAL / negative CORRECTION              : Dr rewards_payable:<acct> Cr rewards_expense
 *   REDEMPTION                                  : Dr rewards_payable:<acct> Cr cash_clearing
 *   MIGRATED                                    : Dr legacy_migration       Cr rewards_payable:<acct> (or reverse)
 */
export const LEDGER = {
  expense: 'rewards_expense',
  cash: 'cash_clearing',
  migration: 'legacy_migration',
  payable: (accountId: string): string => `rewards_payable:${accountId}`,
};

export function linesFor(kind: EntryKind, amountCents: Cents, accountId: string): JournalLine[] {
  if (amountCents === 0) {
    return [];
  }

  const payable = LEDGER.payable(accountId);
  const magnitude = Math.abs(amountCents);
  let counterparty: string = LEDGER.expense;

  if (kind === 'REDEMPTION') {
    counterparty = LEDGER.cash;
  } else if (kind === 'MIGRATED') {
    counterparty = LEDGER.migration;
  }

  if (amountCents > 0) {
    return [
      { ledgerAccount: counterparty, debitCents: magnitude, creditCents: 0 },
      { ledgerAccount: payable, debitCents: 0, creditCents: magnitude },
    ];
  }

  return [
    { ledgerAccount: payable, debitCents: magnitude, creditCents: 0 },
    { ledgerAccount: counterparty, debitCents: 0, creditCents: magnitude },
  ];
}

export function isBalanced(lines: readonly JournalLine[]): boolean {
  const debits = lines.reduce((sum, line) => sum + line.debitCents, 0);
  const credits = lines.reduce((sum, line) => sum + line.creditCents, 0);

  return debits === credits;
}
