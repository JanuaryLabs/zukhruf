import type { Rule } from 'eslint';

import { identifierName, isType, unwrap } from '../authoring/ast.ts';
import { isTestFile } from '../authoring/path-scope.ts';
import { entriesAt, isRecord } from '../unknown-values.ts';

/**
 * All from the first `?` or `#`. A `#` at the start is part of the path: a
 * subpath import, such as `#app/env.ts`.
 */
const QUERY_OR_FRAGMENT = /(?!^#)[#?].*/s;

/** The text of a string or a template, with a `*` for each variable part. */
function specifierText(source: unknown): string | undefined {
  const node = unwrap(source);
  if (isType(node, 'Literal') && typeof node['value'] === 'string')
    return node['value'];
  if (!isType(node, 'TemplateLiteral')) return undefined;
  return entriesAt(node, 'quasis')
    .map((part) => (isRecord(part) ? part['value'] : undefined))
    .map((value) => (isRecord(value) ? value['cooked'] : undefined))
    .join('*');
}

/**
 * A `.test.`/`.spec.` file is a test entry point: `node --test` runs each one
 * it finds, so a module that imports one runs its tests again, and a test file
 * that exports helpers mixes two jobs. Code that tests share lives in a file
 * without the suffix, for example in `src/testing` or in `test/` beside
 * `src/`: the name makes a file a test, and its folder does not.
 *
 * Only the path is read, and no query is an exception: `?raw` gives the text
 * of the file in Vite, but Node runs the file.
 */
const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: { description: 'Disallow an import of a .test. or .spec. file' },
    schema: [],
    messages: {
      matched:
        'A .test./.spec. file is a test entry point: node --test runs it. Move the shared code to a file without the suffix.',
    },
  },
  create(context) {
    const check = (node: Rule.Node, source: unknown) => {
      const path = specifierText(source)?.replace(QUERY_OR_FRAGMENT, '');
      if (path !== undefined && isTestFile(path))
        context.report({ node, messageId: 'matched' });
    };
    return {
      ImportDeclaration: (node) => check(node, node.source),
      ExportNamedDeclaration: (node) => check(node, node.source),
      ExportAllDeclaration: (node) => check(node, node.source),
      ImportExpression: (node) => check(node, node.source),
      CallExpression(node) {
        if (identifierName(node.callee) === 'require')
          check(node, node.arguments[0]);
      },
    };
  },
};

export default rule;
