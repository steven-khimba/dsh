import { relative, resolve, sep } from 'node:path';
import ts from 'typescript';

const slash = value => value.split(sep).join('/');
const root = resolve(import.meta.dirname, '../apps/frontend/src');
const configFile = ts.readConfigFile(resolve(root, '../tsconfig.json'), ts.sys.readFile);
if (configFile.error) throw new Error('The frontend TypeScript configuration could not be read.');
const compilerOptions = ts.parseJsonConfigFileContent(configFile.config, ts.sys, resolve(root, '..')).options;

function layer(file) {
  const parts = slash(relative(root, file)).split('/');
  return { kind: parts[0], feature: parts[0] === 'features' ? parts[1] : undefined };
}

export const frontendBoundaryRule = {
  meta: {
    type: 'problem', schema: [],
    messages: { boundary: '{{reason}}' },
  },
  create(context) {
    const filename = context.filename;
    const source = layer(filename);
    const sourceCode = context.sourceCode;
    const adapterOwnedGlobals = new Set([
      'BroadcastChannel',
      '__ModuleLoader__',
      'caches',
      'indexedDB',
      'localStorage',
      'sessionStorage',
    ]);
    function report(node, reason) { context.report({ node, messageId: 'boundary', data: { reason } }); }
    function propertyName(node) {
      if (!node.computed && node.property.type === 'Identifier') return node.property.name;
      return node.computed && node.property.type === 'Literal' && typeof node.property.value === 'string'
        ? node.property.value : '';
    }
    function isUnshadowed(identifier) {
      let scope = sourceCode.getScope(identifier);
      while (scope) {
        const variable = scope.set.get(identifier.name);
        if (variable) return variable.defs.length === 0;
        scope = scope.upper;
      }
      return true;
    }
    function isReference(identifier) {
      let scope = sourceCode.getScope(identifier);
      while (scope) {
        if (scope.references.some(reference => reference.identifier === identifier)
          || scope.through.some(reference => reference.identifier === identifier)) return true;
        scope = scope.upper;
      }
      return false;
    }
    function isGlobalObject(node) {
      return node.type === 'Identifier'
        && ['globalThis', 'self', 'window'].includes(node.name)
        && isUnshadowed(node);
    }
    function operationName(node) {
      if (node.type === 'Identifier') return isUnshadowed(node) ? node.name : '';
      if (node.type === 'MemberExpression' && isGlobalObject(node.object)) return propertyName(node);
      return '';
    }
    function imported(node, name) {
      if (typeof name !== 'string') return;
      if (/^(?:node:|@cloudflare\/)/u.test(name)) report(node, 'Browser code cannot import server or Node implementations.');
      const target = ts.resolveModuleName(name, filename, compilerOptions, ts.sys).resolvedModule?.resolvedFileName;
      if (!target || target.includes('/node_modules/')) return;
      const path = slash(relative(root, target));
      if (path.startsWith('../')) {
        report(node, 'Frontend source must use its adapters rather than importing implementations outside its package.');
        return;
      }
      const destination = layer(target);
      if (source.kind === 'shared' && ['features', 'adapters', 'app', 'ui'].includes(destination.kind)) {
        report(node, 'Shared UI cannot depend on application, feature or adapter modules.');
      }
      if (source.kind === 'features' && destination.kind === 'features' && source.feature !== destination.feature) {
        report(node, 'Features cannot import another feature implementation; compose them at the app boundary.');
      }
      if (source.kind === 'adapters' && ['features', 'app', 'ui'].includes(destination.kind)) {
        report(node, 'Adapters cannot import feature or application implementations.');
      }
    }
    return {
      ImportDeclaration(node) { imported(node, node.source.value); },
      ExportNamedDeclaration(node) { if (node.source) imported(node, node.source.value); },
      ExportAllDeclaration(node) { imported(node, node.source.value); },
      ImportExpression(node) {
        if (node.source.type !== 'Literal' || typeof node.source.value !== 'string') {
          report(node, 'Application dynamic imports must name a literal module.');
        } else imported(node, node.source.value);
      },
      CallExpression(node) {
        const name = node.callee.type === 'MemberExpression' && propertyName(node.callee) === 'postMessage'
          ? 'postMessage' : operationName(node.callee);
        if (source.kind !== 'adapters' && ['fetch', 'postMessage', 'WebSocket', 'EventSource'].includes(name)) {
          report(node, 'Network and cross-frame operations belong in adapters.');
        }
      },
      NewExpression(node) {
        const name = operationName(node.callee);
        if (source.kind !== 'adapters' && ['WebSocket', 'EventSource'].includes(name)) {
          report(node, 'Network and cross-frame operations belong in adapters.');
        }
      },
      Identifier(node) {
        if (source.kind === 'adapters' || !adapterOwnedGlobals.has(node.name)) return;
        if (isReference(node) && isUnshadowed(node)) {
          report(node, 'Browser persistence, cross-context and Harness globals belong in adapters.');
        }
      },
      MemberExpression(node) {
        const name = propertyName(node);
        if (source.kind !== 'adapters' && isGlobalObject(node.object)
          && adapterOwnedGlobals.has(name)) {
          report(node, 'Browser persistence, cross-context and Harness globals belong in adapters.');
        }
      },
      JSXAttribute(node) {
        if (node.name.type === 'JSXIdentifier' && node.name.name === 'dangerouslySetInnerHTML') {
          report(node, 'Raw HTML requires a separately reviewed renderer; it is not permitted in the frontend foundation.');
        }
      },
    };
  },
};

export default { rules: { boundaries: frontendBoundaryRule } };
