import path from 'path';

import { loadCases, runCase } from '../../scripts/case-runner';
import { mongoServices } from '../helpers/mongo-wiring';

const caseFile = loadCases(path.join(__dirname, '../../cases/cases.json'));

describe('the 14 cases on MongoDB (real transactions)', () => {
  it.each(caseFile.cases.map((c) => [c.id, c] as const))('%s', async (_id, testCase) => {
    const services = await mongoServices();

    try {
      const result = await runCase(caseFile, testCase, services);

      expect(result.mismatches).toEqual([]);
    } finally {
      await services.store.close();
    }
  });
});
