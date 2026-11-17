import { readFile } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { collectRepositorySourceFiles, isDirectExecution } from './guard-filesystem.mjs';

const STYLE_ROOT = 'apps/frontend/src';
const SHARED_STYLE = `${STYLE_ROOT}/styles.css`;
const FEATURE_SEGMENT = '/features/';
const REQUIRED_TOKENS = new Map([
  ['--control-min-size', '44px'],
  ['--mobile-field-font-size', '16px'],
  ['--control-radius', '8px'],
]);
const GENERIC_CLASSES = new Set(['actions', 'button', 'panel', 'secondary', 'text-button']);
const LEGACY_VIEWPORT_HEIGHT = /(?<![a-z])(?:\d*\.)?\d+vh\b/iu;
const DYNAMIC_VIEWPORT_HEIGHT = /(?<![a-z])(?:\d*\.)?\d+dvh\b/iu;
const MOBILE_MAX_WIDTH = /max-width\s*:\s*(\d+(?:\.\d+)?)px/giu;
const SUB_MINIMUM_PIXELS = /^(\d+(?:\.\d+)?)px$/iu;

/** @param {string} selector */
function splitSelectorList(selector) {
  const selectors = [];
  let quote = '', escaped = false, round = 0, square = 0, start = 0;
  for (let index = 0; index < selector.length; index += 1) {
    const character = selector[index];
    if (escaped) { escaped = false; continue; }
    if (character === '\\') { escaped = true; continue; }
    if (quote) { if (character === quote) quote = ''; continue; }
    if (character === '"' || character === "'") { quote = character; continue; }
    if (character === '(') round += 1;
    else if (character === ')') round = Math.max(0, round - 1);
    else if (character === '[') square += 1;
    else if (character === ']') square = Math.max(0, square - 1);
    else if (character === ',' && round === 0 && square === 0) {
      selectors.push(selector.slice(start, index).trim());
      start = index + 1;
    }
  }
  selectors.push(selector.slice(start).trim());
  return selectors.filter(Boolean);
}

/** @param {string} selector */
function targetsGenericControl(selector) {
  const element = /(^|[\s>+~,(])(?:button|input|label|select|textarea)(?=$|[\s>+~.#:[,)])/iu.test(selector);
  const classes = [...selector.matchAll(/\.([_a-z][\w-]*)/giu)].map(match => match[1]?.toLocaleLowerCase('en-US'));
  return element || classes.some(name => name !== undefined && GENERIC_CLASSES.has(name));
}

/** @param {string} value @param {number} open */
function closingParenthesis(value, open) {
  let quote = '', escaped = false, depth = 0;
  for (let index = open; index < value.length; index += 1) {
    const character = value[index];
    if (escaped) { escaped = false; continue; }
    if (character === '\\') { escaped = true; continue; }
    if (quote) { if (character === quote) quote = ''; continue; }
    if (character === '"' || character === "'") { quote = character; continue; }
    if (character === '(') depth += 1;
    else if (character === ')' && --depth === 0) return index;
  }
  return -1;
}

/** @param {string} selector */
function expandSelectorFunctions(selector) {
  const match = /:(?:is|where)\(/iu.exec(selector);
  if (!match || match.index === undefined) return [selector];
  const open = match.index + match[0].length - 1;
  const close = closingParenthesis(selector, open);
  if (close < 0) return [selector];
  const before = selector.slice(0, match.index), after = selector.slice(close + 1);
  return splitSelectorList(selector.slice(open + 1, close)).flatMap(option =>
    expandSelectorFunctions(`${before}${option}${after}`));
}

/** @param {string} selector */
function withoutRelationalPseudos(selector) {
  let result = selector;
  for (;;) {
    const match = /:(?:not|has)\(/iu.exec(result);
    if (!match || match.index === undefined) return result;
    const open = match.index + match[0].length - 1;
    const close = closingParenthesis(result, open);
    if (close < 0) return result;
    result = `${result.slice(0, match.index)}${result.slice(close + 1)}`;
  }
}

/** @param {string} selector @param {Set<string>} combinators */
function afterLastTopLevelCombinator(selector, combinators) {
  let quote = '', escaped = false, round = 0, square = 0, start = 0;
  for (let index = 0; index < selector.length; index += 1) {
    const character = selector[index];
    if (escaped) { escaped = false; continue; }
    if (character === '\\') { escaped = true; continue; }
    if (quote) { if (character === quote) quote = ''; continue; }
    if (character === '"' || character === "'") { quote = character; continue; }
    if (character === '(') round += 1;
    else if (character === ')') round = Math.max(0, round - 1);
    else if (character === '[') square += 1;
    else if (character === ']') square = Math.max(0, square - 1);
    else if (round === 0 && square === 0 && combinators.has(character)) start = index + 1;
  }
  return selector.slice(start).trim();
}

/** @param {string} selector */
function hasFeatureBoundary(selector) {
  const chain = afterLastTopLevelCombinator(withoutRelationalPseudos(selector), new Set(['+', '~']));
  const classes = [...chain.matchAll(/\.([_a-z][\w-]*)/giu)]
    .map(match => match[1]?.toLocaleLowerCase('en-US'))
    .filter(name => name !== undefined && !GENERIC_CLASSES.has(name));
  return classes.length > 0 || /#[\w-]+/u.test(chain) || /\[data-[\w-]+(?:[|^$*]?=[^\]]+)?\]/iu.test(chain);
}

/** @param {string} selector */
function unscopedGenericSelectors(selector) {
  return splitSelectorList(selector).flatMap(part => expandSelectorFunctions(part)).filter(part => {
    const positive = withoutRelationalPseudos(part);
    const subject = afterLastTopLevelCombinator(positive, new Set([' ', '\t', '\n', '\r', '\f', '>', '+', '~']));
    return targetsGenericControl(subject) && !hasFeatureBoundary(part);
  });
}

/** @param {import('postcss').Rule} rule */
function mobileWidth(rule) {
  /** @type {import('postcss').AnyNode | undefined} */
  let node = rule.parent;
  while (node) {
    if (node.type === 'atrule' && node.name.toLocaleLowerCase('en-US') === 'media') {
      for (const match of node.params.matchAll(MOBILE_MAX_WIDTH)) {
        const width = Number(match[1]);
        if (Number.isFinite(width) && width <= 767) return width;
      }
    }
    node = node.parent;
  }
  return undefined;
}

/** @param {string} selector */
function targetsButtonLikeControl(selector) {
  return /(^|[\s>+~,(])button(?=$|[\s>+~.#:[,)])/iu.test(selector)
    || /\.[\w-]*(?:button|ghost)[\w-]*/iu.test(selector);
}

/** @param {import('postcss').Rule} rule @param {import('postcss').Declaration} declaration */
function hasLaterDynamicFallback(rule, declaration) {
  const start = rule.nodes.indexOf(declaration);
  return rule.nodes.slice(start + 1).some(node => node.type === 'decl'
    && node.prop.toLocaleLowerCase('en-US') === declaration.prop.toLocaleLowerCase('en-US')
    && DYNAMIC_VIEWPORT_HEIGHT.test(node.value));
}

/**
 * @param {{ source: string, text: string }[]} sources
 * @returns {string[]}
 */
export function auditFrontendStylePolicy(sources) {
  const errors = [];
  const shared = sources.find(item => item.source === SHARED_STYLE);
  if (!shared) errors.push(`Missing shared frontend stylesheet: ${SHARED_STYLE}.`);

  for (const item of sources) {
    let root;
    try { root = postcss.parse(item.text, { from: item.source }); }
    catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      errors.push(`${item.source}: CSS could not be parsed: ${detail}`);
      continue;
    }
    if (item.source === SHARED_STYLE) {
      const tokens = new Map();
      root.walkRules(rule => {
        if (!splitSelectorList(rule.selector).includes(':root')) return;
        rule.walkDecls(/^--/u, declaration => { tokens.set(declaration.prop, declaration.value.trim()); });
      });
      for (const [token, expected] of REQUIRED_TOKENS) {
        if (tokens.get(token) !== expected) {
          errors.push(`${item.source}: :root must define ${token}:${expected}; found ${tokens.get(token) ?? 'nothing'}.`);
        }
      }
    }
    root.walkRules(rule => {
      const line = rule.source?.start?.line ?? 1;
      if (item.source.includes(FEATURE_SEGMENT)) {
        for (const selector of unscopedGenericSelectors(rule.selector)) {
          errors.push(`${item.source}:${String(line)}: feature selector "${selector}" targets a shared control without a feature boundary.`);
        }
      }
      const width = mobileWidth(rule);
      if (width !== undefined && targetsButtonLikeControl(rule.selector)) {
        rule.walkDecls('min-height', declaration => {
          const match = declaration.value.trim().match(SUB_MINIMUM_PIXELS);
          if (match && Number(match[1]) < 44) {
            errors.push(`${item.source}:${String(declaration.source?.start?.line ?? line)}: button-like controls inside max-width:${String(width)}px must not declare min-height below 44px.`);
          }
        });
      }
    });
    root.walkDecls(declaration => {
      if (REQUIRED_TOKENS.has(declaration.prop)
        && !(item.source === SHARED_STYLE && declaration.parent?.type === 'rule'
          && splitSelectorList(declaration.parent.selector).includes(':root'))) {
        errors.push(`${item.source}:${String(declaration.source?.start?.line ?? 1)}: ${declaration.prop} is owned by ${SHARED_STYLE} :root and must not be redefined.`);
      }
      if (!/(?:^|-)(?:height|block-size)$/iu.test(declaration.prop)) return;
      if (!LEGACY_VIEWPORT_HEIGHT.test(declaration.value)) return;
      const rule = declaration.parent;
      if (rule?.type !== 'rule' || !hasLaterDynamicFallback(rule, declaration)) {
        errors.push(`${item.source}:${String(declaration.source?.start?.line ?? 1)}: ${declaration.prop} uses vh without a later ${declaration.prop} fallback using dvh.`);
      }
    });
  }
  return errors;
}

/** @param {string} root */
export async function readFrontendStyles(root) {
  const paths = await collectRepositorySourceFiles(root, {
    sourceRoots: [STYLE_ROOT],
    sourceExtensions: new Set(['.css']),
    ignoredDirectories: new Set(['node_modules', 'dist', 'coverage']),
  });
  return Promise.all(paths.map(async path => ({
    source: relative(root, path).replaceAll('\\', '/'),
    text: await readFile(path, 'utf8'),
  })));
}

/** @param {string} root */
export async function auditRepositoryFrontendStyles(root) {
  return auditFrontendStylePolicy(await readFrontendStyles(root));
}

async function main() {
  const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const errors = await auditRepositoryFrontendStyles(root);
  if (errors.length) {
    process.stderr.write(`Frontend style policy check failed:\n${errors.map(error => `- ${error}`).join('\n')}\n`);
    process.exitCode = 1;
  } else process.stdout.write('Frontend styles match the shared mobile policy.\n');
}

if (isDirectExecution(import.meta.url)) await main();
