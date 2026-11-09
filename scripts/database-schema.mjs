import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { command } from './config.mjs';

export const schemaMetadataQuery = `
SELECT type AS kind, tbl_name AS table_name, name, NULL AS declared_type,
  NULL AS required, NULL AS primary_key, NULL AS default_value,
  CASE WHEN type <> 'table' THEN sql END AS definition
FROM sqlite_master
WHERE type IN ('table', 'index', 'trigger') AND substr(name, 1, 7) <> 'sqlite_'
UNION ALL
SELECT 'column', tbl.name, col.name, upper(col.type), col."notnull", col.pk, col.dflt_value, NULL
FROM sqlite_master AS tbl JOIN pragma_table_info(tbl.name) AS col
WHERE tbl.type = 'table' AND substr(tbl.name, 1, 7) <> 'sqlite_' AND tbl.name NOT GLOB '_cf_*'
`.trim();

const metadata = z.array(z.object({
  kind: z.enum(['table', 'index', 'trigger', 'column']),
  table_name: z.string(),
  name: z.string(),
  declared_type: z.string().nullable(),
  required: z.number().nullable(),
  primary_key: z.number().nullable(),
  default_value: z.string().nullable(),
  definition: z.string().nullable(),
}));
const queryResult = z.tuple([z.object({ success: z.literal(true), results: metadata })]);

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
  const normalise = sql => sql?.replace(/\s+/g, ' ').trim();
  const present = new Map(metadata.parse(actual).map(row => [key(row), row]));
  const problems = [];
  for (const row of required) {
    const found = present.get(key(row));
    const label = `${row.kind} ${row.kind === 'column' ? `${row.table_name}.` : ''}${row.name}`;
    if (!found) problems.push(`missing ${label}`);
    else if (found.declared_type !== row.declared_type || found.required !== row.required
      || found.primary_key !== row.primary_key || found.default_value !== row.default_value
      || normalise(found.definition) !== normalise(row.definition)) problems.push(`different definition for ${label}`);
  }
  if (problems.length) throw new Error(`Target D1 schema is incompatible with db/schema.sql: ${problems.join(', ')}.`);
}

export async function verifyDatabaseSchema(configPath) {
  const schema = await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8');
  let actual;
  try {
    const result = command(['node_modules/wrangler/bin/wrangler.js', 'd1', 'execute', 'DB', '--remote', '--config', configPath, '--json', '--command', schemaMetadataQuery], { encoding: 'utf8', stdio: 'pipe' });
    actual = queryResult.parse(JSON.parse(result.stdout))[0].results;
  } catch (error) {
    throw new Error('Could not verify the target D1 schema. Confirm Wrangler access and the configured database binding.', { cause: error });
  }
  assertDatabaseSchema(schema, actual);
}
