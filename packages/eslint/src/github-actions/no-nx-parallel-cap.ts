import type { Rule } from 'eslint';

import { isType } from '../authoring/ast.ts';

const ALL_PROCESSORS = '100%';

/** A command of the script that runs Nx: `nx`, `npx nx`, `npm exec nx`. */
const RUNS_NX = /(?:^|[\s;&|(])nx\s/;
/** `--parallel`, `--parallel=3` or `--parallel 3`, not `--parallelism`. */
const PARALLEL_FLAG = /(?:^|\s)--parallel(?:[=\s]|$)/;
/** An assignment of NX_PARALLEL in the script: `NX_PARALLEL=3 npx nx …`, `export NX_PARALLEL=3`. */
const ASSIGNMENT = /\bNX_PARALLEL=(["']?)([^\s"';&|]*)\1/g;

/** The value of a YAML scalar as text, `3` as well as `"3"`. */
function scalarText(node: unknown): string | undefined {
  if (!isType(node, 'YAMLScalar')) return undefined;
  const value = node['value'];
  return typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'bigint' ||
    typeof value === 'boolean'
    ? String(value)
    : undefined;
}

/** The commands of a `run:` script, each line with its `\` continuations joined. */
function commands(script: string): string[] {
  return script.replaceAll(/\\\r?\n/g, ' ').split(/\r?\n/);
}

/**
 * Nx runs as many tasks at once as NX_PARALLEL or `--parallel` allow, and
 * with neither, 3. NX_PARALLEL=100% runs one task per processor of the
 * runner; a lower value or a `--parallel` flag caps a run below the machine
 * it has (#6729).
 */
const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require NX_PARALLEL: 100% and disallow --parallel in a workflow: either caps Nx below the processors of the runner',
    },
    schema: [],
    messages: {
      envCap:
        'NX_PARALLEL is "{{value}}". Set it to 100%, so Nx runs one task per processor of the runner (#6729).',
      parallelFlag:
        'A run step passes --parallel to Nx, which caps the run below NX_PARALLEL. Remove the flag. The setup-workspace action sets NX_PARALLEL to 100% for its job; a job without it sets NX_PARALLEL: 100% in its env (#6729).',
    },
  },
  create(context) {
    return {
      "YAMLPair[key.value='env'] > YAMLMapping > YAMLPair[key.value='NX_PARALLEL']"(
        pair: Rule.Node,
      ) {
        if (!isType(pair, 'YAMLPair')) return;
        const value = scalarText(pair['value']);
        if (value === ALL_PROCESSORS) return;
        context.report({
          node: pair,
          messageId: 'envCap',
          data: { value: value ?? '' },
        });
      },
      "YAMLPair[key.value='run']"(pair: Rule.Node) {
        if (!isType(pair, 'YAMLPair')) return;
        const script = scalarText(pair['value']);
        if (script === undefined) return;
        for (const command of commands(script)) {
          for (const [, , value] of command.matchAll(ASSIGNMENT)) {
            if (value === ALL_PROCESSORS) continue;
            context.report({
              node: pair,
              messageId: 'envCap',
              data: { value: value ?? '' },
            });
          }
          if (RUNS_NX.test(command) && PARALLEL_FLAG.test(command))
            context.report({ node: pair, messageId: 'parallelFlag' });
        }
      },
    };
  },
};

export default rule;
