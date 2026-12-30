import assert from 'node:assert/strict';

import eslintReact from '@eslint-react/eslint-plugin';

import { describe, test } from '@zukhruf/parameterized-test';

import react from './react.ts';
import { fixtureWorkspace } from './testing/fixture-workspace.ts';
import { fixtureConfig, lint } from './testing/run-eslint.ts';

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
  include: ['**/*.tsx'],
});

// A React project config: the preset first, then the root config.
const reactProjectConfig = [
  `import react from ${JSON.stringify(import.meta.resolve('@zukhruf/eslint/react'))};`,
  fixtureConfig(
    `...react, { plugins: { zukhruf }, extends: ['zukhruf/base'] }`,
  ),
].join('\n');

// Each test starts processes of its own over a workspace of its own, so the
// tests run at the same time.
describe('react', () => {
  test('./react lints a .tsx file on ESLint 10 with type information and reports a number that renders as text', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({
      'nx.json': '{}',
      'tsconfig.json': tsconfig,
      'eslint.config.mjs': reactProjectConfig,
      'src/count.tsx': [
        `export const Count = ({ count }: { count: number }) => (`,
        `  <div>{count && <span>{count}</span>}</div>`,
        `);`,
        ``,
      ].join('\n'),
    });

    // Act
    const findings = await lint(workspace.root, ['src']);

    // Assert
    assert.ok(
      findings.some(
        ({ ruleId }) =>
          ruleId === '@eslint-react/no-leaked-conditional-rendering',
      ),
      JSON.stringify(findings),
    );
  });

  test('./react has each check that @eslint-react and eslint-plugin-react-hooks both have on in one of them', () => {
    // Arrange: a later config overrides an earlier one, as in ESLint.
    const entries = new Map(
      react.flatMap(({ rules }) => Object.entries(rules ?? {})),
    );
    const conflicts =
      eslintReact.configs['disable-conflict-eslint-plugin-react-hooks'];
    const checks = Object.keys(conflicts.rules ?? {}).map((rule) =>
      rule.replace('react-hooks/', ''),
    );

    // Act
    const owners = checks.map((check) => ({
      check,
      on: [`react-hooks/${check}`, `@eslint-react/${check}`].filter(
        (rule) => (entries.get(rule) ?? 'off') !== 'off',
      ),
    }));

    // Assert
    assert.notEqual(owners.length, 0);
    assert.deepEqual(
      owners.filter(({ on }) => on.length !== 1),
      [],
    );
  });

  test('./react leaves a package.json to manifest/recommended, also when a script holds &&', async () => {
    // Arrange: no-leaked-conditional-rendering reads type information only when
    // the text has "&&", and jsonc-eslint-parser gives none.
    await using workspace = await fixtureWorkspace({
      'nx.json': '{}',
      'tsconfig.json': tsconfig,
      'eslint.config.mjs': [
        `import react from ${JSON.stringify(import.meta.resolve('@zukhruf/eslint/react'))};`,
        fixtureConfig(
          `...react, { plugins: { zukhruf }, extends: ['zukhruf/base'] }, { plugins: { manifest }, extends: ['manifest/recommended'] }`,
        ),
      ].join('\n'),
      // A project's manifest: the workspace root keeps no script but prepare.
      'apps/fx/package.json': JSON.stringify({
        name: 'fx',
        private: true,
        scripts: { start: 'npm run build && node dist/main.js' },
      }),
    });

    // Act
    const findings = await lint(workspace.root, ['apps/fx/package.json']);

    // Assert
    assert.deepEqual(findings, []);
  });

  test('./react takes a control of @zukhruf/shadcn that a <label> wraps as the label control', async () => {
    // Arrange: Base UI names the Checkbox from its parent <label>.
    await using workspace = await fixtureWorkspace({
      'nx.json': '{}',
      'tsconfig.json': tsconfig,
      'eslint.config.mjs': reactProjectConfig,
      'src/terms.tsx': [
        `import { Checkbox } from '@zukhruf/shadcn';`,
        `export const Terms = () => (`,
        `  <label>`,
        `    <Checkbox name="terms" />`,
        `    Accept the terms`,
        `  </label>`,
        `);`,
        ``,
      ].join('\n'),
    });

    // Act
    const findings = await lint(workspace.root, ['src']);

    // Assert
    assert.deepEqual(
      findings.filter(
        ({ ruleId }) => ruleId === 'jsx-a11y-x/label-has-associated-control',
      ),
      [],
    );
  });

  test("./react finds the text of shadcn's choice card, a <label> around a Field with a Checkbox", async () => {
    // Arrange: the text is 4 levels below the <label>.
    await using workspace = await fixtureWorkspace({
      'nx.json': '{}',
      'tsconfig.json': tsconfig,
      'eslint.config.mjs': reactProjectConfig,
      'src/plan.tsx': [
        `import { Checkbox, Field, FieldContent, FieldTitle } from '@zukhruf/shadcn';`,
        `export const Plan = () => (`,
        `  <label htmlFor="pro">`,
        `    <Field orientation="horizontal">`,
        `      <Checkbox id="pro" />`,
        `      <FieldContent>`,
        `        <FieldTitle>Pro plan</FieldTitle>`,
        `      </FieldContent>`,
        `    </Field>`,
        `  </label>`,
        `);`,
        ``,
      ].join('\n'),
    });

    // Act
    const findings = await lint(workspace.root, ['src']);

    // Assert
    assert.deepEqual(
      findings.filter(
        ({ ruleId }) => ruleId === 'jsx-a11y-x/label-has-associated-control',
      ),
      [],
    );
  });

  test('./react reports a <label> whose only content is a control of @zukhruf/shadcn, as it has no text', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({
      'nx.json': '{}',
      'tsconfig.json': tsconfig,
      'eslint.config.mjs': reactProjectConfig,
      'src/terms.tsx': [
        `import { Checkbox } from '@zukhruf/shadcn';`,
        `export const Terms = () => (`,
        `  <label>`,
        `    <Checkbox name="terms" />`,
        `  </label>`,
        `);`,
        ``,
      ].join('\n'),
    });

    // Act
    const findings = await lint(workspace.root, ['src']);

    // Assert
    assert.deepEqual(
      findings
        .filter(
          ({ ruleId }) => ruleId === 'jsx-a11y-x/label-has-associated-control',
        )
        .map(({ message }) => message),
      ['A form label must have accessible text.'],
    );
  });
});
