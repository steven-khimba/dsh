import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { configuration } from './config.mjs';
import { verifyDatabaseSchema } from './database-schema.mjs';

const environment = process.argv[2] ?? 'staging';
const configPath = resolve(`.wrangler.database-verification-${process.pid}-${randomUUID()}.json`);
let createdConfigPath;
try {
  const { settings, path } = await configuration(environment, configPath);
  createdConfigPath = path;
  await verifyDatabaseSchema(path);
  console.log(`Verified D1 database ${settings.databaseName} against db/schema.sql without changing it.`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  if (createdConfigPath === configPath) await rm(createdConfigPath, { force: true });
}
