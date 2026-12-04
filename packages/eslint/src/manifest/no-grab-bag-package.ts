import { dirname, resolve } from 'node:path';

import type { Rule } from 'eslint';

import { isType } from '../authoring/ast.ts';
import { objectProperties } from '../authoring/json-ast.ts';
import { workspaceRootOf } from '../workspace/workspace-root.ts';

/** Names that say where code sits, not what it does. */
const GRAB_BAGS = new Set([
  'core',
  'shared',
  'common',
  'utils',
  'util',
  'lib',
  'libs',
  'helpers',
]);

/**
 * A package named core, shared, utils or the like holds whatever has no other
 * home, so it grows without a boundary and every package depends on it. The
 * name is checked by its last segment, after the scope, as a whole: `core-web`
 * names a concept and passes. The workspace root is not checked: its name
 * names the repo, and nothing imports it.
 */
const rule: Rule.RuleModule = {
  meta: {
    type: 'suggestion',
    docs: {
      description:
        'Disallow a package named for a grab-bag (core, shared, common, utils, util, lib, libs, helpers): name it for the one concept it holds',
    },
    schema: [],
    messages: {
      grabBag:
        'The package "{{name}}" is named "{{segment}}", a grab-bag that says where code sits, not what it does. Name the package for the one concept it holds, and split it into one package per concept when it holds more.',
    },
  },
  create(context) {
    const folder = dirname(resolve(context.physicalFilename));
    if (workspaceRootOf(folder) === folder) return {};
    return {
      'JSONExpressionStatement > JSONObjectExpression'(manifest: Rule.Node) {
        if (!isType(manifest, 'JSONObjectExpression')) return;
        const property = new Map(objectProperties(manifest)).get('name');
        const value: unknown = property?.['value'];
        if (!isType(value, 'JSONLiteral')) return;
        const name: unknown = value['value'];
        if (typeof name !== 'string') return;
        const segment = name.slice(name.lastIndexOf('/') + 1);
        if (!GRAB_BAGS.has(segment)) return;
        context.report({
          node: value,
          messageId: 'grabBag',
          data: { name, segment },
        });
      },
    };
  },
};

export default rule;
