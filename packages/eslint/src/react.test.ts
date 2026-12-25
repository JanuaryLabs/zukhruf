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

  test('./react reports a list item that has no key', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({
      'nx.json': '{}',
      'tsconfig.json': tsconfig,
      'eslint.config.mjs': reactProjectConfig,
      'src/list.tsx': [
        `export const List = ({ items }: { items: string[] }) => (`,
        `  <ul>{items.map((item) => <li>{item}</li>)}</ul>`,
        `);`,
        ``,
      ].join('\n'),
    });

    // Act
    const findings = await lint(workspace.root, ['src']);

    // Assert
    assert.ok(
      findings.some(({ ruleId }) => ruleId === '@eslint-react/no-missing-key'),
      JSON.stringify(findings),
    );
  });

  test('./react reports a hook called in a condition one time, from @eslint-react', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({
      'nx.json': '{}',
      'tsconfig.json': tsconfig,
      'eslint.config.mjs': reactProjectConfig,
      'src/toggle.tsx': [
        `import { useState } from 'react';`,
        `export function Toggle({ on }: { on: boolean }) {`,
        `  if (on) {`,
        `    useState(0);`,
        `  }`,
        `  return <div />;`,
        `}`,
        ``,
      ].join('\n'),
    });

    // Act
    const findings = await lint(workspace.root, ['src']);

    // Assert
    const hookRules = findings
      .map(({ ruleId }) => ruleId)
      .filter((ruleId) => ruleId?.endsWith('rules-of-hooks'));
    assert.deepEqual(hookRules, ['@eslint-react/rules-of-hooks']);
  });

  void test.each(
    [
      {
        problem: 'a ref read in render',
        rule: 'react-hooks/refs',
        line: 4,
        code: [
          `import { useRef } from 'react';`,
          `export function Count() {`,
          `  const countRef = useRef(0);`,
          `  return <p>{countRef.current}</p>;`,
          `}`,
          ``,
        ],
      },
      {
        problem: 'a ref written in render',
        rule: 'react-hooks/refs',
        line: 4,
        code: [
          `import { useRef } from 'react';`,
          `export function Latest({ value }: { value: string }) {`,
          `  const latestRef = useRef('');`,
          `  latestRef.current = value;`,
          `  return <p>{value}</p>;`,
          `}`,
          ``,
        ],
      },
      {
        problem: 'a module variable assigned in render',
        rule: 'react-hooks/globals',
        line: 3,
        code: [
          `let renders = 0;`,
          `export function Counter() {`,
          `  renders += 1;`,
          `  return <p>{renders}</p>;`,
          `}`,
          ``,
        ],
      },
      {
        problem: 'a prop mutated in render',
        rule: 'react-hooks/immutability',
        line: 2,
        code: [
          `export function Name({ user }: { user: { name: string } }) {`,
          `  user.name = 'Ada';`,
          `  return <p>{user.name}</p>;`,
          `}`,
          ``,
        ],
      },
      {
        problem: 'a state value mutated in render',
        rule: 'react-hooks/immutability',
        line: 4,
        code: [
          `import { useState } from 'react';`,
          `export function Name() {`,
          `  const [user] = useState({ name: '' });`,
          `  user.name = 'Ada';`,
          `  return <p>{user.name}</p>;`,
          `}`,
          ``,
        ],
      },
    ],
    ({ problem, rule, line, code }) =>
      test(`./react reports ${problem} one time, from eslint-plugin-react-hooks`, async () => {
        // Arrange
        await using workspace = await fixtureWorkspace({
          'nx.json': '{}',
          'tsconfig.json': tsconfig,
          'eslint.config.mjs': reactProjectConfig,
          'src/component.tsx': code.join('\n'),
        });

        // Act
        const findings = await lint(workspace.root, ['src']);

        // Assert
        assert.deepEqual(
          findings
            .filter(({ ruleId }) => ruleId?.includes('react'))
            .map((finding) => ({ rule: finding.ruleId, line: finding.line })),
          [{ rule, line }],
        );
      }),
  );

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

  test('./react reports a React Compiler finding from eslint-plugin-react-hooks', async () => {
    // Arrange: react-hook-form's watch() is on the compiler's list of
    // incompatible library APIs.
    await using workspace = await fixtureWorkspace({
      'nx.json': '{}',
      'tsconfig.json': tsconfig,
      'eslint.config.mjs': reactProjectConfig,
      'src/form.tsx': [
        `import { useForm } from 'react-hook-form';`,
        `export function Form() {`,
        `  const { watch } = useForm();`,
        `  return <p>{watch('name')}</p>;`,
        `}`,
        ``,
      ].join('\n'),
    });

    // Act
    const findings = await lint(workspace.root, ['src']);

    // Assert
    assert.ok(
      findings.some(
        ({ ruleId }) => ruleId === 'react-hooks/incompatible-library',
      ),
      JSON.stringify(findings),
    );
  });

  test('./react reports an image that has no alt text', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({
      'nx.json': '{}',
      'tsconfig.json': tsconfig,
      'eslint.config.mjs': reactProjectConfig,
      'src/logo.tsx': 'export const Logo = () => <img src="logo.png" />;\n',
    });

    // Act
    const findings = await lint(workspace.root, ['src']);

    // Assert
    assert.ok(
      findings.some(({ ruleId }) => ruleId === 'jsx-a11y-x/alt-text'),
      JSON.stringify(findings),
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
