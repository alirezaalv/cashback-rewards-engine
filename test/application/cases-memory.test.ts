import path from 'path';

import { loadCases, runCase } from '../../scripts/case-runner';
import { memoryServices } from '../helpers/memory-wiring';

const caseFile = loadCases(path.join(__dirname, '../../cases/cases.json'));

describe('the 14 cases on the in-memory store', () => {
  it.each(caseFile.cases.map((c) => [c.id, c] as const))('%s', async (_id, testCase) => {
    const result = await runCase(caseFile, testCase, memoryServices());

    expect(result.mismatches).toEqual([]);
  });
});
