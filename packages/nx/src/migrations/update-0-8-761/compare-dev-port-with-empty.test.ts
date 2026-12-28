import assert from 'node:assert/strict';

import type { Tree } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { devPortTs } from '../../generators/react-app/files.ts';
import reactAppGenerator from '../../generators/react-app/generator.ts';
import {
  changes,
  generatedFile,
  generatorTree,
} from '../../testing/generator-tree.ts';
import compareDevPortWithEmpty from './compare-dev-port-with-empty.ts';

const path = 'apps/web/vite.config.ts';
const todaysPort = /^ {6}port:\n {8}underPortless [^,]+: (\d+),\n/m;
const formerPort = (port: number) =>
  `      port: underPortless && process.env.PORT ? Number(process.env.PORT) : ${port},\n`;

const nextStep = (line: number) =>
  `compare-dev-port-with-empty: ${path}:${line} uses process.env.PORT as a condition, which strict-boolean-expressions refuses, in a form that this migration does not rewrite, so it stays; compare it with the empty string by hand (#10725).`;

/** The vite.config.ts of react-app with the port lines that this migration writes, which react-app wrote up to 0.8.857. */
async function reactAppTree(): Promise<{ tree: Tree; written: string }> {
  const tree = generatorTree();
  await reactAppGenerator(tree, { directory: 'apps/web' });
  const written = generatedFile(tree, path).replace(
    '      port: 5173,\n',
    devPortTs(5173),
  );
  return { tree, written };
}

/** A workspace with one web app, whose vite.config.ts is `config`. */
function webApp(config: string): Tree {
  const tree = generatorTree();
  tree.write('apps/web/project.json', '{ "name": "web" }\n');
  tree.write('apps/web/package.json', '{ "name": "@acme/web" }\n');
  tree.write(path, config);
  return tree;
}

test('a web app gets the port lines that react-app wrote after it, and a second run changes nothing', async () => {
  const { tree, written } = await reactAppTree();
  assert.match(written, todaysPort);
  tree.write(path, written.replace(todaysPort, formerPort(5173)));
  assert.notEqual(generatedFile(tree, path), written);

  const { nextSteps } = await compareDevPortWithEmpty(tree);

  assert.equal(generatedFile(tree, path), written);
  assert.deepEqual(nextSteps, []);
  const migrated = changes(tree);
  await compareDevPortWithEmpty(tree);
  assert.deepEqual(changes(tree), migrated);
});

void test.each(
  [
    'process.env.PORT ? Number(process.env.PORT) : undefined',
    'process.env.PORT && Number(process.env.PORT)',
    'Number(process.env.PORT || 5173)',
    '!process.env.PORT ? 5173 : Number(process.env.PORT)',
    'process.env.PORT && underPortless ? 1 : 2',
    'underPortless && process.env.PORT ? 1 : 2',
    '(underPortless || process.env.PORT) && 1',
    '(process.env.PORT) ? 1 : 2',
    "process.env['PORT'] ? 1 : 2",
    "process['env'].PORT ? 1 : 2",
    '(() => { if (process.env.PORT) return 1; return 2; })()',
    '(() => { while (process.env.PORT) return 1; return 2; })()',
    '(() => { do { return 1; } while (process.env.PORT); })()',
    '(() => { for (; process.env.PORT; ) return 1; return 2; })()',
  ],
  (port) =>
    test(`the condition of port: ${port} stays, with a next step that names its line`, async () => {
      const config = `export default {\n  server: {\n    port: ${port},\n  },\n};\n`;
      const tree = webApp(config);

      const { nextSteps } = await compareDevPortWithEmpty(tree);

      assert.equal(generatedFile(tree, path), config);
      assert.deepEqual(nextSteps, [nextStep(3)]);
    }),
);

void test.each(
  [
    "'' !== process.env.PORT ? 1 : 2",
    "(process.env.PORT ?? '') !== '' ? 1 : 2",
    'process.env.PORT ?? 5173',
    '+process.env.PORT',
    'underPortless ? process.env.PORT : 5173',
    'underPortless && process.env.PORT',
    'Number(process.env.PORT) || 5173',
    'process.env.API_PORT ? 1 : 2',
    'options.env.PORT ? 1 : 2',
    '1 // process.env.PORT ? 1 : 2',
  ],
  (port) =>
    test(`port: ${port} has no refused condition on PORT, so it gets no next step`, async () => {
      const tree = webApp(
        `export default {\n  server: {\n    port: ${port}\n  },\n};\n`,
      );

      const { nextSteps } = await compareDevPortWithEmpty(tree);

      assert.deepEqual(nextSteps, []);
    }),
);

test('the next steps name the lines of the file as the migration leaves it, each once', async () => {
  const tree = webApp(
    `const a = {b:1,




c:2};
export default {
  server: {
${formerPort(5173)}      host: process.env.PORT ? true : 'localhost',
      strictPort: !process.env.PORT || !process.env.PORT,
  },
};
`,
  );
  tree.write('.prettierrc', '{ "singleQuote": true }\n');

  const { nextSteps } = await compareDevPortWithEmpty(tree);

  assert.equal(
    generatedFile(tree, path),
    `const a = {
  b: 1,

  c: 2,
};
export default {
  server: {
    port:
      underPortless && (process.env.PORT ?? '') !== ''
        ? Number(process.env.PORT)
        : 5173,
    host: process.env.PORT ? true : 'localhost',
    strictPort: !process.env.PORT || !process.env.PORT,
  },
};
`,
  );
  assert.deepEqual(nextSteps, [nextStep(12), nextStep(13)]);
});

test('a condition in an expression of 50000 additions gets its next step', async () => {
  const tree = webApp(
    `export default {\n  server: {\n    port: process.env.PORT ? 1 : 2${' + 1'.repeat(50_000)},\n  },\n};\n`,
  );

  const { nextSteps } = await compareDevPortWithEmpty(tree);

  assert.deepEqual(nextSteps, [nextStep(3)]);
});

test('a file with 3000 nested parentheses stays, with a next step to check it by hand', async () => {
  const config = `export default {\n  server: {\n    port: ${'('.repeat(3000)}process.env.PORT${')'.repeat(3000)} ? 1 : 2,\n  },\n};\n`;
  const tree = webApp(config);

  const { nextSteps } = await compareDevPortWithEmpty(tree);

  assert.equal(generatedFile(tree, path), config);
  assert.deepEqual(nextSteps, [
    `compare-dev-port-with-empty: ${path} is nested too deep for the TypeScript parser, so it could not be read for conditions on process.env.PORT, which strict-boolean-expressions refuses; check it by hand (#10725).`,
  ]);
});

test('the port that a person chose stays', async () => {
  const { tree, written } = await reactAppTree();
  tree.write(path, written.replace(todaysPort, formerPort(5180)));

  await compareDevPortWithEmpty(tree);

  assert.equal(
    generatedFile(tree, path),
    written.replace(todaysPort, (lines) => lines.replace('5173', '5180')),
  );
});
