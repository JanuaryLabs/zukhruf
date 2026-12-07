import { dirname, relative, resolve, sep } from 'node:path';

import type { Rule } from 'eslint';

import { isType } from '../authoring/ast.ts';
import { objectProperties } from '../authoring/json-ast.ts';
import { workspaceRootOf } from '../workspace/workspace-root.ts';

/** Whether the JSON node is a string literal. */
function isString(node: unknown): boolean {
  return isType(node, 'JSONLiteral') && typeof node['value'] === 'string';
}

/**
 * A manifest below the workspace root names its folder in
 * `repository.directory`, so the npm page links to the package, not the
 * repository root. eslint-plugin-package-json checks the rest of `repository`:
 * `require-repository` that it is there, `valid-repository` its shape and
 * `valid-repository-directory` that a `directory` is the manifest's folder. No
 * rule of it asks for a `directory` that is missing, so this rule does. npm
 * does not publish a manifest with `"private": true`, or one without a string
 * `name` and `version` ("Invalid package, must have name and version"), so the
 * rule does not check it.
 */
const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require repository.directory in a package.json below the workspace root that npm can publish, so the npm page links to the package',
    },
    schema: [],
    messages: {
      missingDirectory:
        '"repository" names no "directory", but this package.json is in "{{expected}}" of the workspace. Write it as {"type": "git", "url": "https://github.com/<owner>/<repo>", "directory": "{{expected}}"}, so the npm page links to the package.',
    },
  },
  create(context) {
    const folder = dirname(resolve(context.physicalFilename));
    const root = workspaceRootOf(folder);
    if (root === undefined) return {};
    const expected = relative(root, folder).split(sep).join('/');
    if (expected === '') return {};
    return {
      'JSONExpressionStatement > JSONObjectExpression'(manifest: Rule.Node) {
        if (!isType(manifest, 'JSONObjectExpression')) return;
        const fields = new Map(objectProperties(manifest));
        const isPrivate = fields.get('private')?.['value'];
        if (isType(isPrivate, 'JSONLiteral') && isPrivate['value'] === true) {
          return;
        }
        if (
          !isString(fields.get('name')?.['value']) ||
          !isString(fields.get('version')?.['value'])
        ) {
          return;
        }
        const property = fields.get('repository');
        if (property === undefined) return;
        const repository = new Map(objectProperties(property['value']));
        if (repository.has('directory')) return;
        context.report({
          node: property,
          messageId: 'missingDirectory',
          data: { expected },
        });
      },
    };
  },
};

export default rule;
