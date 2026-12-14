import { describe, test } from '@zukhruf/parameterized-test';

import { typescriptRuleTester } from '../testing/rule-tester.ts';
import rule from './parse-args.ts';

const reported = [
  { shape: 'an index', code: `switch (process.argv[2]) { case 'a': break; }` },
  {
    shape: 'a destructuring of slice',
    code: `const [file, mode] = process.argv.slice(2);`,
  },
  { shape: 'includes', code: `const dry = process.argv.includes('--dry');` },
  {
    shape: 'indexOf',
    code: `const at = process.argv.indexOf('--out');`,
  },
  { shape: 'length', code: `if (process.argv.length < 3) usage();` },
  {
    shape: 'a main check with argv[1]',
    code: `import { fileURLToPath } from 'node:url';\nif (process.argv[1] === fileURLToPath(import.meta.url)) main();`,
  },
  {
    shape: 'a const that holds slice(2)',
    code: `const words = process.argv.slice(2);\nrun(words);`,
  },
  { shape: 'a computed argv key', code: `const [, , a] = process['argv'];` },
  {
    shape: 'a slice of slice(2) passed to a call',
    code: `run(process.argv.slice(2).slice(1));`,
  },
  {
    shape: 'an item read with at() passed to a call',
    code: `run(process.argv.at(2));`,
  },
  {
    shape: 'a property other than args of an object passed to a call',
    code: `run({ words: process.argv.slice(2) });`,
  },
  {
    shape: 'an args property of an object that goes to no call',
    code: `const options = { args: process.argv.slice(2) };`,
  },
];

const allowed = [
  {
    shape: 'process.argv passed whole to a call',
    code: `program.parse(process.argv);`,
  },
  {
    shape: 'process.argv passed whole to a wrapper',
    code: `yargs(hideBin(process.argv));`,
  },
  {
    shape: 'process.argv.slice(n) passed whole to a call',
    code: `run(process.argv.slice(2));`,
  },
  {
    shape: 'the args of an object passed to parseArgs',
    code: `import { parseArgs } from 'node:util';\nparseArgs({ args: process.argv.slice(2), allowPositionals: true });`,
  },
  {
    shape: 'a process that the file declares',
    code: `export function first(process: { argv: string[] }) { return process.argv[0]; }`,
  },
  {
    shape: 'an argv of another object',
    code: `const [a] = options.argv;`,
  },
  {
    shape: "argv[1] read as the entry script's path, to run the CLI again",
    code: `import path from 'node:path';\nconst entry = process.argv[1];\nif (entry !== undefined) spawn(process.execPath, [path.resolve(entry), 'token']);`,
  },
];

describe('parse-args', () => {
  void test.each(reported, ({ shape, code }) =>
    test(`reports ${shape}`, () => {
      typescriptRuleTester().run('parse-args', rule, {
        valid: [],
        invalid: [{ code, errors: [{ messageId: 'byHand' }] }],
      });
    }),
  );

  void test.each(allowed, ({ shape, code }) =>
    test(`allows ${shape}`, () => {
      typescriptRuleTester().run('parse-args', rule, {
        valid: [{ code }],
        invalid: [],
      });
    }),
  );
});
