import type { Rule } from 'eslint';

import { isType } from '../authoring/ast.ts';
import { runsTestsWithoutTimeout } from './command-scripts.ts';
import { commandLines, projectTargets } from './targets.ts';

/**
 * A wait in a test ends on `t.signal` (`zukhruf/no-own-wait-limit`), and
 * `t.signal` aborts only at the runner's `--test-timeout`. Node's own limit is
 * Infinity, so a target that runs `node --test` without the flag lets a hung
 * wait run until the CI job limit. The test target that `@zukhruf/nx` infers
 * sets the flag; a target written by hand sets it itself.
 */
const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require --test-timeout in a target that runs node --test: t.signal aborts only at the runner limit',
    },
    schema: [],
    messages: {
      missingTestTimeout:
        'Target "{{target}}" runs node --test without --test-timeout. t.signal aborts only at the runner\'s --test-timeout, and Node sets none, so a hung wait runs until the CI job limit. Add --test-timeout with the limit that the test target of @zukhruf/nx sets (the @zukhruf/nx/test default).',
    },
  },
  create(context) {
    return {
      'JSONExpressionStatement > JSONObjectExpression'(manifest: Rule.Node) {
        if (!isType(manifest, 'JSONObjectExpression')) return;
        for (const { name, target } of projectTargets(
          manifest,
          context.physicalFilename,
        )) {
          for (const line of commandLines(target)) {
            if (!runsTestsWithoutTimeout(String(line['value']))) continue;
            context.report({
              node: line,
              messageId: 'missingTestTimeout',
              data: { target: name },
            });
          }
        }
      },
    };
  },
};

export default rule;
