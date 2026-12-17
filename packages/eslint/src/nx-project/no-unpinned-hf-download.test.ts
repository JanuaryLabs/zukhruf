import { test } from '@zukhruf/parameterized-test';

import { jsonRuleTester } from '../testing/rule-tester.ts';
import rule from './no-unpinned-hf-download.ts';

const ruleTester = jsonRuleTester();

const SHA = '0123456789abcdef0123456789abcdef01234567';

void test.each(
  [
    {
      as: 'a branch',
      command: 'hf download org/x --repo-type dataset --revision main',
      error: { messageId: 'unpinnedRevision', revision: 'main' },
    },
    {
      as: 'no --revision',
      command: 'hf download org/x --repo-type dataset --local-dir d',
      error: { messageId: 'missingRevision' },
    },
    {
      as: 'an interpolated revision',
      command: 'hf download org/x --revision={args.revision}',
      error: { messageId: 'unpinnedRevision', revision: '{args.revision}' },
    },
    {
      as: 'a 7-character sha',
      command: 'hf download org/x --revision 0123456',
      error: { messageId: 'unpinnedRevision', revision: '0123456' },
    },
    {
      as: 'an uppercase 40-character sha',
      command: `hf download org/x --revision ${SHA.toUpperCase()}`,
      error: { messageId: 'unpinnedRevision', revision: SHA.toUpperCase() },
    },
  ],
  ({ as, command, error }) =>
    test(`hf download with ${as} is reported`, () => {
      // Arrange
      const code = JSON.stringify({ targets: { fetch: { command } } });

      // Act + Assert
      ruleTester.run('no-unpinned-hf-download', rule, {
        valid: [],
        invalid: [
          {
            code,
            filename: 'packages/lib/project.json',
            errors: [
              {
                messageId: error.messageId,
                data: { target: 'fetch', revision: error.revision },
              },
            ],
          },
        ],
      });
    }),
);

void test.each(
  [
    {
      as: 'hf download pinned to a 40-character commit',
      command: `hf download org/x --repo-type dataset --revision ${SHA} --include 'a/*' --local-dir d`,
    },
    {
      as: 'hf upload',
      command: 'hf upload org/x ./d --repo-type dataset',
    },
  ],
  ({ as, command }) =>
    test(`${as} passes`, () => {
      // Arrange
      const code = JSON.stringify({ targets: { fetch: { command } } });

      // Act + Assert
      ruleTester.run('no-unpinned-hf-download', rule, {
        valid: [{ code, filename: 'packages/lib/project.json' }],
        invalid: [],
      });
    }),
);

test('an unpinned hf download in options.commands, the nx key of package.json and nx.json target defaults is reported', () => {
  // Arrange
  const command = 'hf download org/x --revision main';
  const projectJson = JSON.stringify({
    targets: {
      fetch: {
        executor: 'nx:run-commands',
        options: { commands: ['mkdir -p d', { command }] },
      },
    },
  });
  const packageJson = JSON.stringify({
    name: '@acme/lib',
    nx: { targets: { fetch: { command } } },
  });
  const nxJson = JSON.stringify({
    targetDefaults: { fetch: [{ options: { command } }] },
  });
  const error = {
    messageId: 'unpinnedRevision',
    data: { target: 'fetch', revision: 'main' },
  };

  // Act + Assert
  ruleTester.run('no-unpinned-hf-download', rule, {
    valid: [],
    invalid: [
      {
        code: projectJson,
        filename: 'packages/lib/project.json',
        errors: [error],
      },
      {
        code: packageJson,
        filename: 'packages/lib/package.json',
        errors: [error],
      },
      { code: nxJson, filename: 'nx.json', errors: [error] },
    ],
  });
});
