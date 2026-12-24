import { type Tree, formatFiles, joinPathFragments } from '@nx/devkit';

import { cliPrismaTs } from '../../generators/auth/files.ts';
import { causeAssertionsTs } from '../../generators/node-app/source/app-test.ts';
import { apiRoutesTs } from '../../generators/node-app/source/app.ts';
import { portTs } from '../../generators/node-app/source/server.ts';
import { datasourceUrlsTs } from '../../generators/prisma/files.ts';
import { projectRootsWith } from '../workspace.ts';

const name = 'correct-strict-lint-findings';

interface Edit {
  /** The file, from the project root. */
  file: string;
  /** The content with the text of the generator replaced, or the same content when it is not there. */
  replace: (content: string, tree: Tree, root: string) => string;
  /** The construct that the lint refuses, in any form. */
  refused: RegExp;
  /** What to do by hand with a refused construct that stays. */
  byHand: string;
}

/** A list of `import()` calls and nothing else, as app.ts asks a person to extend it. */
const generatedRoutes =
  /^for await \(const route of \[((?:\s*import\('[^']+'\),?)+\s*)\]\) \{\n {2}route\.default\(app\.basePath\('\/api'\)\);\n\}\n/m;

/** A declaration or an import of the name that the new lines declare. */
const declaresApi =
  /\b(?:const|let|var|function|class|import) api\b|\bimport \{[^}]*\bapi\b[^}]*\}/;

const edits: Edit[] = [
  {
    file: 'src/app.ts',
    replace: (content) =>
      content.includes('\nconst app = new Hono();\n') &&
      !declaresApi.test(content)
        ? content.replace(generatedRoutes, (_, modules: string) =>
            apiRoutesTs(modules),
          )
        : content,
    refused: /for await \(const \w+ of \[|\(app\.basePath\('\/api'\)[,)]/,
    byHand:
      "mount the routes on a Hono of their own: const api = new Hono(), a plain for...of over await Promise.all([...]) that calls each module with api, then app.route('/api', api).",
  },
  {
    file: 'src/server.ts',
    // Without the default of env.ts, PORT can be missing and the fallback works.
    replace: (content, tree, root) =>
      /^ {2}PORT: z\.string\(\)\.optional\(\)\.default\('\d+'\),$/m.test(
        tree.read(joinPathFragments(root, 'src/env.ts'), 'utf-8') ?? '',
      )
        ? content.replace(
            "const port = Number.parseInt(process.env.PORT ?? '3000', 10);",
            portTs,
          )
        : content,
    refused: /process\.env\.PORT \?\?/,
    byHand:
      'give PORT a default in src/env.ts and read process.env.PORT alone.',
  },
  {
    file: 'src/app.test.ts',
    replace: (content) =>
      content.replace(
        "  assert.ok(typeof body === 'object' && body !== null && 'cause' in body);\n",
        causeAssertionsTs,
      ),
    refused: /assert\.ok\([^;]*&&\s*'cause' in body,?\s*\)/,
    byHand: 'assert each part of the condition by itself.',
  },
  {
    file: 'src/auth.cli.ts',
    replace: (content) =>
      content.replace(
        `  prisma: createPrisma({
    connectionString: process.env.CONNECTION_STRING ?? '',
  }),
`,
        cliPrismaTs,
      ),
    refused: /process\.env\.CONNECTION_STRING \?\?/,
    byHand:
      "give createPrisma the placeholder 'postgresql://localhost': the better-auth CLI opens no connection.",
  },
  {
    file: 'prisma.config.ts',
    replace: (content) =>
      content.replace(
        `    url: process.env.CONNECTION_STRING ? env('CONNECTION_STRING') : undefined,
    shadowDatabaseUrl: process.env.SHADOW_CONNECTION_STRING
      ? env('SHADOW_CONNECTION_STRING')
      : undefined,
`,
        datasourceUrlsTs,
      ),
    refused: /process\.env\.(?:SHADOW_)?CONNECTION_STRING\s*\?\s/,
    byHand:
      "compare each variable with the empty string: (process.env.X ?? '') === '' ? undefined : env('X').",
  },
];

/**
 * #10109. The strict rules of @zukhruf/eslint refuse seven lines that node-app,
 * auth and prisma wrote. Each is found by the file that holds it, because
 * Meddit has no sdk-it.config.ts (ADR 0017 decision 5).
 */
export default async function correctStrictLintFindings(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const nextSteps: string[] = [];
  for (const { file, replace, refused, byHand } of edits) {
    for (const root of projectRootsWith(tree, file)) {
      const path = joinPathFragments(root, file);
      const content = tree.read(path, 'utf-8') ?? '';
      const edited = replace(content, tree, root);
      if (edited !== content) {
        tree.write(path, edited);
      } else if (refused.test(content)) {
        nextSteps.push(
          `${name}: ${path} is not as the generator wrote it, so it stays, and the strict lint can refuse it. By hand: ${byHand}`,
        );
      }
    }
  }
  await formatFiles(tree);
  return { nextSteps };
}
