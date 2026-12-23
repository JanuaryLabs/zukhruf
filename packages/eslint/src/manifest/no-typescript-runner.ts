import type { Rule } from 'eslint';

import { isType } from '../authoring/ast.ts';
import { objectProperties } from '../authoring/json-ast.ts';
import { TYPESCRIPT_RUNNERS } from '../modern-node/type-stripping.ts';

/** Every section of a manifest that names a package. */
const SECTIONS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const;

/**
 * Node runs TypeScript itself by type stripping, so a workspace installs no
 * runner for it: no tsx, ts-node or register hook of esbuild or swc. The
 * manifest installs the runner, whether a script, a target, an interpreter
 * line or Nx's `@nx/js/tsx` inference starts it, so the rule reports it there.
 */
const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow tsx and the other TypeScript runners that Node type stripping replaces in a package.json',
    },
    schema: [],
    messages: {
      runner:
        '{{section}} lists {{name}}, a runner of TypeScript source. Node runs TypeScript itself by type stripping: run the file with node, and use node --watch, --env-file or --import for what {{name}} added.',
    },
  },
  create(context) {
    return {
      'JSONExpressionStatement > JSONObjectExpression'(manifest: Rule.Node) {
        if (!isType(manifest, 'JSONObjectExpression')) return;
        const sections = new Map(objectProperties(manifest));
        for (const section of SECTIONS) {
          for (const [name, property] of objectProperties(
            sections.get(section)?.['value'],
          )) {
            if (!TYPESCRIPT_RUNNERS.has(name)) continue;
            context.report({
              node: property,
              messageId: 'runner',
              data: { section, name },
            });
          }
        }
      },
    };
  },
};

export default rule;
