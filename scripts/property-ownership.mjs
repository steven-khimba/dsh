import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { extname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SOURCE_ROOTS = ['db', 'apps', 'packages', 'runtime', 'scripts'];
const SOURCE_EXTENSIONS = new Set(['.sql', '.ts', '.js', '.mjs', '.mts', '.py']);
const IGNORED_DIRECTORIES = new Set(['node_modules', '.git', '.data', 'dist', 'coverage']);
const MASTER_FIELDS = ['price', 'status', 'revision', 'bedrooms', 'marketing_type'];
const TABLE_ROLES = new Set(['service', 'child', 'snapshot']);

function normaliseSql(value) {
  return value.replace(/\/\*[\s\S]*?\*\//gu, ' ').replace(/--[^\n]*/gu, ' ').replace(/\s+/gu, ' ').trim();
}

function fingerprint(value) {
  return createHash('sha256').update(normaliseSql(value)).digest('hex');
}

async function sourceFiles(root) {
  const files = [];
  async function visit(path) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.isDirectory() && IGNORED_DIRECTORIES.has(entry.name)) continue;
      const target = join(path, entry.name);
      if (entry.isDirectory()) await visit(target);
      else if (SOURCE_EXTENSIONS.has(extname(entry.name))) files.push(target);
    }
  }
  for (const name of SOURCE_ROOTS) {
    try { await visit(join(root, name)); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  }
  return files.sort();
}

function balancedBody(source, start) {
  let depth = 1;
  let quote;
  for (let index = start; index < source.length; index += 1) {
    const character = source[index];
    if (quote) {
      if (character === quote && source[index - 1] !== '\\') quote = undefined;
      continue;
    }
    if (character === "'" || character === '"' || character === '`') { quote = character; continue; }
    if (character === '(') depth += 1;
    else if (character === ')' && --depth === 0) return source.slice(start, index);
  }
  return source.slice(start);
}

function statementBody(source, start) {
  const end = source.indexOf(';', start);
  return source.slice(start, end >= 0 ? end : undefined);
}

export function extractTables(source, sourcePath = '<memory>') {
  const tables = [];
  const pattern = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`[]?([A-Za-z_][A-Za-z0-9_]*)["`\]]?\s*(\(|AS\b)/giu;
  for (const match of source.matchAll(pattern)) {
    const body = match[2] === '('
      ? balancedBody(source, match.index + match[0].length)
      : statementBody(source, match.index + match[0].length);
    const lower = body.toLowerCase();
    const masterFieldCount = MASTER_FIELDS.filter(field => new RegExp(`\\b${field}\\b`, 'u').test(lower)).length;
    tables.push({
      name: match[1].toLowerCase(),
      source: sourcePath,
      masterLike: /\borganisation_id\b/u.test(lower) && /\baddress\b/u.test(lower) && masterFieldCount >= 2,
      propertyRelated: /(?:^|_)(?:property|properties)(?:_|$)/u.test(match[1].toLowerCase()) || /\bproperty_(?:id|revision)\b/iu.test(body),
    });
  }
  return tables;
}

function quotedStatement(source, start) {
  let delimiter;
  for (let index = start - 1; index >= 0; index -= 1) {
    if (['"', "'", '`'].includes(source[index]) && source[index - 1] !== '\\') { delimiter = source[index]; break; }
  }
  if (!delimiter) {
    const end = source.indexOf(';', start);
    return source.slice(start, end >= 0 ? end : undefined);
  }
  for (let index = start; index < source.length; index += 1) {
    if (source[index] === delimiter && source[index - 1] !== '\\') return source.slice(start, index);
  }
  return source.slice(start);
}

export function extractLegacyWriters(source, sourcePath = '<memory>') {
  const writers = [];
  const conflict = String.raw`(?:\s+OR\s+(?:REPLACE|IGNORE|ABORT|FAIL|ROLLBACK))?`;
  const operation = String.raw`(?:INSERT${conflict}\s+INTO|REPLACE\s+INTO|UPDATE${conflict}|DELETE\s+FROM)`;
  const table = String.raw`["\x60\[]?estate_properties["\x60\]]?`;
  const pattern = new RegExp(`\\b(${operation})\\s+${table}\\b`, 'giu');
  for (const match of source.matchAll(pattern)) {
    const statement = sourcePath.endsWith('.sql')
      ? source.slice(match.index, source.indexOf(';', match.index) >= 0 ? source.indexOf(';', match.index) : undefined)
      : quotedStatement(source, match.index);
    writers.push({ source: sourcePath, operation: match[1].toUpperCase().replace(/\s+/gu, ' '), hash: fingerprint(statement) });
  }
  return writers;
}

export function extractDynamicWriters(source, sourcePath = '<memory>') {
  const conflict = String.raw`(?:\s+OR\s+(?:REPLACE|IGNORE|ABORT|FAIL|ROLLBACK))?`;
  const operation = String.raw`(?:INSERT${conflict}\s+INTO|REPLACE\s+INTO|UPDATE${conflict}|DELETE\s+FROM)`;
  return [...source.matchAll(new RegExp(`\\b(${operation})\\s+(?:\\$\\{|\\{[A-Za-z_])`, 'giu'))]
    .map(match => ({ source: sourcePath, operation: match[1].toUpperCase().replace(/\s+/gu, ' ') }));
}

export async function buildPropertyInventory(root) {
  const tables = [];
  const writers = [];
  const dynamicWriters = [];
  const retiredReferences = [];
  for (const file of await sourceFiles(root)) {
    const sourcePath = relative(root, file).replaceAll('\\', '/');
    const content = await readFile(file, 'utf8');
    tables.push(...extractTables(content, sourcePath));
    writers.push(...extractLegacyWriters(content, sourcePath));
    dynamicWriters.push(...extractDynamicWriters(content, sourcePath));
    if (/^(?:apps|packages|runtime)\//u.test(sourcePath) && /\bestate_properties\b/u.test(content)) {
      retiredReferences.push(sourcePath);
    }
  }
  return { tables, writers, dynamicWriters, retiredReferences };
}

function writerKey(writer) {
  return `${writer.source}|${writer.operation}|${writer.hash}`;
}

function counts(values) {
  const result = new Map();
  for (const value of values) result.set(value, (result.get(value) ?? 0) + 1);
  return result;
}

export function auditOwnershipInventory(inventory, policy) {
  const errors = [];
  for (const source of inventory.retiredReferences ?? []) {
    errors.push(`Retired property master ${policy.retiredMaster.table} referenced by runtime source ${source}.`);
  }
  const discovered = new Map();
  for (const table of inventory.tables) {
    const prior = discovered.get(table.name) ?? { name: table.name, sources: new Set(), masterLike: false, propertyRelated: false };
    prior.sources.add(table.source);
    prior.masterLike ||= table.masterLike;
    prior.propertyRelated ||= table.propertyRelated;
    discovered.set(table.name, prior);
  }
  for (const table of discovered.values()) {
    if (table.name === policy.retiredMaster.table) {
      errors.push(`Retired property master ${table.name} must not be recreated.`);
    }
    const classification = policy.tables[table.name];
    if (!classification) {
      errors.push(`Unclassified production table ${table.name} (${[...table.sources].join(', ')}).`);
      continue;
    }
    if (!TABLE_ROLES.has(classification.role)) errors.push(`Unknown ownership role ${classification.role} for ${table.name}.`);
    const expectedSources = new Set(classification.sources ?? []);
    for (const source of table.sources) {
      if (!expectedSources.has(source)) errors.push(`Unreviewed declaration source for ${table.name}: ${source}.`);
    }
    for (const source of expectedSources) {
      if (!table.sources.has(source)) errors.push(`Reviewed declaration source for ${table.name} changed or disappeared: ${source}.`);
    }
    if (table.masterLike) {
      errors.push(`Master-like property table ${table.name} cannot be classified as ${classification.role}.`);
    }

  }
  for (const name of Object.keys(policy.tables)) {
    if (!discovered.has(name)) errors.push(`Reviewed production table ${name} is missing from schema sources.`);
  }
  for (const writer of inventory.dynamicWriters ?? []) {
    errors.push(`Dynamic SQL table writer is not permitted: ${writer.source}|${writer.operation}.`);
  }

  const expectedWriters = counts(policy.retiredMaster.historicalWriters.map(writerKey));
  const actualWriters = counts(inventory.writers.map(writerKey));
  for (const [writer, count] of actualWriters) {
    const expected = expectedWriters.get(writer) ?? 0;
    if (count > expected) errors.push(`Unexpected ${policy.retiredMaster.table} writer occurrence ${writer} (found ${count}, reviewed ${expected}).`);
  }
  for (const [writer, count] of expectedWriters) {
    const actual = actualWriters.get(writer) ?? 0;
    if (actual < count) errors.push(`Reviewed ${policy.retiredMaster.table} writer changed or disappeared: ${writer} (found ${actual}, reviewed ${count}).`);
  }
  return errors;
}

async function auditCrmContract(root, contract) {
  const errors = [];
  const gateway = await readFile(join(root, contract.gatewaySource), 'utf8');
  const client = await readFile(join(root, contract.clientSource), 'utf8');
  if (!gateway.includes(contract.remoteOperationPrefix)) errors.push('CRM wiring tripwire: gateway no longer forwards the reviewed remote property operation prefix.');
  for (const operation of contract.humanMutationOperations) {
    if (!gateway.includes(`'${operation}'`)) errors.push(`CRM wiring tripwire: reviewed human mutation operation ${operation} is missing.`);
  }
  for (const operation of contract.readOperations) {
    if (!client.includes(`'${operation}'`)) errors.push(`CRM wiring tripwire: property client no longer uses reviewed read operation ${operation}.`);
  }
  return errors;
}

export async function auditPropertyOwnership(root, policy) {
  const inventory = await buildPropertyInventory(root);
  return [...auditOwnershipInventory(inventory, policy), ...await auditCrmContract(root, policy.crmAuthority)];
}

async function main() {
  const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const inventory = await buildPropertyInventory(root);
  if (process.argv.includes('--print-inventory')) {
    process.stdout.write(`${JSON.stringify(inventory, null, 2)}\n`);
    return;
  }
  const policy = JSON.parse(await readFile(join(root, 'docs/property-ownership.json'), 'utf8'));
  const errors = [...auditOwnershipInventory(inventory, policy), ...await auditCrmContract(root, policy.crmAuthority)];
  if (errors.length) {
    process.stderr.write(`Property ownership check failed:\n${errors.map(error => `- ${error}`).join('\n')}\n`);
    process.exitCode = 1;
  } else process.stdout.write('Property ownership inventory is consistent.\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
