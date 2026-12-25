import assert from 'node:assert/strict';
import { relative } from 'node:path';

import { defineConfig } from 'eslint/config';

import { describe, test } from '@zukhruf/parameterized-test';

import zukhruf from '../plugin.ts';
import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import { fixtureConfig, lint } from '../testing/run-eslint.ts';

// `types: []` keeps the fixture from loading @types the temporary folder does
// not have.
const tsconfig = JSON.stringify({
  compilerOptions: {
    strict: true,
    noEmit: true,
    target: 'esnext',
    jsx: 'preserve',
    types: [],
  },
  include: ['**/*.ts', '**/*.tsx'],
});

const dialog = [
  `import { DialogTrigger } from '@zukhruf/shadcn';`,
  `export const Open = () => <DialogTrigger asChild><a href="/" /></DialogTrigger>;`,
  ``,
].join('\n');

const kitFindings = (
  root: string,
  findings: Awaited<ReturnType<typeof lint>>,
) =>
  findings
    .filter(({ ruleId }) =>
      ['zukhruf/require-shadcn-config', 'zukhruf/no-as-child'].includes(
        ruleId ?? '',
      ),
    )
    .map(({ file, ruleId }) => `${relative(root, file)}: ${String(ruleId)}`);

// Each test starts processes of its own over a workspace of its own, so the
// tests run at the same time.
describe('require-shadcn-config', () => {
  test('a file that imports @zukhruf/shadcn under a config with the React community preset and base only is reported', async () => {
    // Arrange: the community preset, then base, as Meddit's web app had it.
    await using workspace = await fixtureWorkspace({
      'nx.json': '{}',
      'tsconfig.json': tsconfig,
      'eslint.config.mjs': [
        `import react from ${JSON.stringify(import.meta.resolve('@zukhruf/eslint/react'))};`,
        fixtureConfig(
          `...react, { plugins: { zukhruf }, extends: ['zukhruf/base'] }`,
        ),
      ].join('\n'),
      'src/open.tsx': dialog,
    });

    // Act
    const findings = await lint(workspace.root, ['src']);

    // Assert
    assert.deepEqual(kitFindings(workspace.root, findings), [
      'src/open.tsx: zukhruf/require-shadcn-config',
    ]);
    assert.match(
      findings.find(({ ruleId }) => ruleId === 'zukhruf/require-shadcn-config')
        ?.message ?? '',
      /extends: \['zukhruf\/shadcn'\]/,
    );
  });

  void test.each(
    [
      {
        name: 'by extends',
        shadcn: `{ plugins: { zukhruf }, extends: ['zukhruf/base', 'zukhruf/shadcn'] }`,
      },
      {
        name: 'by spread',
        shadcn: `...zukhruf.configs['base'], ...zukhruf.configs['shadcn']`,
      },
    ],
    ({ name, shadcn }) =>
      test(`the shadcn config, ${name}, runs the kit rules and satisfies the guard`, async () => {
        // Arrange
        await using workspace = await fixtureWorkspace({
          'nx.json': '{}',
          'tsconfig.json': tsconfig,
          'eslint.config.mjs': fixtureConfig(shadcn),
          'src/open.tsx': dialog,
          'src/kit.ts': `export { cn } from '@zukhruf/shadcn';\nimport type { ButtonProps } from '@zukhruf/shadcn';\nexport type Props = ButtonProps;\n`,
        });

        // Act
        const findings = await lint(workspace.root, ['src']);

        // Assert
        assert.deepEqual(
          kitFindings(workspace.root, findings),
          ['src/open.tsx: zukhruf/no-as-child'],
          shadcn,
        );
      }),
  );

  test('the plugin has no config under the old name react', () => {
    // `in`, not Object.keys: a property that is not enumerable counts too.
    assert.equal('react' in zukhruf.configs, false);
  });

  test("a config that extends 'zukhruf/react' does not load", () => {
    // Arrange
    const extending = (config: string) =>
      defineConfig({ plugins: { zukhruf }, extends: [config] });

    // Act and assert: the same config with the name shadcn loads.
    assert.notEqual(extending('zukhruf/shadcn').length, 0);
    assert.throws(() => extending('zukhruf/react'), TypeError);
  });

  test('the shadcn config scoped to some folders leaves a kit import outside them reported', async () => {
    // Arrange: the shape of zukhruf's own root config, `extends` under `files`.
    await using workspace = await fixtureWorkspace({
      'nx.json': '{}',
      'tsconfig.json': tsconfig,
      'eslint.config.mjs': fixtureConfig(`
      { plugins: { zukhruf }, extends: ['zukhruf/base'] },
      { files: ['packages/ui/**'], plugins: { zukhruf }, extends: ['zukhruf/shadcn'] },
    `),
      'packages/ui/src/open.tsx': dialog,
      'apps/web/src/open.tsx': dialog,
    });

    // Act
    const findings = await lint(workspace.root, ['packages', 'apps']);

    // Assert
    assert.deepEqual(kitFindings(workspace.root, findings).sort(), [
      'apps/web/src/open.tsx: zukhruf/require-shadcn-config',
      'packages/ui/src/open.tsx: zukhruf/no-as-child',
    ]);
  });
});
