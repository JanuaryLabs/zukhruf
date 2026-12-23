import type { Rule } from 'eslint';

import {
  type AstNode,
  identifierName,
  isAstNode,
  isType,
} from '../authoring/ast.ts';
import { DECLARATIONS, rootName } from './declarations.ts';
import { runsInTestTarget } from './test-target.ts';

/** The name at the root of `test.each(rows)` or `describe.skip`, or `test` for `t.test`. */
function declarationName(callee: unknown): string | undefined {
  if (
    isType(callee, 'MemberExpression') &&
    identifierName(callee['object']) === 't'
  ) {
    return identifierName(callee['property']);
  }
  return rootName(callee);
}

function timeoutOption(options: AstNode): AstNode | undefined {
  const properties = Array.isArray(options['properties'])
    ? options['properties']
    : [];
  return properties.find(
    (property: unknown): property is AstNode =>
      isType(property, 'Property') &&
      identifierName(property['key']) === 'timeout',
  );
}

/**
 * The test target sets the time limit of each test, so a test sets none. A
 * shorter limit counts the work and a loaded runner together, so it fails on
 * the runner and not on the code. A longer one lets a hang take longer, and it
 * stays when its reason is gone. An equal one says nothing (ADR 0032). The rule
 * reads an options object written in the call. A shared options object in a
 * variable is not seen. A file that no target of `@zukhruf/nx/test` runs has
 * the limit of another runner, or none, so the rule reports nothing there.
 */
const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        "Disallow a timeout option on a test that the repository's test target runs",
    },
    schema: [],
    messages: {
      matched:
        'The test target sets the time limit of each test: remove the timeout option. Tests that need longer go into files that this target does not run, such as *.network.spec.ts, with a target of their own that has --test-timeout in its args.',
    },
  },
  create(context) {
    if (!runsInTestTarget(context.physicalFilename)) return {};
    return {
      CallExpression(node: Rule.Node) {
        if (!isAstNode(node)) return;
        const name = declarationName(node['callee']);
        if (name === undefined || !DECLARATIONS.has(name)) return;
        const args = Array.isArray(node['arguments']) ? node['arguments'] : [];
        for (const argument of args) {
          if (!isType(argument, 'ObjectExpression')) continue;
          const property = timeoutOption(argument);
          if (property === undefined) continue;
          context.report({ node: property, messageId: 'matched' });
        }
      },
    };
  },
};

export default rule;
