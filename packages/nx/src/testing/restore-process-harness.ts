import { type Tree, updateJson } from '@nx/devkit';

import { testDependencies } from '../generators/node-app/project/package-json.ts';
import { testingServerTs } from '../generators/node-app/source/harness.ts';
import { ssh2Scripts } from '../generators/root-dependencies.ts';
import { zukhrufVersion } from '../generators/versions.ts';
import { appTestBefore } from '../migrations/update-0-8-847/written-before-stack-harness.ts';
import { generatedFile } from './generator-tree.ts';

const root = 'apps/backend';

/**
 * Brings the tests of the backend that today's generators wrote in
 * `apps/backend` back to those of 0.8.846, which started the server as a
 * process, with what prisma and auth added there.
 */
export function restoreProcessHarness(tree: Tree): void {
  const stackPath = `${root}/src/testing/stack.ts`;
  const stack = generatedFile(tree, stackPath);
  const host = "        HOST: '127.0.0.1',\n";
  const auth = `        BETTER_AUTH_SECRET: 'a-secret-that-signs-only-the-cookies-of-a-test',
        BETTER_AUTH_URL: 'http://localhost',
`;
  const start = '  const server = resources.use(\n';
  const processImport = "import { NodeCommand } from '@zukhruf/process';\n";
  const harness = stack.includes('migrated.database(')
    ? testingServerTs
        .replace(
          processImport,
          `import { migrated } from '@acme/db/testing';\n${processImport}`,
        )
        .replace(
          start,
          `  const database = resources.use(await migrated.database());\n${start}`,
        )
        .replace(
          host,
          `${host}        CONNECTION_STRING: database.connectionString,\n`,
        )
    : testingServerTs;
  tree.write(
    `${root}/src/testing/server.ts`,
    stack.includes('BETTER_AUTH_SECRET')
      ? harness.replace(host, `${host}${auth}`)
      : harness,
  );
  tree.delete(stackPath);
  tree.write(`${root}/src/app.test.ts`, appTestBefore);
  // prisma gave these decisions before node-app did.
  if (!stack.includes('migrated.database('))
    updateJson(
      tree,
      'package.json',
      (manifest: { allowScripts: Record<string, boolean> }) => {
        manifest.allowScripts = Object.fromEntries(
          Object.entries(manifest.allowScripts).filter(
            ([name]) => !Object.hasOwn(ssh2Scripts, name),
          ),
        );
        return manifest;
      },
    );
  updateJson(
    tree,
    `${root}/package.json`,
    (manifest: { devDependencies: Record<string, string> }) => {
      const own = Object.entries(manifest.devDependencies).filter(
        ([name]) => !Object.hasOwn(testDependencies, name),
      );
      manifest.devDependencies = {
        ...Object.fromEntries(own),
        '@zukhruf/process': zukhrufVersion,
      };
      return manifest;
    },
  );
}
