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
  {
    shape: 'includes on an array that slice(2) is spread into',
    code: `const dry = [...process.argv.slice(2)].includes('--dry');`,
  },
  {
    shape: 'a const that holds a spread copy, read by index',
    code: `const words = [...process.argv];\nrun(words[2]);`,
  },
  {
    shape: 'a loop over a spread copy',
    code: `for (const word of [...process.argv]) run(word);`,
  },
  {
    shape: 'find passed to a call in an array',
    code: `run([process.argv.find((word) => word === '--dry')]);`,
  },
  {
    shape: 'an index passed to a call in an array',
    code: `run(['a', process.argv[2]]);`,
  },
  {
    shape: 'an index with a non-null assertion passed to a call',
    code: `run(process.argv[2]!);`,
  },
  {
    shape: 'a destructuring of slice(2) with a type assertion',
    code: `const [file] = process.argv.slice(2) as [string];`,
  },
  {
    shape:
      'a spread copy in an args property of an object that goes to no call',
    code: `const options = { args: ['run', ...process.argv.slice(2)] };`,
  },
  {
    shape: 'a spread into an object passed to a call',
    code: `run({ ...process.argv });`,
  },
  {
    shape: 'a Set of the words',
    code: `const words = new Set(process.argv);`,
  },
  {
    shape: 'a Set of a spread copy, passed to a call',
    code: `run(new Set([...process.argv.slice(2)]));`,
  },
  {
    shape: 'a Map of the words',
    code: `const words = new Map([process.argv.slice(2) as [string, string]]);`,
  },
  {
    shape: 'an Array of the words',
    code: `const words = new Array(...process.argv);`,
  },
  {
    shape: 'a typed array of the words',
    code: `const numbers = new Float64Array(process.argv.slice(2));`,
  },
  {
    shape: 'a Set of globalThis',
    code: `const words = new globalThis.Set(process.argv);`,
  },
  {
    shape: 'a Set of global',
    code: `const words = new global.Set(process.argv);`,
  },
  {
    shape: 'a Set with a type assertion',
    code: `const words = new (Set as Words)(process.argv);`,
  },
  {
    shape: 'an index on Array called with the words',
    code: `const file = Array(...process.argv)[2];`,
  },
  {
    shape: 'an index on Array.of the words',
    code: `const file = Array.of(...process.argv)[2];`,
  },
  {
    shape: 'an index on Array.from a spread copy',
    code: `const file = Array.from([...process.argv])[2];`,
  },
  {
    shape: 'an index on Array.from the words with a type assertion',
    code: `const file = Array.from(process.argv as Words)[2];`,
  },
  {
    shape: 'an index on Array.of with a computed name',
    code: `const file = Array['of'](...process.argv)[2];`,
  },
  {
    shape: 'an index on Array.of of globalThis',
    code: `const file = globalThis.Array.of(...process.argv)[2];`,
  },
  {
    shape: 'a typed array from a spread copy',
    code: `const numbers = Float64Array.from([...process.argv.slice(2)]);`,
  },
  {
    shape: 'a Map.groupBy of a spread copy',
    code: `const words = Map.groupBy([...process.argv], kindOf);`,
  },
  {
    shape: 'Array.from a spread copy, passed to a call',
    code: `run(Array.from([...process.argv]));`,
  },
  {
    shape: 'a destructuring of slice(2) with an angle-bracket assertion',
    code: `const [file] = <[string]>process.argv.slice(2);`,
  },
  {
    shape: 'a property with a computed name of an object passed to a call',
    code: `run({ [args]: process.argv.slice(2) });`,
  },
  {
    shape: 'a Set of globalThis with a type assertion',
    code: `new (globalThis as any).Set(process.argv)`,
  },
  {
    shape: 'Array.of with a type assertion, called with the words',
    code: `(Array.of as any)(...process.argv)`,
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
  {
    shape: 'slice(2) spread after a program name for a parser',
    code: `parseCLI(['vitest', ...process.argv.slice(2)]);`,
  },
  {
    shape: 'slice(2) spread into the arguments of a child program',
    code: `spawn(process.execPath, [cli, ...process.argv.slice(2)], { stdio: 'inherit' });`,
  },
  {
    shape: 'process.argv spread into an array passed to a call',
    code: `program.parse([...process.argv]);`,
  },
  {
    shape: 'slice(2) spread into the parameters of a call',
    code: `run(...process.argv.slice(2));`,
  },
  {
    shape: 'slice(2) with an as assertion passed to a call',
    code: `run(process.argv.slice(2) as Words);`,
  },
  {
    shape: 'slice(2) with a non-null assertion passed to a call',
    code: `run(process.argv.slice(2)!);`,
  },
  {
    shape: 'slice(2) with satisfies passed to a call',
    code: `run(process.argv.slice(2) satisfies string[]);`,
  },
  {
    shape: 'slice(2) spread into an asserted array passed to a call',
    code: `run(['a', ...(process.argv.slice(2) as Words)] as const);`,
  },
  {
    shape: 'slice(2) spread into the args of an object passed to a call',
    code: `fork({ args: ['run', ...process.argv.slice(2)] });`,
  },
  {
    shape: 'the argv of an object passed to a call',
    code: `run({ argv: process.argv });`,
  },
  {
    shape: 'the argv of an object passed to a constructor',
    code: `new Worker(file, { argv: process.argv.slice(2) });`,
  },
  {
    shape: 'slice(2) passed whole to a constructor',
    code: `new Parser(process.argv.slice(2));`,
  },
  {
    shape: 'slice(2) with an angle-bracket assertion passed to a call',
    code: `run(<string[]>process.argv.slice(2));`,
  },
  {
    shape: 'slice(2) spread into push of the words of a command',
    code: `words.push(...process.argv.slice(2));`,
  },
  {
    shape: 'process.argv passed whole to Array.from',
    code: `const file = Array.from(process.argv)[2];`,
  },
  {
    shape: 'the argv of an object passed to a constructor of globalThis',
    code: `new globalThis.Worker(file, { argv: process.argv.slice(2) });`,
  },
  {
    shape: 'process.argv passed whole to a Set of another object',
    code: `new parsers.Set(process.argv);`,
  },
  {
    shape: 'process.argv passed whole to a computed member of globalThis',
    code: `new globalThis[Set](process.argv);`,
  },
  {
    shape: 'the args of an object in an array passed to a call',
    code: `pm2.start([{ script: 'a.js', args: process.argv.slice(2) }]);`,
  },
];

describe('parse-args', () => {
  void test.each(reported, ({ shape, code }) =>
    test(`reports ${shape}`, () => {
      typescriptRuleTester().run('parse-args', rule, {
        valid: [],
        invalid: [
          { filename: 'cli.ts', code, errors: [{ messageId: 'byHand' }] },
        ],
      });
    }),
  );

  void test.each(allowed, ({ shape, code }) =>
    test(`allows ${shape}`, () => {
      typescriptRuleTester().run('parse-args', rule, {
        valid: [{ filename: 'cli.ts', code }],
        invalid: [],
      });
    }),
  );
});
