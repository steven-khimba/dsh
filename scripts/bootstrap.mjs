import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { command, configuration } from './config.mjs';
import { verifyDatabaseIsEmpty, verifyDatabaseSchema } from './database-schema.mjs';
import { isDirectExecution } from './guard-filesystem.mjs';

/**
 * @param {{ databaseName: string }} settings
 * @param {string} configPath
 * @param {typeof command} [run]
 */
export async function initialiseDatabase(settings, configPath, run = command) {
  await verifyDatabaseIsEmpty(configPath, run);
  run(['node_modules/wrangler/bin/wrangler.js', 'd1', 'execute', settings.databaseName, '--remote', '--config', configPath, '--file', 'db/schema.sql']);
  try {
    await verifyDatabaseSchema(configPath, run);
  } catch (error) {
    throw new Error(`D1 schema import completed, but post-import verification failed. Do not rerun db:init until the target database has been inspected. ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

/**
 * @param {string[]} [argv]
 * @param {{ run?: typeof command, configure?: typeof configuration, output?: (message: string) => void }} [dependencies]
 */
export async function bootstrap(argv = process.argv.slice(2), dependencies = {}) {
  const run = dependencies.run ?? command;
  const configure = dependencies.configure ?? configuration;
  const output = dependencies.output ?? console.log;
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { email: { type: 'string' }, name: { type: 'string' }, 'init-database': { type: 'boolean' } },
  });
  const environment = positionals[0] ?? 'staging';
  const configPath = resolve(`.wrangler.bootstrap-${process.pid}-${randomUUID()}.json`);
  let createdConfigPath;
  try {
    const { settings, path } = await configure(environment, configPath);
    createdConfigPath = path;
    if (values['init-database']) {
      await initialiseDatabase(settings, path, run);
      output(`Initialised and verified fresh D1 database ${settings.databaseName} from db/schema.sql.`);
      return;
    }
    if (!values.email?.match(/^[^\s@]+@[^\s@]+\.[^\s@]+$/) || !values.name) {
      throw new Error('Usage: npm run bootstrap -- staging --email owner@company.com --name "Company"');
    }
    const token = randomBytes(32).toString('base64url');
    const digest = createHash('sha256').update(token).digest('base64url');
    const organisation = randomUUID();
    const invitation = randomUUID();
    const time = Math.floor(Date.now() / 1000); // epoch seconds; scripts have no shared now() (gateway security.ts owns the canonical helper)
    /** @param {string} value */
    const quote = value => `'${value.replaceAll("'", "''")}'`;
    const sql = `INSERT INTO organisations(id,name,created_at) VALUES(${quote(organisation)},${quote(values.name)},${time});\nINSERT INTO invitations(id,organisation_id,email,role,token_hash,created_by,expires_at) VALUES(${quote(invitation)},${quote(organisation)},${quote(values.email.toLowerCase())},'owner',${quote(digest)},'deployment-bootstrap',${time + 604800});\n`;
    await mkdir('.data', { recursive: true });
    const file = resolve(`.data/bootstrap-${invitation}.sql`);
    await writeFile(file, sql, { mode: 0o600 });
    try {
      run(['node_modules/wrangler/bin/wrangler.js', 'd1', 'execute', String(settings.databaseName), '--remote', '--config', path, '--file', file]);
    } finally {
      await rm(file, { force: true });
    }
    output(`Owner invitation (share privately with ${values.email}; no email was sent):\n${settings.appOrigin}/?invite=${token}`);
  } finally {
    if (createdConfigPath === configPath) await rm(createdConfigPath, { force: true });
  }
}

/**
 * @param {string[]} [argv]
 * @param {{ run?: typeof command, configure?: typeof configuration, output?: (message: string) => void }} [dependencies]
 * @param {(message: string) => void} [reportError]
 */
export async function bootstrapCli(argv = process.argv.slice(2), dependencies = {}, reportError = console.error) {
  try {
    await bootstrap(argv, dependencies);
    return 0;
  } catch (error) {
    reportError(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (isDirectExecution(import.meta.url)) {
  process.exitCode = await bootstrapCli();
}
