import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { Linter } from 'eslint';
import tseslint from 'typescript-eslint';

import { Command } from '@zukhruf/process';

import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import { typescriptRuleTester } from '../testing/rule-tester.ts';
import rule from './top-level-await.ts';

const awaitMain = [{ messageId: 'awaitMain' }];
const MAIN = `async function main() {}\n`;

function fixed(code: string): string {
  return new Linter({ configType: 'flat' }).verifyAndFix(
    code,
    [
      {
        files: ['**/*.mts'],
        languageOptions: { parser: tseslint.parser },
        plugins: { 'modern-node': { rules: { 'top-level-await': rule } } },
        rules: { 'modern-node/top-level-await': 'error' },
      },
    ],
    { filename: 'file.mts' },
  ).output;
}

async function runProgram(
  code: string,
): Promise<{ stdout: string; exitCode: number | undefined }> {
  const { stdout, exitCode } = await new Command(
    process.execPath,
    ['--input-type=module', '--eval', code],
    { env: process.env, clock: globalThis },
  ).run();
  return { stdout, exitCode };
}

// Each test runs programs of its own, so the tests run at the same time.
describe('top-level-await', () => {
  test('a fixed program that fails prints and exits as the original program does', async () => {
    // Arrange
    const main = `async function main() {\n  console.log('start');\n  await null;\n  throw new Error('no input');\n}\n`;
    const programs = [
      `${main}main().catch((error) => {\n  console.log(error.message);\n  process.exitCode = 3;\n});`,
      `${main}main().catch(function (error) { console.log(error.message); });`,
      `${main}main().catch(async (error) => {\n  await null;\n  console.log(error.message);\n  throw error;\n});`,
      `${main}main().catch((error) => console.log(error.message));`,
      `${main}const report = (error) => console.log(error.message);\nmain().catch(report);`,
      `${main}void main();`,
      `${main}main();`,
    ];

    // Act
    const runs = await Promise.all(
      programs.map(async (code) => ({
        before: await runProgram(code),
        after: await runProgram(fixed(code)),
      })),
    );

    // Assert
    assert.deepEqual(
      programs.filter((code) => fixed(code) === code),
      [],
    );
    assert.deepEqual(
      runs.map(({ after }) => after),
      runs.map(({ before }) => before),
    );
    assert.deepEqual(
      runs.map(({ after }) => after.exitCode),
      [3, 0, 1, 0, 0, 1, 1],
    );
  });

  test('a handler at the end of the program becomes a catch clause', () => {
    typescriptRuleTester().run('top-level-await', rule, {
      valid: [],
      invalid: [
        {
          code: `${MAIN}main().catch((error) => {\n  // The shell reads it.\n  process.exitCode = 1;\n});`,
          output: `${MAIN}try {\n  await main();\n} catch (error) {\n  // The shell reads it.\n  process.exitCode = 1;\n}`,
          errors: awaitMain,
          filename: 'file.mts',
        },
        {
          code: `${MAIN}main(process.argv).catch(function (error: unknown) { report(error); });`,
          output: `${MAIN}try {\n  await main(process.argv);\n} catch (error: unknown) { report(error); }`,
          errors: awaitMain,
          filename: 'file.mts',
        },
        {
          code: `${MAIN}void main().catch(() => process.exit(1));`,
          output: `${MAIN}try {\n  await main();\n} catch {\n  process.exit(1);\n}`,
          errors: awaitMain,
          filename: 'file.mts',
        },
        {
          code: `const main = async () => {};\nmain().catch(console.error);`,
          output: `const main = async () => {};\ntry {\n  await main();\n} catch (error) {\n  console.error(error);\n}`,
          errors: awaitMain,
          filename: 'file.mts',
        },
      ],
    });
  });

  test('a main() that nothing handles is awaited', () => {
    typescriptRuleTester().run('top-level-await', rule, {
      valid: [],
      invalid: [
        {
          code: `${MAIN}void main();`,
          output: `${MAIN}await main();`,
          errors: awaitMain,
          filename: 'file.mts',
        },
        {
          code: `${MAIN}main(readInput())`,
          output: `${MAIN}await main(readInput());`,
          errors: awaitMain,
          filename: 'file.mts',
        },
      ],
    });
  });

  test('a rewrite that could change the program is reported with no fix', () => {
    const reported = [
      // Code after the start runs before main ends.
      `main().catch(report);\nserve();`,
      `if (import.meta.main) main().catch(report);`,
      // An importer of the module would wait for main.
      `export const port = 1;\nmain();`,
      `main().then(done).catch(report);`,
      `main().finally(close);`,
      `main().then(done);`,
      `main().catch();`,
      `main().catch(undefined);`,
      `main().catch(report, close);`,
      `main().catch(reporter());`,
      `main().catch(error.log);`,
      // The handler does not see an argument that throws.
      `main(readInput()).catch(report);`,
      `main().catch(({ message }) => { report(message); });`,
      `main().catch((error: Error) => { report(error); });`,
      `main().catch((error, ...rest) => { report(error); });`,
      `main().catch((error) => { if (error.quiet) return; report(error); });`,
      `main().catch((error) => { var text = error.message; report(text); });`,
      `main().catch((error) => { function error() {} });`,
      `main().catch((error) => ({ error }));`,
      `main().catch(function () { report(arguments[0]); });`,
      `main().catch(function () { report(new.target); });`,
      `main().catch(function retry(error) { retry(error); });`,
      `main() /* The program. */.catch(report);`,
    ];
    typescriptRuleTester().run('top-level-await', rule, {
      valid: [],
      invalid: reported.map((code) => ({
        code: `${MAIN}${code}`,
        output: null,
        errors: awaitMain,
        filename: 'file.mts',
      })),
    });
  });

  test('a return, a var or arguments of a function inside the handler does not block the fix', () => {
    typescriptRuleTester().run('top-level-await', rule, {
      valid: [],
      invalid: [
        {
          code: `${MAIN}main().catch((error) => { report(() => { var a = error; return a; }); });`,
          output: `${MAIN}try {\n  await main();\n} catch (error) { report(() => { var a = error; return a; }); }`,
          errors: awaitMain,
          filename: 'file.mts',
        },
      ],
    });
  });

  test('another promise, a main that is not an async function of the file, and a call in a function are left alone', () => {
    const allowed = [
      `chat.connect().catch(report);`,
      `writer.ended.catch(report);`,
      `async function start() {}\nstart().catch(report);`,
      `import { main } from './main.ts';\nmain().catch(report);`,
      `function main() {}\nmain();`,
      `let main = async () => {};\nmain = other;\nmain();`,
      `${MAIN}await main();`,
      `${MAIN}try { await main(); } catch (error) { report(error); }`,
      `${MAIN}const running = main();`,
      `${MAIN}export const run = () => { main().catch(report); };`,
      `${MAIN}class Program { static { void main(); } }`,
    ];
    typescriptRuleTester().run('top-level-await', rule, {
      valid: allowed.map((code) => ({ code, filename: 'file.mts' })),
      invalid: [],
    });
  });

  test('only an ES module is reported, as the extension or the nearest package.json says', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({
      'package.json': '{ "type": "module" }',
      'old/package.json': '{ "name": "old" }',
    });
    const code = `${MAIN}main();`;

    // Act, Assert
    typescriptRuleTester().run('top-level-await', rule, {
      valid: ['src/main.cts', 'src/main.cjs', 'old/src/main.ts'].map(
        (file) => ({ code, filename: workspace.path(file) }),
      ),
      invalid: ['src/main.ts', 'src/main.js', 'old/src/main.mts'].map(
        (file) => ({
          code,
          output: `${MAIN}await main();`,
          errors: awaitMain,
          filename: workspace.path(file),
        }),
      ),
    });
  });
});
