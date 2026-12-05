import { basename } from 'node:path';

import type { Rule } from 'eslint';

import { type AstNode, isType } from '../authoring/ast.ts';
import { objectProperties } from '../authoring/json-ast.ts';
import { serialTestFlags } from './command-scripts.ts';
import { type Target, commandLines, projectTargets } from './targets.ts';

/** The target configurations of a `targetDefaults` value: one object or an array of them. */
function targetEntries(value: unknown): unknown[] {
  if (!isType(value, 'JSONArrayExpression')) return [value];
  return Array.isArray(value['elements']) ? value['elements'] : [];
}

/**
 * The target defaults of an `nx.json`. A key of `targetDefaults` names a
 * target, a glob or an executor, and its value is a target configuration or,
 * since Nx 22, an array of them that each apply under a `filter`.
 */
function targetDefaults(nxJson: AstNode): Target[] {
  const defaults = new Map(objectProperties(nxJson)).get('targetDefaults');
  return objectProperties(defaults?.['value']).flatMap(([name, property]) => {
    const value = property['value'];
    return targetEntries(value).flatMap((target) =>
      isType(target, 'JSONObjectExpression') ? [{ name, target }] : [],
    );
  });
}

/**
 * Nx runs a task whose target sets `"parallelism": false` with no other task
 * beside it, in the whole run, so the machine waits on that one task. A
 * command that runs `node --test` with `--test-concurrency` or
 * `--test-isolation=none` caps how many test files run at once in the same
 * way; the test target that `@zukhruf/nx` infers owns how many files run at
 * once (Node's default in each run, and at most os.availableParallelism() on
 * the machine, packages/nx ADR 0030).
 * Tests that cannot share the machine fix the state they share instead
 * (#6729).
 */
const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow "parallelism": false on an Nx target, and node --test flags that cap how many test files run at once',
    },
    schema: [],
    messages: {
      serialTarget:
        'Target "{{target}}" sets "parallelism": false, so Nx runs no other task beside it and the whole run waits on it alone. Remove the key; a task that cannot share the machine fixes the state it shares instead (#6729).',
      serialTestRun:
        'Target "{{target}}" runs node --test with {{flag}}, which caps how many test files run at once. Remove the flag: the test runner of @zukhruf/nx owns how many files run at once, and a test that cannot share the machine fixes the state it shares instead (#6308).',
    },
  },
  create(context) {
    return {
      'JSONExpressionStatement > JSONObjectExpression'(manifest: Rule.Node) {
        if (!isType(manifest, 'JSONObjectExpression')) return;
        const filename = context.physicalFilename;
        const targets =
          basename(filename) === 'nx.json'
            ? targetDefaults(manifest)
            : projectTargets(manifest, filename);
        for (const { name, target } of targets) {
          const parallelism = new Map(objectProperties(target)).get(
            'parallelism',
          );
          const value = parallelism?.['value'];
          if (
            parallelism !== undefined &&
            isType(value, 'JSONLiteral') &&
            value['value'] === false
          ) {
            context.report({
              node: parallelism,
              messageId: 'serialTarget',
              data: { target: name },
            });
          }
          for (const line of commandLines(target)) {
            for (const flag of serialTestFlags(String(line['value']))) {
              context.report({
                node: line,
                messageId: 'serialTestRun',
                data: { target: name, flag },
              });
            }
          }
        }
      },
    };
  },
};

export default rule;
