import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { extname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SOURCE_ROOTS = ['db', 'apps', 'packages', 'runtime', 'scripts'];
const SOURCE_EXTENSIONS = new Set(['.sql', '.ts', '.js', '.mjs', '.mts', '.py']);
const IGNORED_DIRECTORIES = new Set(['node_modules', '.git', '.data', 'dist', 'coverage', '__pycache__']);
const IGNORED_FILES = new Set(['scripts/table-permissions.mjs']);
const EXPECTED_BASELINE_FINGERPRINT = '88a1c006d0759d501632fbc894f7f3a56ad2674c4c9f3cd5706468076cf241c1';

function normaliseName(value) {
  return value.normalize('NFKC').toLocaleLowerCase('en-US');
}

function normaliseTarget(value) {
  return value.replace(/\s+/gu, ' ').trim();
}

async function sourceFiles(root) {
  const files = [];
  async function visit(path) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.isDirectory() && IGNORED_DIRECTORIES.has(entry.name)) continue;
      const target = join(path, entry.name);
      if (entry.isDirectory()) await visit(target);
      else if (SOURCE_EXTENSIONS.has(extname(entry.name))) {
        const source = relative(root, target).replaceAll('\\', '/');
        if (!IGNORED_FILES.has(source)) files.push({ path: target, source });
      }
    }
  }
  for (const name of SOURCE_ROOTS) {
    try { await visit(join(root, name)); }
    catch (error) { if (error?.code !== 'ENOENT') throw error; }
  }
  return files.sort((left, right) => left.source.localeCompare(right.source));
}

export function extractTableDeclarations(source, sourcePath = '<memory>') {
  const declarations = [];
  const prefix = /\bCREATE\s+(?:(TEMP|TEMPORARY)\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?/giu;
  for (const match of source.matchAll(prefix)) {
    const start = (match.index ?? 0) + match[0].length;
    const rest = source.slice(start);
    const literal = /^(?:"([A-Za-z_][A-Za-z0-9_]*)"|`([A-Za-z_][A-Za-z0-9_]*)`|\[([A-Za-z_][A-Za-z0-9_]*)\]|([A-Za-z_][A-Za-z0-9_]*))\s*(?=\(|AS\b)/iu.exec(rest);
    if (literal) {
      const name = literal.slice(1).find(Boolean);
      declarations.push({ name: normaliseName(name), source: sourcePath, temporary: Boolean(match[1]) });
      continue;
    }
    const dynamic = /^(\$\{[^}]+\}|\{[A-Za-z_][A-Za-z0-9_.]*(?:\([^)]*\))?\}|[A-Za-z_][A-Za-z0-9_.]*\([^\n;]{1,200}\))\s*(?=\(|AS\b)/u.exec(rest);
    if (dynamic) declarations.push({ dynamicTarget: normaliseTarget(dynamic[1]), source: sourcePath, temporary: Boolean(match[1]) });
    else declarations.push({ dynamicTarget: '<unresolved>', source: sourcePath, temporary: Boolean(match[1]) });
  }
  const ormPattern = /\b(?:createTable|create_table|Table)\s*\(\s*(?:"([A-Za-z_][A-Za-z0-9_]*)"|'([A-Za-z_][A-Za-z0-9_]*)'|`([A-Za-z_][A-Za-z0-9_]*)`|(\$\{[^}]+\}|[A-Za-z_][A-Za-z0-9_.]*))/gu;
  for (const match of source.matchAll(ormPattern)) {
    const name = match.slice(1, 4).find(Boolean);
    if (name) declarations.push({ name: normaliseName(name), source: sourcePath, temporary: false });
    else declarations.push({ dynamicTarget: `ORM:${normaliseTarget(match[4])}`, source: sourcePath, temporary: false });
  }
  return declarations;
}

export async function buildTableDeclarationInventory(root) {
  const declarations = [];
  for (const file of await sourceFiles(root)) {
    declarations.push(...extractTableDeclarations(await readFile(file.path, 'utf8'), file.source));
  }
  return declarations;
}

function dynamicKey(declaration) {
  return `${declaration.source}|${declaration.temporary ? 'temporary' : 'permanent'}|${declaration.dynamicTarget}`;
}

function count(values) {
  const result = new Map();
  for (const value of values) result.set(value, (result.get(value) ?? 0) + 1);
  return result;
}

function baselineFingerprint(register) {
  const tables = [...register.baselineTables].map(normaliseName).sort();
  const dynamic = [...(register.baselineDynamicDeclarations ?? [])].sort();
  return createHash('sha256').update(`${tables.join('\n')}\n--dynamic--\n${dynamic.join('\n')}`).digest('hex');
}

function validApproval(approval) {
  return approval && typeof approval.name === 'string'
    && typeof approval.purpose === 'string' && approval.purpose.trim().length >= 10
    && /^\d{4}-\d{2}-\d{2}$/u.test(approval.approvedAt ?? '')
    && typeof approval.userApproval === 'string' && approval.userApproval.trim().length >= 10;
}

export function auditTablePermissions(declarations, register) {
  const errors = [];
  if (baselineFingerprint(register) !== EXPECTED_BASELINE_FINGERPRINT) {
    errors.push('The verified pre-rule table baseline changed. New tables belong in explicit approvals, not the baseline.');
  }
  const baseline = new Set(register.baselineTables.map(normaliseName));
  const approvals = new Map();
  for (const approval of register.approvals ?? []) {
    if (!validApproval(approval)) {
      errors.push(`Invalid table approval entry for ${approval?.name ?? '<unnamed>'}. Record the exact user approval, purpose and date.`);
      continue;
    }
    const name = normaliseName(approval.name);
    if (approvals.has(name)) errors.push(`Duplicate table approval entry for ${name}.`);
    else approvals.set(name, approval);
  }
  for (const declaration of declarations) {
    if ('name' in declaration) {
      if (!baseline.has(declaration.name) && !approvals.has(declaration.name)) {
        errors.push(`New ${declaration.temporary ? 'temporary' : 'permanent'} table ${declaration.name} in ${declaration.source} has no explicit user approval.`);
      }
    }
  }
  const expectedDynamic = count(register.baselineDynamicDeclarations ?? []);
  const actualDynamic = count(declarations.filter(value => 'dynamicTarget' in value).map(dynamicKey));
  for (const [key, occurrences] of actualDynamic) {
    const reviewed = expectedDynamic.get(key) ?? 0;
    if (occurrences > reviewed) {
      errors.push(`New dynamic table declaration ${key} is not permitted (found ${occurrences}, baseline ${reviewed}); use an explicitly approved literal table name.`);
    }
  }
  return errors;
}

/**
 * Authoritative backstop for the regex scanner: execute the canonical
 * schema in SQLite and compare the tables it really creates with what
 * the scanner extracted. Catches declarations hidden from the regex
 * (for example a comment-split CREATE TABLE) and phantom declarations
 * inside string literals. Only db/schema.sql is replayed; the other
 * blind spots are documented in docs/DATA-OWNERSHIP.md.
 */
export async function executedSchemaTables(sql) {
  const { DatabaseSync } = await import('node:sqlite');
  const database = new DatabaseSync(':memory:');
  try {
    database.exec(sql);
    return database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()
      .map(row => normaliseName(String(row.name)));
  } finally {
    database.close();
  }
}

export async function auditCanonicalSchema(sql, register) {
  let executed;
  try {
    executed = await executedSchemaTables(sql);
  } catch (error) {
    return [`Canonical schema db/schema.sql does not execute: ${error instanceof Error ? error.message : String(error)}`];
  }
  const errors = [];
  const permitted = new Set(register.baselineTables.map(normaliseName));
  for (const approval of register.approvals ?? []) if (validApproval(approval)) permitted.add(normaliseName(approval.name));
  const extracted = new Set();
  for (const declaration of extractTableDeclarations(sql, 'db/schema.sql')) {
    if ('name' in declaration) { if (!declaration.temporary) extracted.add(declaration.name); }
    else errors.push(`Canonical schema db/schema.sql contains a table declaration the permission scanner cannot resolve (${declaration.dynamicTarget}); use a literal table name.`);
  }
  for (const name of executed) {
    if (!extracted.has(name)) {
      errors.push(`Canonical schema creates table ${name} that the permission scanner does not see; fix the declaration formatting or the scanner.`);
      if (!permitted.has(name)) errors.push(`New permanent table ${name} in db/schema.sql has no explicit user approval.`);
    }
  }
  for (const name of extracted) {
    if (!executed.includes(name)) errors.push(`Permission scanner reports table ${name} in db/schema.sql but executing the schema does not create it; remove the phantom declaration (comment or string literal).`);
  }
  return errors;
}

export async function auditRepositoryTablePermissions(root, register) {
  const errors = auditTablePermissions(await buildTableDeclarationInventory(root), register);
  let schema;
  try {
    schema = await readFile(join(root, 'db/schema.sql'), 'utf8');
  } catch {
    return [...errors, 'Canonical schema db/schema.sql is missing.'];
  }
  return [...errors, ...await auditCanonicalSchema(schema, register)];
}

async function main() {
  const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const register = JSON.parse(await readFile(join(root, 'docs/table-permissions.json'), 'utf8'));
  const errors = await auditRepositoryTablePermissions(root, register);
  if (errors.length) {
    process.stderr.write(`Table permission check failed:\n${errors.map(error => `- ${error}`).join('\n')}\n`);
    process.exitCode = 1;
  } else process.stdout.write('Table declarations match the explicit-permission register.\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
