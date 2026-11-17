import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { collectRepositorySourceFiles, isDirectExecution } from './guard-filesystem.mjs';

const HOSTED_SOURCE = 'packages/hosted-office/src/client/index.ts';
const EMAIL_SOURCE = 'apps/frontend/src/workspace.tsx';
const LEGACY_SOURCE = 'packages/hosted-office/src/client/account-navigation.ts';
const SIDEBAR_OWNER_SOURCES = new Set([HOSTED_SOURCE, EMAIL_SOURCE]);
const SOURCE_ROOTS = ['apps/frontend/src', 'packages/hosted-office/src/client'];
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs']);
const IGNORED_DIRECTORIES = new Set(['node_modules', 'dist', 'coverage']);

const APPROVED_SIDEBAR_IDS = new Set([
  'office-todo',
  'office-today',
  'estate-people',
  'office-calendar',
  'office-website',
  'schedules',
  'dsh-email.workbench',
]);
const RETIRED_TOP_LEVEL_IDS = new Set(['office-files', 'office-chats', 'office-connections']);
const RETIRED_TOP_LEVEL_LABELS = new Set(['files', 'chats', 'connections']);
const SHARED_MAILBOX_LABEL = '`↳ $' + '{address.label}`';
const APPROVED_DYNAMIC_SIDEBAR_IDS = new Map([
  [`${HOSTED_SOURCE}|item.id`, 'The item is supplied by the audited navigation and agencyNavigation arrays.'],
  [`${EMAIL_SOURCE}|panelId(address.id)`, 'Shared mailboxes are children of the audited Email destination.'],
]);
const EXPECTED_SIDEBAR_IDS = new Map([
  ['office-todo', 1],
  ['estate-people', 1],
  ['item.id', 1],
  ['office-calendar', 1],
  ['schedules', 1],
  ['office-today', 1],
  ['office-website', 1],
  ['dsh-email.workbench', 1],
  ['panelId(address.id)', 1],
]);

const REQUIRED_LEGACY_REDIRECTS = [
  { id: 'office-files', section: 'today', label: 'Files', redirect: 'office-today', destination: '#work/files' },
  { id: 'office-email', section: 'email', label: 'Email', redirect: 'dsh-email.workbench' },
  { id: 'office-chats', section: 'today', label: 'Today', redirect: 'office-today', destination: '#today' },
  { id: 'estate-catalogue', section: 'properties', label: 'Properties', redirect: 'estate-properties', destination: '#properties' },
  { id: 'office-connections', section: 'settings', label: 'Settings', redirect: 'office-settings', destination: '#settings' },
];

function propertyName(property) {
  const name = property.name;
  if (name && (ts.isIdentifier(name) || ts.isStringLiteral(name))) return name.text;
  return undefined;
}

function constStrings(sourceFile) {
  const values = new Map();
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.initializer && ts.isStringLiteral(declaration.initializer)) {
        values.set(declaration.name.text, declaration.initializer.text);
      }
    }
  }
  return values;
}

function expressionValue(expression, constants) {
  if (!expression) return undefined;
  if (ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression)) return expression.text;
  if (ts.isIdentifier(expression)) return constants.get(expression.text) ?? expression.getText();
  if (ts.isArrowFunction(expression)) return expressionValue(expression.body, constants);
  return expression.getText();
}

function objectRecord(node, constants, source) {
  const record = { source };
  for (const property of node.properties) {
    if (!ts.isPropertyAssignment(property) && !ts.isMethodDeclaration(property)) continue;
    const name = propertyName(property);
    if (!name || ts.isMethodDeclaration(property)) continue;
    const value = expressionValue(property.initializer, constants);
    if (value !== undefined) record[name] = value;
  }
  return record;
}

function namedArray(sourceFile, constants, source, name) {
  const records = [];
  function visit(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)
      && node.name.text === name && node.initializer) {
      let expression = node.initializer;
      if (ts.isAsExpression(expression) || ts.isSatisfiesExpression(expression)) expression = expression.expression;
      if (ts.isArrayLiteralExpression(expression)) {
        for (const element of expression.elements) {
          if (ts.isObjectLiteralExpression(element)) records.push(objectRecord(element, constants, source));
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return records;
}

function sidebarDescriptors(sourceFile, constants, source) {
  const records = [];
  function visit(node) {
    if (ts.isObjectLiteralExpression(node)) {
      const record = objectRecord(node, constants, source);
      if (record.name === 'sidebar.panellist') records.push(record);
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return records;
}

function referencesSidebarSlot(sourceFile) {
  let found = false;
  function visit(node) {
    if (ts.isStringLiteral(node) && node.text === 'sidebar.panellist') found = true;
    if (!found) ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return found;
}

async function parsed(root, source) {
  const text = await readFile(resolve(root, source), 'utf8');
  return ts.createSourceFile(source, text, ts.ScriptTarget.Latest, true,
    source.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}

export async function buildNavigationInventory(root) {
  const paths = await collectRepositorySourceFiles(root, {
    sourceRoots: SOURCE_ROOTS,
    sourceExtensions: SOURCE_EXTENSIONS,
    ignoredDirectories: IGNORED_DIRECTORIES,
  });
  const sources = await Promise.all(paths.map(async path => {
    const source = path.slice(root.length + 1).replaceAll('\\', '/');
    return /** @type {[string, import('typescript').SourceFile]} */ ([source, await parsed(root, source)]);
  }));
  const sourceFiles = new Map(sources);
  const hosted = sourceFiles.get(HOSTED_SOURCE);
  const email = sourceFiles.get(EMAIL_SOURCE);
  const legacy = sourceFiles.get(LEGACY_SOURCE);
  if (!hosted || !email || !legacy) throw new Error('The reviewed navigation owner sources are missing.');
  const hostedConstants = constStrings(hosted);
  const legacyConstants = constStrings(legacy);
  const sidebar = [];
  const sidebarReferenceSources = [];
  for (const [source, sourceFile] of sourceFiles) {
    const constants = constStrings(sourceFile);
    sidebar.push(...sidebarDescriptors(sourceFile, constants, source));
    if (referencesSidebarSlot(sourceFile)) sidebarReferenceSources.push(source);
  }
  return {
    sidebar: [
      ...sidebar,
      ...namedArray(hosted, hostedConstants, HOSTED_SOURCE, 'navigation'),
      ...namedArray(hosted, hostedConstants, HOSTED_SOURCE, 'agencyNavigation'),
    ],
    sidebarReferenceSources,
    accountPanels: namedArray(hosted, hostedConstants, HOSTED_SOURCE, 'ACCOUNT_PANELS'),
    legacyPanels: namedArray(legacy, legacyConstants, LEGACY_SOURCE, 'LEGACY_ACCOUNT_PANELS'),
  };
}

function sameRecord(actual, expected) {
  return Object.entries(expected).every(([key, value]) => actual[key] === value);
}

export function auditNavigationPolicy(inventory) {
  const errors = [];
  for (const source of inventory.sidebarReferenceSources) {
    if (!SIDEBAR_OWNER_SOURCES.has(source)) {
      errors.push(`Sidebar registration moved outside its reviewed owners: ${source}.`);
    }
  }
  for (const entry of inventory.sidebar) {
    const id = entry.id;
    const label = entry.label;
    if (id && RETIRED_TOP_LEVEL_IDS.has(id)) {
      errors.push(`Retired ${id} must remain a hidden compatibility redirect, not a sidebar destination (${entry.source}).`);
    }
    if (label && RETIRED_TOP_LEVEL_LABELS.has(label.trim().toLocaleLowerCase('en-US'))) {
      errors.push(`${label} must not be restored as a top-level sidebar destination (${entry.source}).`);
    }
    if (!id) {
      errors.push(`Sidebar registration in ${entry.source} has no auditable id.`);
      continue;
    }
    if (!SIDEBAR_OWNER_SOURCES.has(entry.source)) {
      errors.push(`Sidebar descriptor in ${entry.source} is outside the reviewed navigation owners.`);
    }
    if (!APPROVED_SIDEBAR_IDS.has(id) && !APPROVED_DYNAMIC_SIDEBAR_IDS.has(`${entry.source}|${id}`)) {
      errors.push(`Unapproved sidebar destination ${id} in ${entry.source}; update the navigation contract before adding a top-level section.`);
    }
    if (label === 'Properties' && id !== 'estate-properties') {
      errors.push(`Properties must use the single estate-properties destination, not ${id} (${entry.source}).`);
    }
    if (id === 'item.id' && label !== 'item.label') {
      errors.push('The hosted navigation helper must take both id and label from its audited navigation arrays.');
    }
    if (id === 'panelId(address.id)' && label !== SHARED_MAILBOX_LABEL) {
      errors.push('Shared mailbox navigation must remain a labelled child of the Email destination.');
    }
  }
  for (const [id, expected] of EXPECTED_SIDEBAR_IDS) {
    const actual = inventory.sidebar.filter(entry => entry.id === id).length;
    if (actual !== expected) {
      errors.push(`Sidebar destination ${id} must have ${String(expected)} reviewed registration descriptor; found ${String(actual)}.`);
    }
  }

  const properties = inventory.accountPanels.filter(panel => panel.section === 'properties');
  if (properties.length !== 1 || properties[0]?.id !== 'estate-properties') {
    errors.push('Account navigation must declare exactly one canonical Properties panel: estate-properties.');
  }
  const settings = inventory.accountPanels.filter(panel => panel.section === 'settings');
  if (settings.length !== 1 || settings[0]?.id !== 'office-settings') {
    errors.push('Account navigation must declare exactly one Settings panel so Connections remains a settings destination.');
  }

  for (const required of REQUIRED_LEGACY_REDIRECTS) {
    const matches = inventory.legacyPanels.filter(panel => panel.id === required.id);
    if (matches.length !== 1 || !sameRecord(matches[0], required)) {
      errors.push(`Legacy panel ${required.id} must keep its reviewed redirect to ${required.redirect}.`);
    }
  }
  return errors;
}

export async function auditRepositoryNavigation(root) {
  return auditNavigationPolicy(await buildNavigationInventory(root));
}

async function main() {
  const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const errors = await auditRepositoryNavigation(root);
  if (errors.length) {
    process.stderr.write(`Navigation policy check failed:\n${errors.map(error => `- ${error}`).join('\n')}\n`);
    process.exitCode = 1;
  } else process.stdout.write('Navigation registrations match the reviewed architecture.\n');
}

if (isDirectExecution(import.meta.url)) await main();
