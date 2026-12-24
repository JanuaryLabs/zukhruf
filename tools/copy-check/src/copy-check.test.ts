import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

const main = fileURLToPath(new URL('main.ts', import.meta.url));

// A helper of about 20 lines, the size that the check reports.
const helper = `
export function totals(rows: readonly { name: string; amount: number }[]) {
  const totalByName = new Map<string, number>();
  for (const row of rows) {
    const before = totalByName.get(row.name) ?? 0;
    totalByName.set(row.name, before + row.amount);
  }
  const names = [...totalByName.keys()].sort();
  const lines = names.map((name) => {
    const amount = totalByName.get(name) ?? 0;
    return name + ' has ' + amount.toFixed(2) + ' in total';
  });
  if (lines.length === 0) {
    throw new Error('The rows hold no name, so there is no total.');
  }
  return lines.join('; ');
}
`;

function check(workspace: string) {
  return new Command(process.execPath, ['--no-warnings', main], {
    env: process.env,
    clock: globalThis,
    cwd: workspace,
  }).run();
}

test('a helper copied between two test files with no ledger line fails, and names both files', async () => {
  // Arrange
  await using workspace = await new TemporaryFiles().directory('copy-check-', {
    files: {
      'packages/a/src/a.test.ts': helper,
      'packages/b/src/b.test.ts': helper,
    },
  });

  // Act
  const { exitCode, stderr } = await check(workspace.path);

  // Assert
  assert.equal(exitCode, 1);
  assert.match(stderr, /packages\/a\/src\/a\.test\.ts:\d+-\d+/);
  assert.match(stderr, /packages\/b\/src\/b\.test\.ts:\d+-\d+/);
});

test('a helper copied from a test file into src/testing with no ledger line fails', async () => {
  // Arrange
  await using workspace = await new TemporaryFiles().directory('copy-check-', {
    files: {
      'packages/a/src/a.test.ts': helper,
      'packages/b/src/testing/totals.ts': helper,
    },
  });

  // Act
  const { exitCode, stderr } = await check(workspace.path);

  // Assert
  assert.equal(exitCode, 1);
  assert.match(stderr, /packages\/b\/src\/testing\/totals\.ts/);
});

void test.each(['docs/copied-code.md', 'docs/copied-from-a.md'], (ledger) =>
  test(`one line of ${ledger} that names both files records the copy`, async () => {
    // Arrange
    await using workspace = await new TemporaryFiles().directory(
      'copy-check-',
      {
        files: {
          'packages/a/src/a.test.ts': helper,
          'packages/b/src/b.test.ts': helper,
          [`packages/b/${ledger}`]:
            '- Places: `totals` in `src/b.test.ts` and in `packages/a/src/a.test.ts`.\n',
        },
      },
    );

    // Act
    const { exitCode, stderr } = await check(workspace.path);

    // Assert
    assert.equal(stderr, '');
    assert.equal(exitCode, 0);
  }),
);

test('a ledger that names the two files on two lines records nothing', async () => {
  // Arrange
  await using workspace = await new TemporaryFiles().directory('copy-check-', {
    files: {
      'packages/a/src/a.test.ts': helper,
      'packages/b/src/b.test.ts': helper,
      'packages/b/docs/copied-code.md':
        '- Places: `one` in `src/b.test.ts` and in `src/c.test.ts`.\n- Places: `two` in `packages/a/src/a.test.ts` and in `src/d.test.ts`.\n',
    },
  });

  // Act
  const { exitCode } = await check(workspace.path);

  // Assert
  assert.equal(exitCode, 1);
});

test('a ledger line records a file by a whole path segment, so the end of another name does not count', async () => {
  // Arrange
  await using workspace = await new TemporaryFiles().directory('copy-check-', {
    files: {
      'packages/a/src/data-a.test.ts': helper,
      'packages/b/src/data-b.test.ts': helper,
      'packages/b/docs/copied-code.md':
        '- Places: `totals` in `a.test.ts` and in `b.test.ts`.\n',
    },
  });

  // Act
  const { exitCode } = await check(workspace.path);

  // Assert
  assert.equal(exitCode, 1);
});

test('a block that repeats inside one test file is not a copy', async () => {
  // Arrange
  await using workspace = await new TemporaryFiles().directory('copy-check-', {
    files: {
      'packages/a/src/a.test.ts': `${helper}\nexport const gap = 1;\n${helper}`,
    },
  });

  // Act
  const { exitCode, stderr } = await check(workspace.path);

  // Assert
  assert.equal(stderr, '');
  assert.equal(exitCode, 0);
});

test('a block smaller than a helper, such as the imports of each test file, is not a copy', async () => {
  // Arrange
  const imports = `import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
`;
  await using workspace = await new TemporaryFiles().directory('copy-check-', {
    files: {
      'packages/a/src/a.test.ts': `${imports}\nexport const a = 1;\n`,
      'packages/b/src/b.test.ts': `${imports}${helper}`,
    },
  });

  // Act
  const { exitCode, stderr } = await check(workspace.path);

  // Assert
  assert.equal(stderr, '');
  assert.equal(exitCode, 0);
});

test('a block copied between two shipped files of two packages with no ledger line fails, and names both files', async () => {
  // Arrange
  await using workspace = await new TemporaryFiles().directory('copy-check-', {
    files: {
      'packages/a/src/a.ts': helper,
      'packages/b/src/b.ts': helper,
    },
  });

  // Act
  const { exitCode, stderr } = await check(workspace.path);

  // Assert
  assert.equal(exitCode, 1);
  assert.match(
    stderr,
    /packages\/a\/src\/a\.ts:\d+-\d+ and packages\/b\/src\/b\.ts:\d+-\d+ \(\d+ tokens; "totals"\)/,
  );
});

test('a workspace with no source file fails, because a wrong glob would otherwise read as no copies', async () => {
  // Arrange
  await using workspace = await new TemporaryFiles().directory('copy-check-', {
    files: { 'packages/a/README.md': '# a\n' },
  });

  // Act
  const { exitCode } = await check(workspace.path);

  // Assert
  assert.notEqual(exitCode, 0);
});

// A helper under the 100 tokens of a byte-for-byte copy, so only the near-copy check sees it.
const summary = `
export function summary(rows: readonly { name: string; amount: number }[]) {
  const total = rows.reduce((sum, row) => sum + row.amount, 0);
  const names = rows.map((row) => row.name).sort();
  return names.join(', ') + ' have ' + total.toFixed(2) + ' in total';
}
`;
const renamed = summary.replaceAll('total', 'amounts');
// A changed literal and an extra statement, about 0.9 alike: near the threshold of 0.85.
const relabelled = summary
  .replace("' in total'", "' together'")
  .replace(
    '  return names',
    '  if (names.length === 0) return;\n  return names',
  );

// jscpd reads no file under 100 tokens and then fails the check, so each workspace has one larger test file.
const larger = { 'packages/larger/src/larger.test.ts': helper };

function nearCopyLines(stderr: string) {
  return stderr.split('\n').filter((line) => /^ {2}\w+ in /.test(line));
}

test('a helper of one name in three test files of a package, with a renamed variable and a changed literal, fails and names each pair', async () => {
  // Arrange
  await using workspace = await new TemporaryFiles().directory('copy-check-', {
    files: {
      ...larger,
      'packages/a/package.json': '{}',
      'packages/a/src/one.test.ts': summary,
      'packages/a/src/two.test.ts': renamed,
      'packages/a/src/testing/three.ts': relabelled,
    },
  });

  // Act
  const { exitCode, stderr } = await check(workspace.path);

  // Assert
  assert.equal(exitCode, 1);
  const lines = nearCopyLines(stderr);
  assert.equal(lines.length, 3, stderr);
  for (const [first, second] of [
    ['one.test.ts', 'two.test.ts'],
    ['one.test.ts', 'testing/three.ts'],
    ['two.test.ts', 'testing/three.ts'],
  ] as const) {
    assert.ok(
      lines.some(
        (line) =>
          line.startsWith('  summary in ') &&
          line.includes(`packages/a/src/${first}:`) &&
          line.includes(`packages/a/src/${second}:`),
      ),
      `${first} and ${second}: ${stderr}`,
    );
  }
});

test('a helper of one name in two test files of a package is not reported', async () => {
  // Arrange
  await using workspace = await new TemporaryFiles().directory('copy-check-', {
    files: {
      ...larger,
      'packages/a/package.json': '{}',
      'packages/a/src/one.test.ts': summary,
      'packages/a/src/two.test.ts': renamed,
    },
  });

  // Act
  const { exitCode, stderr } = await check(workspace.path);

  // Assert
  assert.equal(stderr, '');
  assert.equal(exitCode, 0);
});

test('a helper of one name in test files of three packages is not a near copy, since helpers stay copied across packages', async () => {
  // Arrange
  await using workspace = await new TemporaryFiles().directory('copy-check-', {
    files: {
      ...larger,
      'packages/a/package.json': '{}',
      'packages/a/src/one.test.ts': summary,
      'packages/b/package.json': '{}',
      'packages/b/src/two.test.ts': renamed,
      'packages/c/project.json': '{}',
      'packages/c/src/three.test.ts': relabelled,
    },
  });

  // Act
  const { exitCode, stderr } = await check(workspace.path);

  // Assert
  assert.equal(stderr, '');
  assert.equal(exitCode, 0);
});

test('a helper declared twice in one test file and once in another is in two files, so it is not reported', async () => {
  // Arrange
  await using workspace = await new TemporaryFiles().directory('copy-check-', {
    files: {
      ...larger,
      'packages/a/package.json': '{}',
      'packages/a/src/one.test.ts': `${summary}\nnamespace again {\n}\n${renamed.replace('export ', '')}`,
      'packages/a/src/two.test.ts': relabelled,
    },
  });

  // Act
  const { exitCode, stderr } = await check(workspace.path);

  // Assert
  assert.equal(stderr, '');
  assert.equal(exitCode, 0);
});

test('helpers of one name in three test files whose bodies differ are not near copies', async () => {
  // Arrange
  await using workspace = await new TemporaryFiles().directory('copy-check-', {
    files: {
      ...larger,
      'packages/a/package.json': '{}',
      'packages/a/src/one.test.ts': summary,
      'packages/a/src/two.test.ts': `
export function summary(rows: readonly { name: string; amount: number }[]) {
  if (rows.length === 0) throw new Error('There is no row to sum.');
  return Math.max(...rows.map(({ amount }) => amount));
}
`,
      'packages/a/src/three.test.ts': `
export async function summary(path: string) {
  const text = await readFile(path, 'utf8');
  return JSON.parse(text) as { name: string };
}
`,
    },
  });

  // Act
  const { exitCode, stderr } = await check(workspace.path);

  // Assert
  assert.equal(stderr, '');
  assert.equal(exitCode, 0);
});

test('one ledger line that names the three files records the near copies of a helper', async () => {
  // Arrange
  await using workspace = await new TemporaryFiles().directory('copy-check-', {
    files: {
      ...larger,
      'packages/a/package.json': '{}',
      'packages/a/src/one.test.ts': summary,
      'packages/a/src/two.test.ts': renamed,
      'packages/a/src/three.test.ts': relabelled,
      'packages/a/docs/copied-code.md':
        '- Places: `src/one.test.ts`, `src/two.test.ts` and `src/three.test.ts`.\n',
    },
  });

  // Act
  const { exitCode, stderr } = await check(workspace.path);

  // Assert
  assert.equal(stderr, '');
  assert.equal(exitCode, 0);
});

test('a helper of a line or two that three test files declare alike fails', async () => {
  // Arrange
  const open = `
const open = (directory: string) => new SqliteStore(directory, { clock: globalThis });
`;
  await using workspace = await new TemporaryFiles().directory('copy-check-', {
    files: {
      ...larger,
      'packages/a/package.json': '{}',
      'packages/a/src/one.test.ts': open,
      'packages/a/src/two.test.ts': open,
      'packages/a/src/three.test.ts': open,
    },
  });

  // Act
  const { exitCode, stderr } = await check(workspace.path);

  // Assert
  assert.equal(exitCode, 1);
  assert.equal(
    nearCopyLines(stderr).filter((line) => line.startsWith('  open in '))
      .length,
    3,
    stderr,
  );
});

test('a helper of a line or two that differs in the one name it is for, such as its store class, is not a near copy', async () => {
  // Arrange
  const open = (store: string) => `
function open(directory: string) {
  return new ${store}(directory, { clock: globalThis });
}
`;
  await using workspace = await new TemporaryFiles().directory('copy-check-', {
    files: {
      ...larger,
      'packages/a/package.json': '{}',
      'packages/a/src/one.test.ts': open('SqliteStore'),
      'packages/a/src/two.test.ts': open('LockFileStore'),
      'packages/a/src/three.test.ts': open('SocketStore'),
    },
  });

  // Act
  const { exitCode, stderr } = await check(workspace.path);

  // Assert
  assert.equal(stderr, '');
  assert.equal(exitCode, 0);
});

void test.each(
  [
    { copy: 'renamed', two: renamed },
    { copy: 'relabelled', two: relabelled },
  ],
  ({ copy, two }) =>
    test(`a helper of one name in shipped files of two packages, ${copy}, fails and names the pair`, async () => {
      // Arrange
      await using workspace = await new TemporaryFiles().directory(
        'copy-check-',
        {
          files: {
            ...larger,
            'packages/a/src/one.ts': summary,
            'packages/b/src/two.ts': two,
          },
        },
      );

      // Act
      const { exitCode, stderr } = await check(workspace.path);

      // Assert
      assert.equal(exitCode, 1);
      assert.match(
        stderr,
        /^ {2}summary in packages\/(a\/src\/one|b\/src\/two)\.ts:\d+-\d+ and packages\/(a\/src\/one|b\/src\/two)\.ts:\d+-\d+ \(/m,
      );
    }),
);

// A type guard of about 20 tokens: under the 40 tokens of a near copy, so only an identical body counts.
const isRecord = `
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
`;

test('a helper of a line that two shipped files declare alike fails', async () => {
  // Arrange
  await using workspace = await new TemporaryFiles().directory('copy-check-', {
    files: {
      ...larger,
      'packages/a/src/one.ts': isRecord,
      'packages/b/src/two.ts': isRecord,
    },
  });

  // Act
  const { exitCode, stderr } = await check(workspace.path);

  // Assert
  assert.equal(exitCode, 1);
  assert.match(stderr, /^ {2}isRecord in /m);
});

test('a helper under 10 tokens that two shipped files declare alike, such as an empty callback, is not a copy', async () => {
  // Arrange
  const none = 'export const none = () => false;\n';
  await using workspace = await new TemporaryFiles().directory('copy-check-', {
    files: {
      ...larger,
      'packages/a/src/one.ts': none,
      'packages/b/src/two.ts': none,
    },
  });

  // Act
  const { exitCode, stderr } = await check(workspace.path);

  // Assert
  assert.equal(stderr, '');
  assert.equal(exitCode, 0);
});

test('a type guard of another name in two shipped files fails when its body is the same, and names both names', async () => {
  // Arrange
  await using workspace = await new TemporaryFiles().directory('copy-check-', {
    files: {
      ...larger,
      'packages/a/src/one.ts': isRecord,
      'packages/b/src/two.ts': isRecord.replace('isRecord', 'isObject'),
    },
  });

  // Act
  const { exitCode, stderr } = await check(workspace.path);

  // Assert
  assert.equal(exitCode, 1);
  assert.match(
    stderr,
    /^ {2}(isRecord and isObject|isObject and isRecord) in /m,
  );
});

test('shipped helpers of two names whose bodies differ in a name are not a copy', async () => {
  // Arrange
  await using workspace = await new TemporaryFiles().directory('copy-check-', {
    files: {
      ...larger,
      'packages/a/src/one.ts': isRecord,
      'packages/b/src/two.ts': isRecord
        .replace('isRecord', 'isObject')
        .replaceAll('value', 'input'),
    },
  });

  // Act
  const { exitCode, stderr } = await check(workspace.path);

  // Assert
  assert.equal(stderr, '');
  assert.equal(exitCode, 0);
});

void test.each(
  [
    {
      line: 'a line that names both files and the helper',
      ledger:
        '| `isRecord` in `src/two.ts` | `isRecord` in `packages/a/src/one.ts` | Nothing. |\n',
      exitCode: 0,
    },
    {
      line: 'a line that names only the two files',
      ledger: '- Places: `src/two.ts` and `packages/a/src/one.ts`.\n',
      exitCode: 0,
    },
    {
      line: 'a line that names both files and another helper',
      ledger:
        '| `isString` in `src/two.ts` | `isString` in `packages/a/src/one.ts` | Nothing. |\n',
      exitCode: 1,
    },
    {
      line: 'a line that names both files and a helper whose name starts with the copy',
      ledger:
        '| `isRecordOf` in `src/two.ts` | `isRecordOf` in `packages/a/src/one.ts` | Nothing. |\n',
      exitCode: 1,
    },
  ],
  ({ line, ledger, exitCode: expected }) =>
    test(`${line} gives the check exit code ${expected} for a copied helper`, async () => {
      // Arrange
      await using workspace = await new TemporaryFiles().directory(
        'copy-check-',
        {
          files: {
            ...larger,
            'packages/a/src/one.ts': isRecord,
            'packages/b/src/two.ts': isRecord,
            'packages/b/docs/copied-code.md': ledger,
          },
        },
      );

      // Act
      const { exitCode } = await check(workspace.path);

      // Assert
      assert.equal(exitCode, expected);
    }),
);

void test.each(
  [
    {
      line: 'a line that names both files and the test the block sits in',
      ledger:
        '- Places: the test "sums each name" in `src/b.test.ts` and in `packages/a/src/a.test.ts`.\n',
      exitCode: 0,
    },
    {
      line: 'a line that names both files and another test',
      ledger:
        '- Places: the test "counts each name" in `src/b.test.ts` and in `packages/a/src/a.test.ts`.\n',
      exitCode: 1,
    },
  ],
  ({ line, ledger, exitCode: expected }) =>
    test(`${line} gives the check exit code ${expected} for a copied block`, async () => {
      // Arrange
      const inTest = `import { test } from 'node:test';\n\ntest('sums each name', () => {${helper.replace('export function', 'function')}});\n`;
      await using workspace = await new TemporaryFiles().directory(
        'copy-check-',
        {
          files: {
            'packages/a/src/a.test.ts': inTest,
            'packages/b/src/b.test.ts': inTest,
            'packages/b/docs/copied-code.md': ledger,
          },
        },
      );

      // Act
      const { exitCode } = await check(workspace.path);

      // Assert
      assert.equal(exitCode, expected);
    }),
);

test('a helper that three test files declare alike, one with the trailing comma of a list over lines, fails', async () => {
  // Arrange
  const node = (source: string) =>
    `
const node = (source: string) =>
  new Command(process.execPath, ['-e', source], { clock: globalThis, env: {} });
`.replace('env: {} }', source);
  await using workspace = await new TemporaryFiles().directory('copy-check-', {
    files: {
      ...larger,
      'packages/a/package.json': '{}',
      'packages/a/src/one.test.ts': node('env: {} }'),
      'packages/a/src/two.test.ts': node('env: {} }'),
      'packages/a/src/three.test.ts': node('\n    env: {},\n  }'),
    },
  });

  // Act
  const { exitCode, stderr } = await check(workspace.path);

  // Assert
  assert.equal(exitCode, 1);
  assert.equal(
    nearCopyLines(stderr).filter((line) => line.startsWith('  node in '))
      .length,
    3,
    stderr,
  );
});
