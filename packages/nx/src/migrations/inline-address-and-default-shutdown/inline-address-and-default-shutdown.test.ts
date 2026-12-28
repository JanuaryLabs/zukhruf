import assert from 'node:assert/strict';

import type { Tree } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import {
  backendAlone,
  freshBackend,
  withDatabase,
} from '../../testing/backend-today.ts';
import { fileContents, generatedFile } from '../../testing/generator-tree.ts';
import { replaceIn } from '../../testing/replace-in.ts';
import { restoreAddressConstants } from '../../testing/restore-address-constants.ts';
import inlineAddressAndDefaultShutdown from './inline-address-and-default-shutdown.ts';
import {
  addressConstants,
  serverTsWithConstants,
} from './written-before-inline-address.ts';

const name = 'inline-address-and-default-shutdown';
const root = 'apps/backend';
const serverPath = `${root}/src/server.ts`;
const instrumentationPath = `${root}/src/instrumentation.ts`;

const addressStep = `${name}: ${serverPath} lost the lines node-app wrote, so its port and hostname stay. By hand: give serve() port: Number(process.env.PORT) and hostname: process.env.HOST, and remove the two constants. src/env.ts validates both variables`;
const shutdownStep = (own: string) =>
  `${name}: ${own} shutdownTelemetry in a line that node-app did not write, so the export of ${instrumentationPath} and its imports stay. By hand: make it the default export, and write import shutdownTelemetry from './instrumentation.ts' in each file that imports it`;

/** The workspace of `freshBackend` with the server of 0.8.867. */
async function before(): Promise<Tree> {
  const tree = await freshBackend();
  restoreAddressConstants(tree);
  return tree;
}

test('the server that the other tests start from is the one of 0.8.867', async () => {
  const tree = await before();

  assert.equal(generatedFile(tree, serverPath), serverTsWithConstants);
});

void test.each(
  [
    ['alone', backendAlone],
    ['with Prisma', withDatabase],
  ] as const,
  ([label, stack]) =>
    test(`a backend ${label} ends as a fresh one, and a second run changes nothing`, async () => {
      const tree = await freshBackend(stack);
      const expected = fileContents(tree);
      restoreAddressConstants(tree);
      const old = fileContents(tree);

      const first = await inlineAddressAndDefaultShutdown(tree);
      const migrated = fileContents(tree);
      const second = await inlineAddressAndDefaultShutdown(tree);

      assert.notDeepEqual(old, expected);
      assert.deepEqual(migrated, expected);
      assert.deepEqual(first, { nextSteps: [] });
      assert.deepEqual(fileContents(tree), migrated);
      assert.deepEqual(second, { nextSteps: [] });
    }),
);

void test.each(
  [
    {
      what: 'has no comment on HOST',
      from: addressConstants,
      to: 'const port = Number.parseInt(process.env.PORT, 10);\nconst hostname = process.env.HOST;\n',
    },
    {
      what: 'reads the port in another line too',
      from: '\ntry {\n',
      to: "\nlog.info({ event: 'server.starting', port });\n\ntry {\n",
    },
  ],
  ({ what, from, to }) =>
    test(`a server.ts that ${what} keeps its constants, with a next step, and the export moves`, async () => {
      const tree = await before();
      replaceIn(tree, 'src/server.ts', [[from, to]]);

      const { nextSteps } = await inlineAddressAndDefaultShutdown(tree);

      const server = generatedFile(tree, serverPath);
      assert.match(server, /^const port = /m);
      assert.match(server, /^const hostname = /m);
      assert.match(server, /^import shutdownTelemetry from/m);
      assert.match(
        generatedFile(tree, instrumentationPath),
        /^export default async function shutdownTelemetry/m,
      );
      assert.deepEqual(nextSteps, [addressStep]);
    }),
);

void test.each(
  [
    {
      what: 'server.ts imports it under another name',
      edit: (tree: Tree) => {
        replaceIn(tree, 'src/server.ts', [
          [
            'import { shutdownTelemetry }',
            'import { shutdownTelemetry as stop }',
          ],
          ['cleanup.defer(shutdownTelemetry)', 'cleanup.defer(stop)'],
        ]);
      },
      own: `${serverPath} has`,
    },
    {
      what: 'instrumentation.ts has another default export',
      edit: (tree: Tree) => {
        const own = generatedFile(tree, instrumentationPath);
        tree.write(instrumentationPath, `${own}\nexport default sdk;\n`);
      },
      own: `${instrumentationPath} has`,
    },
    {
      what: 'a third file imports it by name',
      edit: (tree: Tree) => {
        tree.write(
          `${root}/src/jobs/worker.ts`,
          "import { shutdownTelemetry } from '../instrumentation.ts';\n\nawait shutdownTelemetry();\n",
        );
      },
      own: `${root}/src/jobs/worker.ts has`,
    },
  ],
  ({ what, edit, own }) =>
    test(`the export and its import both stay when ${what}, with a next step, and the address moves`, async () => {
      const tree = await before();
      edit(tree);
      const instrumentation = generatedFile(tree, instrumentationPath);

      const { nextSteps } = await inlineAddressAndDefaultShutdown(tree);

      const server = generatedFile(tree, serverPath);
      assert.match(server, /^import \{ shutdownTelemetry\b/m);
      assert.equal(generatedFile(tree, instrumentationPath), instrumentation);
      assert.match(server, /^ {8}port: Number\(process\.env\.PORT\),$/m);
      assert.deepEqual(nextSteps, [shutdownStep(own)]);
    }),
);
