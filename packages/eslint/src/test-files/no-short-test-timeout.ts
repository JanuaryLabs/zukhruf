import type { Rule } from 'eslint';

import {
  type AstNode,
  identifierName,
  isAstNode,
  isType,
} from '../authoring/ast.ts';
import { DECLARATIONS, rootName } from './declarations.ts';
import { testTargetTimeout } from './test-target.ts';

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
 * The test target sets the time limit of each test. A shorter limit on one test
 * counts the work and a loaded runner together, so it fails on the runner and
 * not on the code, and a real hang fails at the target's limit anyway. The rule
 * reads an options object written in the call. A shared options object in a
 * variable is not seen. A value that is not a number literal is reported,
 * because the rule cannot prove it. The limit is the `timeout` option of the
 * `@zukhruf/nx/test` entry in the workspace's nx.json, or the `timeout` of the
 * `./test.json` that the entry's `@zukhruf/nx` exports when the entry sets
 * none. A workspace whose nx.json has no such entry writes its test
 * target itself, and a file that the plugin's target does not run (a Vitest
 * project's, a `.spec` or `.tsx` test) has a limit of another runner, so the
 * rule has no limit to compare with there and reports nothing.
 */
const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        "Disallow a per-test timeout option below the limit of the repository's test target",
    },
    schema: [],
    messages: {
      matched:
        "This limit is below the {{limit}} ms of the test target: remove the timeout option, and let the target's limit catch a hang.",
    },
  },
  create(context) {
    const limit = testTargetTimeout(context.physicalFilename);
    if (limit === undefined) return {};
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
          const value = property['value'];
          const proven =
            isType(value, 'Literal') &&
            typeof value['value'] === 'number' &&
            value['value'] >= limit;
          if (proven) continue;
          context.report({
            node: property,
            messageId: 'matched',
            data: { limit: String(limit) },
          });
        }
      },
    };
  },
};

export default rule;
