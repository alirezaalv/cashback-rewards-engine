import { readFileSync } from 'fs';

import { formatCad } from '../src/domain/money';
import { ReadRepositories } from '../src/domain/ports';
import { Policy } from '../src/domain/state';
import { IngestService } from '../src/application/ingest-service';
import { PlanService } from '../src/application/plan-service';
import { ReconciliationService } from '../src/application/reconciliation-service';
import { SimulationService } from '../src/application/simulation-service';

export interface CaseDefinition {
  id: string;
  title: string;
  accountId: string;
  deliveries: Record<string, unknown>[];
  expected: {
    deliveryResults: string[];
    entries: { kind: string; purchaseKey: string | null; amountCents: number }[];
    purchases: Record<string, number>;
    walletCents: number;
    openReviews: string[];
    pendingCount?: number;
    simulation?: { policy: Policy; walletCents: number; purchases: Record<string, number> };
    reconciliation?: { expectedPurchases: Record<string, number>; differences: Record<string, number> };
  };
  derivation: string[];
}

export interface CaseFile {
  schemaVersion: number;
  planVersions: unknown[];
  cases: CaseDefinition[];
}

export interface CaseServices {
  ingest: IngestService;
  plans: PlanService;
  reads: ReadRepositories;
  reconciliation: ReconciliationService;
  simulation: SimulationService;
}

export interface CaseResult {
  id: string;
  title: string;
  passed: boolean;
  mismatches: string[];
  actual: {
    deliveryResults: string[];
    entries: { kind: string; purchaseKey: string | null; amountCents: number; explanation: string }[];
    purchases: Record<string, number>;
    walletCents: number;
    openReviews: string[];
    pendingCount: number;
    simulation?: { walletCents: number; purchases: Record<string, number> };
    reconciliationDifferences?: Record<string, number>;
    replayIdentical: boolean;
  };
}

export function loadCases(path: string): CaseFile {
  return JSON.parse(readFileSync(path, 'utf8')) as CaseFile;
}

const sortedJson = (value: Record<string, number>): string =>
  JSON.stringify(Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))));

/** Runs one case through the real ingest path and compares every observable with the hand-written expectation. */
export async function runCase(
  caseFile: CaseFile,
  testCase: CaseDefinition,
  services: CaseServices,
): Promise<CaseResult> {
  await services.plans.seed(caseFile.planVersions);

  const deliveryResults: string[] = [];

  for (const delivery of testCase.deliveries) {
    const deliveredAt = typeof delivery.deliveredAt === 'string' ? delivery.deliveredAt : undefined;
    const result = await services.ingest.ingest(delivery, { deliveredAt });

    deliveryResults.push(
      result.delivery === 'ACCEPTED' ? (result.outcome?.status ?? 'UNKNOWN') : result.delivery,
    );
  }

  const [journal, state] = await Promise.all([
    services.reads.listJournal(testCase.accountId),
    services.reads.getState(testCase.accountId),
  ]);
  const purchases: Record<string, number> = {};

  for (const entry of journal) {
    if (entry.purchaseKey !== null) {
      purchases[entry.purchaseKey] = (purchases[entry.purchaseKey] ?? 0) + entry.amountCents;
    }
  }

  const replay = await services.simulation.verifyReplay(testCase.accountId);
  const actual: CaseResult['actual'] = {
    deliveryResults,
    entries: journal.map((e) => ({
      kind: e.kind,
      purchaseKey: e.purchaseKey,
      amountCents: e.amountCents,
      explanation: e.calc.explanation,
    })),
    purchases,
    walletCents: journal.reduce((sum, e) => sum + e.amountCents, 0),
    openReviews: (state?.reviews ?? []).filter((r) => r.status === 'OPEN').map((r) => r.type),
    pendingCount: state?.pending.length ?? 0,
    replayIdentical: replay.identical,
  };
  const expected = testCase.expected;
  const mismatches: string[] = [];
  const check = (label: string, want: unknown, got: unknown): void => {
    if (JSON.stringify(want) !== JSON.stringify(got)) {
      mismatches.push(`${label}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
    }
  };

  check('deliveryResults', expected.deliveryResults, actual.deliveryResults);
  check(
    'entries',
    expected.entries,
    actual.entries.map(({ kind, purchaseKey, amountCents }) => ({ kind, purchaseKey, amountCents })),
  );
  check('purchases', sortedJson(expected.purchases), sortedJson(actual.purchases));
  check('walletCents', expected.walletCents, actual.walletCents);
  check('openReviews', [...expected.openReviews].sort(), [...actual.openReviews].sort());

  if (expected.pendingCount !== undefined) {
    check('pendingCount', expected.pendingCount, actual.pendingCount);
  }

  if (!replay.identical) {
    mismatches.push(`replay: ${replay.differences.join('; ')}`);
  }

  if (expected.simulation) {
    const simulation = await services.simulation.compare(testCase.accountId, expected.simulation.policy);
    const simulatedPurchases = Object.fromEntries(
      simulation.purchases.map((p) => [p.purchaseKey, p.simulatedCents]),
    );

    actual.simulation = { walletCents: simulation.simulatedWalletCents, purchases: simulatedPurchases };
    check('simulation.walletCents', expected.simulation.walletCents, simulation.simulatedWalletCents);
    check('simulation.purchases', sortedJson(expected.simulation.purchases), sortedJson(simulatedPurchases));
  }

  const reconciliation = await services.reconciliation.reconcile(testCase.accountId, {
    purchases: expected.reconciliation?.expectedPurchases ?? expected.purchases,
  });
  const differences = Object.fromEntries(
    reconciliation.rows.filter((r) => r.differenceCents !== 0).map((r) => [r.purchaseKey, r.differenceCents]),
  );

  actual.reconciliationDifferences = differences;
  check(
    'reconciliation.differences',
    sortedJson(expected.reconciliation?.differences ?? {}),
    sortedJson(differences),
  );

  if (!reconciliation.checks.journalBalanced) {
    mismatches.push('journal is not balanced');
  }

  if (!reconciliation.checks.stateMatchesJournal) {
    mismatches.push('account state wallet does not equal the journal sum');
  }

  if (
    reconciliation.checks.clearingsWithoutEarn.length > 0 ||
    reconciliation.checks.refundsWithoutEffect.length > 0
  ) {
    mismatches.push(
      `completeness: clearings without earn ${JSON.stringify(reconciliation.checks.clearingsWithoutEarn)}, refunds without effect ${JSON.stringify(
        reconciliation.checks.refundsWithoutEffect,
      )}`,
    );
  }

  return { id: testCase.id, title: testCase.title, passed: mismatches.length === 0, mismatches, actual };
}

/** Plain words for the codes the engine uses. The code is shown beside them so it can be searched for. */
const EVENT_WORDS: Record<string, string> = {
  ENROLL: 'Customer joins a plan',
  SWITCH_PLAN: 'Customer switches plan',
  AUTHORIZATION: 'Card approved',
  AUTH_INCREMENT: 'Approved amount raised',
  AUTH_REVERSAL: 'Approval cancelled',
  CLEARING: 'Purchase finalized',
  REFUND: 'Refund',
  CHARGEBACK: 'Dispute opened',
  REPRESENTMENT: 'Store wins the dispute',
  REDEMPTION: 'Customer spends cashback',
  REVIEW_DECISION: 'A person decides a held event',
  CORRECTION: 'Manual correction',
  LEGACY_IMPORT: 'History imported from an older system',
};

const RESULT_WORDS: Record<string, string> = {
  RECORDED: 'Noted',
  APPLIED: 'Cashback changed',
  NO_EARN: 'No cashback for this kind of purchase',
  PENDING_MATCH: 'Waiting for the event it refers to',
  HELD_FOR_REVIEW: 'Held for a person to check',
  REJECTED: 'Rejected',
  DUPLICATE: 'Ignored, already received',
  PAYLOAD_CONFLICT: 'Ignored, differs from the first copy',
  INVALID: 'Ignored, not a valid event',
};

const ENTRY_WORDS: Record<string, string> = {
  EARN: 'Earned',
  REVERSAL: 'Taken back',
  REINSTATEMENT: 'Given back',
  REDEMPTION: 'Spent',
  CORRECTION: 'Correction',
  MIGRATED: 'Imported',
};

function withCode(words: Record<string, string>, code: string): string {
  return words[code] ? `${words[code]} (\`${code}\`)` : code;
}

export function renderCaseMarkdown(testCase: CaseDefinition, result: CaseResult): string {
  const lines = [
    `# ${testCase.id}: ${testCase.title}`,
    '',
    `**Final balance: ${formatCad(result.actual.walletCents)}.** ${
      result.passed ? 'Matches the result worked out by hand.' : 'DOES NOT match the result worked out by hand.'
    }`,
    '',
    '## What arrived, in order',
    '',
    '| # | Event | Amount | What the engine did |',
    '|---|---|---|---|',
    ...testCase.deliveries.map((d, i) => {
      const amount = (d.billingAmountCents ?? d.amountCents) as number | undefined;

      return `| ${i + 1} | ${EVENT_WORDS[String(d.type)] ?? String(d.type)} | ${
        amount === undefined ? '' : formatCad(amount)
      } | ${withCode(RESULT_WORDS, result.actual.deliveryResults[i] ?? '')} |`;
    }),
    '',
    '## What was recorded',
    '',
    '| Entry | Purchase | Amount | Why |',
    '|---|---|---|---|',
    ...result.actual.entries.map(
      (e) =>
        `| ${withCode(ENTRY_WORDS, e.kind)} | ${e.purchaseKey ?? '-'} | ${formatCad(e.amountCents)} | ${e.explanation.replaceAll('|', '/')} |`,
    ),
    '',
  ];

  if (result.actual.simulation) {
    lines.push(
      '## If the plan were picked when the purchase was finalized',
      '',
      `The balance would be **${formatCad(result.actual.simulation.walletCents)}** instead of ${formatCad(
        result.actual.walletCents,
      )}, a difference of ${formatCad(
        Math.abs(result.actual.walletCents - result.actual.simulation.walletCents),
      )}. This is a what-if run and nothing is saved. See [DR-01](../docs/decisions.md#dr-01).`,
      '',
    );
  }

  if (
    result.actual.reconciliationDifferences &&
    Object.keys(result.actual.reconciliationDifferences).length > 0
  ) {
    lines.push(
      '## What the check found',
      '',
      ...Object.entries(result.actual.reconciliationDifferences).map(
        ([k, v]) => `- Purchase ${k}: ${formatCad(Math.abs(v))} ${v > 0 ? 'too much' : 'too little'} was recorded.`,
      ),
      '',
    );
  }

  if (result.actual.openReviews.length > 0) {
    lines.push('## Waiting for a person', '', ...result.actual.openReviews.map((r) => `- \`${r}\``), '');
  }

  lines.push('## Worked out by hand (amounts in cents)', '', ...testCase.derivation.map((d) => `- ${d}`), '');

  if (!result.passed) {
    lines.push('## Mismatches', '', ...result.mismatches.map((m) => `- ${m}`), '');
  }

  return lines.join('\n');
}
