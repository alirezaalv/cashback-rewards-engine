/**
 * Runs every case in cases/cases.json through the real ingest path and writes one Markdown page per case.
 *   npm run cases
 *   npm run cases -- --file path/to/other-cases.json
 * Exits non-zero if any case differs from its hand-written expectation.
 */
import { mkdirSync, writeFileSync } from 'fs';
import path from 'path';

import { ExplanationService } from '../src/application/explanation-service';
import { IngestService } from '../src/application/ingest-service';
import { PlanService } from '../src/application/plan-service';
import { ReconciliationService } from '../src/application/reconciliation-service';
import { CaseServices, loadCases, renderCaseMarkdown, runCase } from './case-runner';
import { SimulationService } from '../src/application/simulation-service';
import { formatCad } from '../src/domain/money';
import { MemoryStore } from '../src/infrastructure/memory/memory-store';

const args = process.argv.slice(2);
const casesPath = path.resolve(
  args[args.indexOf('--file') + 1] && args.includes('--file')
    ? (args[args.indexOf('--file') + 1] as string)
    : 'cases/cases.json',
);
const outDir = path.resolve('cases');
const clock = (): string => '2026-12-31T00:00:00Z';

async function main(): Promise<void> {
  const caseFile = loadCases(casesPath);
  const summary: string[] = [];
  let failures = 0;

  mkdirSync(outDir, { recursive: true });

  for (const testCase of caseFile.cases) {
    const store = new MemoryStore();
    const services: CaseServices & { explanation: ExplanationService } = {
      ingest: new IngestService(store, store, clock),
      plans: new PlanService(store, store, clock),
      reads: store,
      reconciliation: new ReconciliationService(store),
      simulation: new SimulationService(store),
      explanation: new ExplanationService(store),
    };
    const result = await runCase(caseFile, testCase, services);

    writeFileSync(path.join(outDir, `${testCase.id}.md`), renderCaseMarkdown(testCase, result));
    failures += result.passed ? 0 : 1;
    summary.push(
      `| [${testCase.id}](${testCase.id}.md) | ${result.passed ? 'PASS' : 'FAIL'} | ${formatCad(result.actual.walletCents)} | ${
        result.actual.simulation ? formatCad(result.actual.simulation.walletCents) : '-'
      } | ${testCase.title} |`,
    );
    console.log(
      `${result.passed ? 'PASS' : 'FAIL'}  ${testCase.id}  balance ${formatCad(result.actual.walletCents).padStart(8)}  ${testCase.title}`,
    );

    for (const mismatch of result.mismatches) {
      console.log(`      ${mismatch}`);
    }
  }

  writeFileSync(
    path.join(outDir, 'README.md'),
    [
      '# The cases',
      '',
      `${caseFile.cases.length - failures} of ${caseFile.cases.length} match. Each page below shows the events delivered, the journal entries with the reason for each, and the arithmetic worked by hand. Regenerate with \`npm run cases\`.`,
      '',
      '| Case | Result | Balance | Balance if the plan were picked when finalized | Situation |',
      '|---|---|---|---|---|',
      ...summary,
      '',
      '## Reusing `cases.json`',
      '',
      'The file is plain JSON and is not tied to this TypeScript code, so another engine can be checked against it.',
      '',
      '- `planVersions`: made-up plan terms (categories, rate in basis points, monthly cap, rate above the cap).',
      '- `cases[].deliveries`: the events exactly as delivered, in order, including repeats.',
      '- `cases[].expected`: the result of each delivery, the journal entries (kind, purchase, signed cents), the balance and any open reviews.',
      '- `cases[].derivation`: the arithmetic by hand. Expected values were worked out by hand, never produced by the engine.',
      '',
      'To check another engine: replay `deliveries` in order into an empty store and compare with `expected`. The rules behind the numbers are in [docs/decisions.md](../docs/decisions.md).',
      '',
    ].join('\n'),
  );
  console.log(
    `\n${caseFile.cases.length - failures}/${caseFile.cases.length} cases match their hand-written expectations. Pages in ${path.relative(process.cwd(), outDir)}/`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
