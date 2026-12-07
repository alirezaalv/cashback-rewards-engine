/**
 * One-command local run without Docker: starts an in-memory MongoDB replica set, seeds the plan
 * versions plus the S01 and S13 cases, and serves the GraphQL API (Apollo Sandbox at the URL printed).
 */
import path from 'path';

import { MongoMemoryReplSet } from 'mongodb-memory-server';

import { loadCases } from './case-runner';
import { createContainer } from '../src/entrypoints/container';
import { startServer } from '../src/entrypoints/graphql/server';

async function main(): Promise<void> {
  const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  const casesPath = path.resolve('cases/cases.json');
  const container = await createContainer({
    ...process.env,
    MONGO_URI: replSet.getUri(),
    MONGO_DB: 'cashback',
    EXPECTATIONS_PATH: casesPath,
    ALLOW_BACKDATED_INTERNAL_EVENTS: 'true',
  });
  const caseFile = loadCases(casesPath);

  await container.plans.seed(caseFile.planVersions);

  for (const testCase of caseFile.cases.filter((c) => ['S01', 'S13'].includes(c.id))) {
    for (const delivery of testCase.deliveries) {
      await container.ingest.ingest(delivery, {
        deliveredAt: typeof delivery.deliveredAt === 'string' ? delivery.deliveredAt : undefined,
      });
    }
  }

  const { url, stop } = await startServer(container, Number(process.env.PORT ?? 4000));

  console.log(`GraphQL + Apollo Sandbox: ${url}`);
  console.log('Seeded acct_S01 (the $1.88 story) and acct_S13 (legacy mismatch). Ctrl+C to stop.');

  const shutdown = async (): Promise<void> => {
    await stop();
    await container.close();
    await replSet.stop();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
