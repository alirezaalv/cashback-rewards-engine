import { MongoMemoryReplSet } from 'mongodb-memory-server';

// One single-node replica set for the whole run: MongoDB transactions require a replica set.
export default async function globalSetup(): Promise<void> {
  const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });

  (globalThis as unknown as { __MONGO__: MongoMemoryReplSet }).__MONGO__ = replSet;
  process.env.MONGO_URI = replSet.getUri();
}
