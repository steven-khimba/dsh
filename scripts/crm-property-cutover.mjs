import { createHash } from 'node:crypto';
import { chmod, mkdir, open, readFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SOURCE_TABLES = [
  'estate_properties', 'estate_assets', 'estate_campaigns', 'estate_campaign_files',
  'estate_campaign_approvals', 'estate_property_messages', 'estate_history',
  'estate_voice_drafts', 'estate_voice_chunks', 'estate_voice_notes',
  'estate_transcripts', 'estate_draft_material',
];

export const RETAINED_TABLES = SOURCE_TABLES.filter(name => name !== 'estate_properties');

const DROP_ORDER = [
  'estate_campaign_approvals', 'estate_campaign_files', 'estate_transcripts',
  'estate_voice_chunks', 'estate_voice_notes', 'estate_campaigns', 'estate_assets',
  'estate_voice_drafts', 'estate_draft_material', 'estate_history',
  'estate_property_messages', 'estate_properties',
];

const CREATE_ORDER = [
  'estate_assets', 'estate_campaigns', 'estate_draft_material', 'estate_history',
  'estate_property_messages', 'estate_voice_drafts', 'estate_voice_notes',
  'estate_transcripts', 'estate_campaign_files', 'estate_campaign_approvals',
  'estate_voice_chunks',
];

const SOURCE_INDEXES = [
  'estate_properties_org_updated', 'estate_assets_property', 'estate_assets_brand',
  'estate_assets_provenance', 'estate_assets_generated_job', 'estate_history_property',
  'estate_voice_drafts_owner', 'estate_voice_notes_property',
  'estate_draft_material_owner', 'estate_draft_material_expiry',
];

const SOURCE_TRIGGERS = [
  'estate_job_asset_guard', 'estate_asset_storage_quota', 'estate_campaign_storage_quota',
  'estate_voice_draft_chunk_cleanup', 'estate_voice_note_source_deleted',
  'office_drafts_property_deleted', 'estate_draft_material_cleanup',
];

const TARGET_TRIGGERS = SOURCE_TRIGGERS.filter(name => name !== 'office_drafts_property_deleted');
const REVIEWED_SOURCE_FINGERPRINT = 'b8e884fa751a12c79061c90541040545985bb9957b29b9560cee2430f79cd382';
const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const INSERT_PREFIX = {
  estate_assets: 'INSERT INTO "estate_assets"',
  estate_campaigns: 'INSERT INTO "estate_campaigns"',
  estate_campaign_files: 'INSERT INTO "estate_campaign_files"',
  estate_campaign_approvals: 'INSERT INTO "estate_campaign_approvals"',
  estate_property_messages: 'INSERT INTO "estate_property_messages"',
  estate_history: 'INSERT INTO "estate_history"',
  estate_voice_drafts: 'INSERT INTO "estate_voice_drafts"',
  estate_voice_chunks: 'INSERT INTO "estate_voice_chunks"',
  estate_voice_notes: 'INSERT INTO "estate_voice_notes"',
  estate_transcripts: 'INSERT INTO "estate_transcripts"',
  estate_draft_material: 'INSERT INTO "estate_draft_material"',
};

function quotedIdentifier(name) {
  if (!identifier.test(name)) throw new Error(`Unsafe SQL identifier: ${name}`);
  return `"${name}"`;
}

function escapedName(name) {
  return name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function endOfParenthesisedStatement(sql, start) {
  let depth = 1;
  let quote = null;
  for (let index = start; index < sql.length; index += 1) {
    const character = sql[index];
    const next = sql[index + 1];
    if (quote) {
      if (character === quote) {
        if (next === quote) index += 1;
        else quote = null;
      }
      continue;
    }
    if (character === "'" || character === '"' || character === '`') quote = character;
    else if (character === '[') quote = ']';
    else if (character === '(') depth += 1;
    else if (character === ')' && --depth === 0) {
      let end = index + 1;
      while (/\s/u.test(sql[end] ?? '')) end += 1;
      if (sql[end] === ';') end += 1;
      return end;
    }
  }
  throw new Error('Unterminated table definition.');
}

function endOfSimpleStatement(sql, start) {
  let quote = null;
  for (let index = start; index < sql.length; index += 1) {
    const character = sql[index];
    const next = sql[index + 1];
    if (quote) {
      if (character === quote) {
        if (next === quote) index += 1;
        else quote = null;
      }
      continue;
    }
    if (character === "'" || character === '"' || character === '`') quote = character;
    else if (character === '[') quote = ']';
    else if (character === ';') return index + 1;
  }
  throw new Error('Unterminated SQL statement.');
}

export function extractCreateObject(sql, type, name) {
  if (!['TABLE', 'INDEX', 'TRIGGER'].includes(type) || !identifier.test(name)) throw new Error('Invalid schema object request.');
  const prefix = type === 'INDEX' ? 'CREATE\\s+(?:UNIQUE\\s+)?INDEX' : `CREATE\\s+${type}`;
  const pattern = new RegExp(`${prefix}(?:\\s+IF\\s+NOT\\s+EXISTS)?\\s+["\u0060\\[]?${escapedName(name)}["\u0060\\]]?${type === 'TABLE' ? '\\s*\\(' : '\\b'}`, 'iu');
  const match = pattern.exec(sql);
  if (!match) throw new Error(`Required ${type.toLowerCase()} ${name} is missing.`);
  if (type === 'TABLE') {
    const opening = sql.indexOf('(', match.index + match[0].length - 1);
    return sql.slice(match.index, endOfParenthesisedStatement(sql, opening + 1)).trim();
  }
  if (type === 'TRIGGER') {
    const tail = sql.slice(match.index);
    const end = /\bEND\s*;/giu.exec(tail);
    if (!end) throw new Error(`Trigger ${name} is unterminated.`);
    return tail.slice(0, end.index + end[0].length).trim();
  }
  return sql.slice(match.index, endOfSimpleStatement(sql, match.index)).trim();
}

function normaliseDdl(value) {
  return value.replace(/IF\s+NOT\s+EXISTS/giu, '').replace(/["`\]]/gu, '').replaceAll('[', '')
    .replace(/\s+/gu, ' ').replace(/\s*([(),;])\s*/gu, '$1').trim();
}

function sourceObjects(snapshotSql) {
  return [
    ...SOURCE_TABLES.map(name => ['table', name, extractCreateObject(snapshotSql, 'TABLE', name)]),
    ...SOURCE_INDEXES.map(name => ['index', name, extractCreateObject(snapshotSql, 'INDEX', name)]),
    ...SOURCE_TRIGGERS.map(name => ['trigger', name, extractCreateObject(snapshotSql, 'TRIGGER', name)]),
  ];
}

function assertReviewedSource(snapshotSql) {
  const objects = sourceObjects(snapshotSql);
  const reviewed = objects.map(([type, name, sql]) => [type, name,
    type === 'table' ? normaliseDdl(sql).replace(/;$/u, '') : normaliseDdl(sql)]);
  const fingerprint = createHash('sha256').update(JSON.stringify(reviewed)).digest('hex');
  if (fingerprint !== REVIEWED_SOURCE_FINGERPRINT) {
    throw new Error('The frozen snapshot affected schema does not match the reviewed production predecessor. Stop and re-audit the source schema.');
  }
  return objects;
}

function stripTriggers(sql) {
  let result = sql;
  const starts = [...result.matchAll(/CREATE\s+TRIGGER(?:\s+IF\s+NOT\s+EXISTS)?\s+(?:"|`|\[)?[A-Za-z_][A-Za-z0-9_]*(?:"|`|\])?/giu)]
    .map(match => match.index ?? 0).reverse();
  for (const start of starts) {
    const tail = result.slice(start);
    const end = /\bEND\s*;/giu.exec(tail);
    if (!end) throw new Error('The snapshot contains an unterminated trigger.');
    result = result.slice(0, start) + result.slice(start + end.index + end[0].length);
  }
  return result;
}

function splitSqlStatements(sql) {
  const statements = [];
  let start = 0;
  let quote = null;
  let lineComment = false;
  let blockComment = false;
  for (let index = 0; index < sql.length; index += 1) {
    const character = sql[index];
    const next = sql[index + 1];
    if (lineComment) {
      if (character === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (character === '*' && next === '/') { blockComment = false; index += 1; }
      continue;
    }
    if (quote) {
      if (character === quote) {
        if (next === quote) index += 1;
        else quote = null;
      }
      continue;
    }
    if (character === '-' && next === '-') { lineComment = true; index += 1; }
    else if (character === '/' && next === '*') { blockComment = true; index += 1; }
    else if (character === "'" || character === '"' || character === '`') quote = character;
    else if (character === '[') quote = ']';
    else if (character === ';') {
      const statement = sql.slice(start, index + 1).trim();
      if (statement) statements.push(statement);
      start = index + 1;
    }
  }
  const remainder = sql.slice(start).trim();
  if (remainder) statements.push(remainder);
  return statements;
}

function insertTable(statement) {
  const match = /^INSERT\s+INTO\s+(?:"|`|\[)?([A-Za-z_][A-Za-z0-9_]*)(?:"|`|\])?/iu.exec(statement);
  return match?.[1] ?? null;
}

function tableInfo(db, table) {
  return db.prepare(`PRAGMA table_info(${quotedIdentifier(table)})`).all().map(row => ({
    name: String(row.name), type: String(row.type), notnull: Number(row.notnull),
    defaultValue: row.dflt_value === null ? null : String(row.dflt_value), pk: Number(row.pk),
  }));
}

function primaryKey(columns) {
  const keys = columns.filter(column => column.pk > 0).sort((left, right) => left.pk - right.pk).map(column => column.name);
  if (!keys.length) throw new Error('Every rebuilt table must have an explicit primary key.');
  return keys;
}

function loadSnapshot(snapshotSql, objects) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=OFF;');
  for (const [, , statement] of objects.filter(([type]) => type === 'table')) db.exec(statement);
  const affected = new Set(SOURCE_TABLES);
  for (const statement of splitSqlStatements(stripTriggers(snapshotSql))) {
    const table = insertTable(statement);
    if (table && affected.has(table)) db.exec(statement);
    else if (/^(?:UPDATE|DELETE\s+FROM|REPLACE\s+INTO)\b/iu.test(statement)
      && [...affected].some(name => new RegExp(`\\b${escapedName(name)}\\b`, 'iu').test(statement))) {
      db.close();
      throw new Error('The frozen snapshot mutates an affected table outside plain INSERT statements.');
    }
  }
  return db;
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object' && !(value instanceof Uint8Array)) {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
  }
  return value;
}

export function stableJson(value) {
  return JSON.stringify(stableValue(value));
}

export function propertySourceDigest(row) {
  return createHash('sha256').update(stableJson(row)).digest('hex');
}

function rows(db, table, columns = tableInfo(db, table)) {
  const order = primaryKey(columns).map(quotedIdentifier).join(',');
  return db.prepare(`SELECT * FROM ${quotedIdentifier(table)} ORDER BY ${order}`).all();
}

function validateReceipt(receipt, properties) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)
    || Object.keys(receipt).length !== 1 || !Array.isArray(receipt.properties)) {
    throw new Error('The CRM verification receipt must contain exactly one properties array.');
  }
  const expected = new Map(properties.map(row => [`${row.organisation_id}\n${row.id}`, row]));
  if (receipt.properties.length !== expected.size) throw new Error('The CRM verification receipt does not contain the exact frozen property set.');
  const seen = new Set();
  for (const item of receipt.properties) {
    if (!item || typeof item !== 'object' || Array.isArray(item)
      || Object.keys(item).sort().join(',') !== 'crmId,legacyId,organisationId,sourceDigest') {
      throw new Error('Every CRM receipt property must contain only organisationId, legacyId, crmId and sourceDigest.');
    }
    if (![item.organisationId, item.legacyId, item.crmId].every(value => typeof value === 'string' && value.length > 0)
      || typeof item.sourceDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(item.sourceDigest)) {
      throw new Error('The CRM verification receipt contains an invalid property identity or digest.');
    }
    if (item.crmId !== item.legacyId) throw new Error('CRM property IDs must exactly preserve legacy property IDs.');
    const key = `${item.organisationId}\n${item.legacyId}`;
    if (seen.has(key)) throw new Error('The CRM verification receipt contains a duplicate property.');
    seen.add(key);
    const property = expected.get(key);
    if (!property || propertySourceDigest(property) !== item.sourceDigest) {
      throw new Error('The CRM verification receipt does not match the frozen canonical property row.');
    }
  }
}

function targetDatabase(targetSchemaSql) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=OFF;');
  db.exec(targetSchemaSql);
  db.exec('PRAGMA foreign_keys=OFF;');
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='estate_properties'").get()) {
    db.close();
    throw new Error('The target schema still declares estate_properties.');
  }
  for (const table of RETAINED_TABLES) {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)) {
      db.close();
      throw new Error(`Target schema is missing retained table ${table}.`);
    }
  }
  for (const table of db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
    if (db.prepare(`PRAGMA foreign_key_list(${quotedIdentifier(String(table.name))})`).all().some(row => row.table === 'estate_properties')) {
      db.close();
      throw new Error(`Target table ${table.name} still references estate_properties.`);
    }
  }
  const indexNames = db.prepare(`SELECT name FROM sqlite_schema WHERE type='index' AND sql IS NOT NULL
    AND tbl_name IN (${RETAINED_TABLES.map(() => '?').join(',')}) ORDER BY name`).all(...RETAINED_TABLES).map(row => String(row.name));
  const expectedIndexes = SOURCE_INDEXES.filter(name => name !== 'estate_properties_org_updated').sort();
  if (JSON.stringify(indexNames) !== JSON.stringify(expectedIndexes)) {
    db.close();
    throw new Error('Target retained-table indexes do not match the reviewed cutover closure.');
  }
  const triggerNames = db.prepare(`SELECT name FROM sqlite_schema WHERE type='trigger'
    AND (tbl_name IN (${RETAINED_TABLES.map(() => '?').join(',')}) OR name='estate_job_asset_guard') ORDER BY name`)
    .all(...RETAINED_TABLES).map(row => String(row.name));
  if (JSON.stringify(triggerNames) !== JSON.stringify([...TARGET_TRIGGERS].sort())) {
    db.close();
    throw new Error('Target affected-table triggers do not match the reviewed cutover closure.');
  }
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='office_drafts_property_deleted'").get()) {
    db.close();
    throw new Error('The target schema still contains office_drafts_property_deleted.');
  }
  return db;
}

function assertMatchingColumns(source, target, table) {
  const sourceColumns = tableInfo(source, table);
  const targetColumns = tableInfo(target, table);
  const signature = columns => Object.fromEntries(columns.map(column => [column.name, {
    type: column.type, notnull: column.notnull, defaultValue: column.defaultValue, pk: column.pk,
  }]));
  if (stableJson(signature(sourceColumns)) !== stableJson(signature(targetColumns))) {
    throw new Error(`Target columns for ${table} do not exactly preserve the reviewed source row shape.`);
  }
  return { sourceColumns, targetColumns };
}

function sqlLiteral(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'string') return `'${value.replaceAll("'", "''")}'`;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Non-finite numeric value in snapshot.');
    return String(value);
  }
  if (typeof value === 'bigint') return String(value);
  if (value instanceof Uint8Array) return `X'${Buffer.from(value).toString('hex')}'`;
  throw new Error(`Unsupported SQLite value type: ${typeof value}`);
}

function insertSql(table, columns, row) {
  const prefix = INSERT_PREFIX[table];
  if (!prefix) throw new Error(`Table ${table} is not in the reviewed retained-row restore list.`);
  return `${prefix} (${columns.map(column => quotedIdentifier(column.name)).join(',')}) VALUES (${columns.map(column => sqlLiteral(row[column.name])).join(',')});`;
}

function aggregateSql(table, columns) {
  const values = columns.map(column => quotedIdentifier(column.name)).join(',');
  const order = primaryKey(columns).map(quotedIdentifier).join(',');
  return `SELECT group_concat(row_json,char(10)) FROM (SELECT json_array(${values}) AS row_json FROM ${quotedIdentifier(table)} ORDER BY ${order})`;
}

function aggregateValue(db, table, columns) {
  return db.prepare(aggregateSql(table, columns)).get()?.['group_concat(row_json,char(10))'] ?? null;
}

function abortUnless(condition) {
  return `SELECT CASE WHEN (${condition}) THEN 1 ELSE json_extract('[]','$[') END;`;
}

function objectSql(db, type, name) {
  const row = db.prepare('SELECT sql FROM sqlite_schema WHERE type=? AND name=?').get(type, name);
  if (!row || typeof row.sql !== 'string') throw new Error(`Missing ${type} ${name}.`);
  return row.sql.trim().replace(/;?$/u, ';');
}

export function generateCrmPropertyCutover({ snapshotSql, targetSchemaSql, receipt }) {
  if (typeof snapshotSql !== 'string' || typeof targetSchemaSql !== 'string') throw new Error('Snapshot and target schema SQL are required.');
  const sourceObjectList = assertReviewedSource(snapshotSql);
  const source = loadSnapshot(snapshotSql, sourceObjectList);
  const target = targetDatabase(targetSchemaSql);
  try {
    const sourceColumns = new Map();
    const targetColumns = new Map();
    for (const table of RETAINED_TABLES) {
      const columns = assertMatchingColumns(source, target, table);
      sourceColumns.set(table, columns.sourceColumns);
      targetColumns.set(table, columns.targetColumns);
    }
    validateReceipt(receipt, rows(source, 'estate_properties'));

    const sourceRows = new Map(RETAINED_TABLES.map(table => [table, rows(source, table, sourceColumns.get(table))]));
    for (const table of CREATE_ORDER) {
      for (const row of sourceRows.get(table)) target.exec(insertSql(table, targetColumns.get(table), row));
    }

    const lines = [
      '-- Generated offline from a frozen D1 snapshot and verified CRM import receipt.',
      '-- Import as one D1 SQL file. D1 supplies the transaction; do not wrap this file explicitly.',
      '',
      '-- Refuse a changed live source before destructive work.',
    ];
    for (const [type, name, statement] of sourceObjectList) {
      const liveSql = type === 'table' ? objectSql(source, type, name) : statement;
      lines.push(abortUnless(`(SELECT sql FROM sqlite_schema WHERE type=${sqlLiteral(type)} AND name=${sqlLiteral(name)}) IS ${sqlLiteral(liveSql.replace(/;$/u, '').trim())}`));
    }
    for (const table of SOURCE_TABLES) {
      const columns = tableInfo(source, table);
      lines.push(abortUnless(`(${aggregateSql(table, columns)}) IS ${sqlLiteral(aggregateValue(source, table, columns))}`));
    }

    lines.push('', '-- Disable side-effect and dependency triggers before rebuilding the approved existing tables.');
    for (const trigger of SOURCE_TRIGGERS) lines.push(`DROP TRIGGER ${quotedIdentifier(trigger)};`);
    lines.push('', '-- Drop the complete foreign-key closure, children first.');
    for (const table of DROP_ORDER) lines.push(`DROP TABLE ${quotedIdentifier(table)};`);

    lines.push('', '-- Recreate the retained tables from the reviewed target schema, parents first.');
    for (const table of CREATE_ORDER) lines.push(objectSql(target, 'table', table));
    lines.push('', '-- Restore every retained row with explicit columns and no conflict suppression.');
    for (const table of CREATE_ORDER) {
      for (const row of sourceRows.get(table)) lines.push(insertSql(table, targetColumns.get(table), row));
    }

    lines.push('', '-- Recreate original indexes and the target trigger implementations.');
    for (const index of SOURCE_INDEXES.filter(name => name !== 'estate_properties_org_updated')) lines.push(objectSql(target, 'index', index));
    for (const trigger of TARGET_TRIGGERS) lines.push(objectSql(target, 'trigger', trigger));

    lines.push('', '-- Prove exact retained data, referential integrity and complete removal of the plugin property store.');
    for (const table of RETAINED_TABLES) {
      const columns = targetColumns.get(table);
      lines.push(abortUnless(`(${aggregateSql(table, columns)}) IS ${sqlLiteral(aggregateValue(target, table, columns))}`));
    }
    lines.push(abortUnless("NOT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='estate_properties')"));
    const targetTables = target.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => String(row.name));
    const noLegacyForeignKeys = targetTables.map(table => `NOT EXISTS(SELECT 1 FROM pragma_foreign_key_list(${sqlLiteral(table)}) WHERE "table"='estate_properties')`).join(' AND ');
    lines.push(abortUnless(noLegacyForeignKeys));
    lines.push(abortUnless('NOT EXISTS(SELECT 1 FROM pragma_foreign_key_check)'));
    lines.push('');
    return lines.join('\n');
  } finally {
    source.close();
    target.close();
  }
}

function argumentsFrom(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!['--snapshot', '--schema', '--receipt', '--out'].includes(key) || !value) throw new Error('Usage: crm-property-cutover.mjs --snapshot <final.sql> --schema <schema.sql> --receipt <receipt.json> --out <ignored.sql>');
    result[key.slice(2)] = value;
  }
  if (Object.keys(result).length !== 4) throw new Error('Snapshot, schema, receipt and output paths are required.');
  return result;
}

async function main() {
  const paths = argumentsFrom(process.argv.slice(2));
  const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const output = resolve(paths.out);
  const privateRoot = resolve(root, '.data');
  if (relative(privateRoot, output).startsWith('..') || isAbsolute(relative(privateRoot, output))) {
    throw new Error('The generated SQL must be written beneath the ignored .data directory.');
  }
  const [snapshotSql, targetSchemaSql, receiptText] = await Promise.all([
    readFile(resolve(paths.snapshot), 'utf8'), readFile(resolve(paths.schema), 'utf8'), readFile(resolve(paths.receipt), 'utf8'),
  ]);
  const sql = generateCrmPropertyCutover({ snapshotSql, targetSchemaSql, receipt: JSON.parse(receiptText) });
  await mkdir(dirname(output), { recursive: true });
  const file = await open(output, 'wx', 0o600);
  try { await file.writeFile(sql, 'utf8'); }
  finally { await file.close(); }
  await chmod(output, 0o600);
  process.stdout.write(`Generated private cutover SQL at ${relative(root, output)}.\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch(error => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
