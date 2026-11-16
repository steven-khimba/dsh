function isFunction(node) {
  return node.type === 'ArrowFunctionExpression'
    || node.type === 'FunctionExpression'
    || node.type === 'FunctionDeclaration';
}

function identifierParameters(node) {
  return new Set(node.params
    .filter(parameter => parameter.type === 'Identifier' && /^(?:e|evt|.*event)$/iu.test(parameter.name))
    .map(parameter => parameter.name));
}

function propertyName(node) {
  if (!node.computed && node.property.type === 'Identifier') return node.property.name;
  return node.computed && node.property.type === 'Literal' && typeof node.property.value === 'string'
    ? node.property.value : '';
}

function containsAwait(sourceCode, root) {
  const pending = [root];
  while (pending.length) {
    const node = pending.pop();
    if (!node) continue;
    if (node.type === 'AwaitExpression') return true;
    if (node !== root && isFunction(node)) continue;
    for (const key of sourceCode.visitorKeys[node.type] ?? []) {
      const child = node[key];
      if (Array.isArray(child)) pending.push(...child);
      else if (child?.type) pending.push(child);
    }
  }
  return false;
}

function followsAwaitingStatement(sourceCode, node, owner) {
  let child = node;
  for (let parent = node.parent; parent && parent !== owner; parent = parent.parent) {
    if (isFunction(parent)) return false;
    if (parent.type === 'BlockStatement') {
      const index = parent.body.indexOf(child);
      if (index >= 0 && parent.body.slice(0, index).some(statement => containsAwait(sourceCode, statement))) {
        return true;
      }
    }
    if (parent.type === 'SequenceExpression') {
      const index = parent.expressions.indexOf(child);
      if (index >= 0 && parent.expressions.slice(0, index).some(expression => containsAwait(sourceCode, expression))) {
        return true;
      }
    }
    child = parent;
  }
  return false;
}

export const noCurrentTargetAfterAwaitRule = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      currentTargetAfterAwait: 'Capture the element or submitted values from {{parameter}}.currentTarget before awaiting.',
    },
  },
  create(context) {
    const sourceCode = context.sourceCode;
    return {
      MemberExpression(node) {
        if (propertyName(node) !== 'currentTarget' || node.object.type !== 'Identifier') return;
        const owner = sourceCode.getAncestors(node).findLast(isFunction);
        if (!owner || !identifierParameters(owner).has(node.object.name)) return;
        if (followsAwaitingStatement(sourceCode, node, owner)) {
          context.report({
            node,
            messageId: 'currentTargetAfterAwait',
            data: { parameter: node.object.name },
          });
        }
      },
    };
  },
};

export default { rules: { 'no-current-target-after-await': noCurrentTargetAfterAwaitRule } };
