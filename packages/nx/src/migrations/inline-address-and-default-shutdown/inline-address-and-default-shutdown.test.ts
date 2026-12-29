import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Tree } from '@nx/devkit';

import { freshBackend } from '../../testing/backend-today.ts';
import { generatedFile } from '../../testing/generator-tree.ts';
import { replaceIn } from '../../testing/replace-in.ts';
import { restoreAddressConstants } from '../../testing/restore-address-constants.ts';
import inlineAddressAndDefaultShutdown from './inline-address-and-default-shutdown.ts';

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

test('a server.ts that reads the port in another line too keeps its constants, with a next step, and the export moves', async () => {
  const tree = await before();
  replaceIn(tree, 'src/server.ts', [
    ['\ntry {\n', "\nlog.info({ event: 'server.starting', port });\n\ntry {\n"],
  ]);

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
});

test('the export and its import both stay when a third file imports it by name, with a next step, and the address moves', async () => {
  const edit = (tree: Tree) => {
    tree.write(
      `${root}/src/jobs/worker.ts`,
      "import { shutdownTelemetry } from '../instrumentation.ts';\n\nawait shutdownTelemetry();\n",
    );
  };
  const tree = await before();
  edit(tree);
  const instrumentation = generatedFile(tree, instrumentationPath);

  const { nextSteps } = await inlineAddressAndDefaultShutdown(tree);

  const server = generatedFile(tree, serverPath);
  assert.match(server, /^import \{ shutdownTelemetry\b/m);
  assert.equal(generatedFile(tree, instrumentationPath), instrumentation);
  assert.match(server, /^ {8}port: Number\(process\.env\.PORT\),$/m);
  assert.deepEqual(nextSteps, [shutdownStep(`${root}/src/jobs/worker.ts has`)]);
});
