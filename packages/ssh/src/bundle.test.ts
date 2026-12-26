import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';

import { build } from 'esbuild';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command } from '@zukhruf/process';

// A host bundles its program, as agent-plugin bundles models, and installs the
// bundle with no node_modules (#11285).
test('a bundled host reads a private key in a folder with no node_modules', async (t) => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('ssh-bundle-');
  const outfile = join(folder.path, 'host.mjs');
  await build({
    stdin: {
      contents: `
import { generateKeyPairSync } from 'node:crypto';
import { PrivateKey } from '@zukhruf/ssh';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs1', format: 'pem' });
console.log(PrivateKey.parse(pem).publicKey.type);
`,
      resolveDir: import.meta.dirname,
    },
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    logLevel: 'silent',
    // What the README tells a host to give ssh2.
    external: ['cpu-features'],
    banner: {
      js: "import { createRequire as nodeCreateRequire } from 'node:module'; const require = nodeCreateRequire(import.meta.url);",
    },
    define: { __dirname: 'import.meta.dirname' },
  });

  // Act
  const run = await new Command(process.execPath, [outfile], {
    env: process.env,
    clock: globalThis,
    cwd: folder.path,
  }).run({ signal: t.signal });

  // Assert
  assert.equal(run.exitCode, 0, run.output);
  assert.equal(run.stdout.trim(), 'ssh-rsa');
});
