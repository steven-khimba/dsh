import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { command } from './config.mjs';
import tablePermissions from '../docs/table-permissions.json' with { type: 'json' };

const retiredTables = new Set(tablePermissions.retiredTables);

export const schemaMetadataQuery = `
SELECT type AS kind, tbl_name AS table_name, name, NULL AS declared_type,
  NULL AS required, NULL AS primary_key, NULL AS default_value, sql AS definition
FROM sqlite_master
WHERE type IN ('table', 'index', 'trigger', 'view') AND substr(name, 1, 7) <> 'sqlite_'
  AND tbl_name <> '_cf_KV'
UNION ALL
SELECT 'column', tbl.name, col.name, upper(col.type), col."notnull", col.pk, col.dflt_value, NULL
FROM sqlite_master AS tbl JOIN pragma_table_info(tbl.name) AS col
WHERE tbl.type = 'table' AND substr(tbl.name, 1, 7) <> 'sqlite_' AND tbl.name <> '_cf_KV'
`.trim();

const metadata = z.array(z.object({
  kind: z.enum(['table', 'index', 'trigger', 'view', 'column']),
  table_name: z.string(),
  name: z.string(),
  declared_type: z.string().nullable(),
  required: z.number().nullable(),
  primary_key: z.number().nullable(),
  default_value: z.string().nullable(),
  definition: z.string().nullable(),
}));
const queryResult = z.tuple([z.object({ success: z.literal(true), results: metadata })]);

const migrationPauseTriggers = new Map(
  [
    ...['estate_campaigns', 'estate_campaign_files', 'estate_campaign_approvals']
      .map(table => ({ table, message: 'Estate campaign migration in progress' })),
    ...['estate_website_pages', 'estate_website_page_versions']
      .map(table => ({ table, message: 'Estate website page migration in progress' })),
  ].flatMap(({ table, message }) =>
    ['insert', 'update', 'delete'].map(operation => {
      const name = `${table}_migration_pause_${operation}`;
      const definition = `CREATE TRIGGER ${name} BEFORE ${operation.toUpperCase()} ON ${table}
BEGIN SELECT RAISE(ABORT,'${message}'); END`;
      return [name, { table, definition }];
    })),
);

function splitTableClauses(definition) {
  const open = definition.indexOf('(');
  const close = definition.lastIndexOf(')');
  if (open < 0 || close < open) return null;
  const clauses = [];
  let start = open + 1;
  let depth = 0;
  let quote = null;
  for (let index = start; index < close; index += 1) {
    const character = definition[index];
    if (quote) {
      if (character === quote) {
        if (quote === "'" && definition[index + 1] === "'") index += 1;
        else quote = null;
      }
    } else if (character === "'" || character === '"' || character === '`') quote = character;
    else if (character === '(') depth += 1;
    else if (character === ')') depth -= 1;
    else if (character === ',' && depth === 0) {
      clauses.push(definition.slice(start, index));
      start = index + 1;
    }
  }
  clauses.push(definition.slice(start, close));
  return clauses;
}

function normaliseSql(sql, kind) {
  if (sql === null) return null;
  const normaliseClause = clause => {
    const tokens = [];
    for (let index = 0; index < clause.length; index += 1) {
      const character = clause[index];
      if (character === "'") {
        let token = character;
        while (index + 1 < clause.length) {
          token += clause[index += 1];
          if (clause[index] !== "'") continue;
          if (clause[index + 1] === "'") token += clause[index += 1];
          else break;
        }
        tokens.push(token);
      } else if (character === '"' || character === '`') {
        let token = '';
        while (index + 1 < clause.length && clause[index + 1] !== character) token += clause[index += 1];
        index += 1;
        tokens.push(token.toLowerCase());
      } else if (/[a-z0-9_$]/i.test(character)) {
        let token = character;
        while (index + 1 < clause.length && /[a-z0-9_$]/i.test(clause[index + 1])) token += clause[index += 1];
        tokens.push(token.toLowerCase());
      } else if (!/\s/.test(character)) {
        const operator = `${character}${clause[index + 1] ?? ''}`;
        if (['<=', '>=', '<>', '!=', '||', '=='].includes(operator)) index += 1;
        tokens.push(operator.length === 2 && ['<=', '>=', '<>', '!=', '||', '=='].includes(operator) ? operator : character);
      }
    }
    return tokens.join(' ');
  };
  if (kind !== 'table') return normaliseClause(sql);
  const clauses = splitTableClauses(sql);
  if (!clauses) return normaliseClause(sql);
  const open = sql.indexOf('(');
  const close = sql.lastIndexOf(')');
  return `${normaliseClause(sql.slice(0, open))} (${clauses.map(normaliseClause).sort().join(' , ')}) ${normaliseClause(sql.slice(close + 1))}`.trim();
}

export function assertDatabaseSchema(schema, actual) {
  const local = new DatabaseSync(':memory:');
  let required;
  try {
    local.exec(schema);
    required = metadata.parse(local.prepare(schemaMetadataQuery).all());
  } finally {
    local.close();
  }

  const key = ({ kind, table_name, name }) => `${kind}:${table_name}:${name}`;
  const supplied = metadata.parse(actual).filter(row => row.table_name !== '_cf_KV');
  const present = new Map(supplied.map(row => [key(row), row]));
  const requiredKeys = new Set(required.map(key));
  const ownedTables = new Set(required.filter(row => row.kind === 'table').map(row => row.name));
  const problems = [];
  for (const name of retiredTables) {
    if ([...present.values()].some(row => row.kind === 'table' && row.name === name)) {
      problems.push(`retired ${name} table remains; delete the incompatible database state before deployment`);
    }
  }
  for (const row of required) {
    const found = present.get(key(row));
    const label = `${row.kind} ${row.kind === 'column' ? `${row.table_name}.` : ''}${row.name}`;
    if (!found) problems.push(`missing ${label}`);
    else if (found.declared_type !== row.declared_type || found.required !== row.required
      || found.primary_key !== row.primary_key || found.default_value !== row.default_value
      || normaliseSql(found.definition, row.kind) !== normaliseSql(row.definition, row.kind)) problems.push(`different definition for ${label}`);
  }
  for (const row of present.values()) {
    if (requiredKeys.has(key(row))) continue;
    // CRM shares this D1 database and owns its directory schema separately.
    // This verifier owns DSH tables and their attached objects, not every
    // persistent object in the shared database.
    if (!ownedTables.has(row.table_name)) continue;
    const pause = row.kind === 'trigger' ? migrationPauseTriggers.get(row.name) : undefined;
    if (pause && row.table_name === pause.table
      && normaliseSql(row.definition, row.kind) === normaliseSql(pause.definition, row.kind)) continue;
    const label = `${row.kind} ${row.kind === 'column' ? `${row.table_name}.` : ''}${row.name}`;
    problems.push(`unexpected ${label}`);
  }
  if (problems.length) throw new Error(`Target D1 schema is incompatible with db/schema.sql: ${problems.join(', ')}.`);
}

/** @param {unknown} actual */
export function assertDatabaseIsEmpty(actual) {
  const objects = metadata.parse(actual)
    .filter(row => row.kind !== 'column' && row.table_name !== '_cf_KV');
  if (!objects.length) return;
  const labels = objects.slice(0, 8).map(row => `${row.kind} ${row.name}`);
  if (objects.length > labels.length) labels.push(`${objects.length - labels.length} more`);
  throw new Error(`Target D1 database is not empty; refusing to initialise it from db/schema.sql. Existing objects: ${labels.join(', ')}. Run npm run db:verify -- <environment> for a read-only compatibility check.`);
}

/** @param {string} configPath */
async function readDatabaseMetadata(configPath, run = command) {
  try {
    const result = run(['node_modules/wrangler/bin/wrangler.js', 'd1', 'execute', 'DB', '--remote', '--config', configPath, '--json', '--command', schemaMetadataQuery], { encoding: 'utf8', stdio: 'pipe' });
    const commandResult = /** @type {{ stdout: string | Buffer }} */ (result);
    return queryResult.parse(JSON.parse(String(commandResult.stdout)))[0].results;
  } catch (error) {
    throw new Error('Could not verify the target D1 schema. Confirm Wrangler access and the configured database binding.', { cause: error });
  }
}

export async function verifyDatabaseIsEmpty(configPath, run = command) {
  assertDatabaseIsEmpty(await readDatabaseMetadata(configPath, run));
}

export async function verifyDatabaseSchema(configPath, run = command) {
  const schema = await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8');
  const actual = await readDatabaseMetadata(configPath, run);
  assertDatabaseSchema(schema, actual);
}
