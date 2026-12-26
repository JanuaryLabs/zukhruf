import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { Linter } from 'eslint';

import { describe, test } from '@zukhruf/parameterized-test';

import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import { NX_JSON, buildProjectGraph } from '../testing/project-graph.ts';
import {
  type Finding,
  fixed,
  fixtureConfig,
  lint,
} from '../testing/run-eslint.ts';
import { isRecord } from '../unknown-values.ts';
import rule from './dependency-checks.ts';

/** The object of a fixture's JSON file. */
function parsedObject(text: string | undefined): Record<string, unknown> {
  const value: unknown = JSON.parse(text ?? '');
  assert.ok(isRecord(value));
  return value;
}

const LEFT_PAD =
  'sha512-XI5MPzVNApjAyhQzphX8BkmKsKUxD4LdyK24iZeQ9x9KXt8ys0eo2V1lPb4fGkuVqsXHKVjTomyT2l2mnaTfZQA==';
const RIGHT_PAD =
  'sha512-bYBjgxmkvTAfgIYy328fmkwhp39v8lwVgWhhrzxPV3yHtcSqyYKe9/XOhvW48UFjATg3VuJbpsp5822ACNvkmw==';

/** The `repository` of a published fixture manifest in `directory`, which `manifest/recommended` requires. */
const repository = (directory: string) => ({
  type: 'git',
  url: 'https://github.com/fx/fx',
  directory,
});

type App = (
  | {
      /** The app's build target in project.json. */
      build: Record<string, unknown>;
    }
  | {
      /** A package.json script, which Nx turns into the build target; the app has no project.json. */
      buildScript: string;
    }
) & {
  /** The workspace packages its code imports. */
  imports?: string[];
  /** The workspace packages its code loads with `import()`. */
  lazyImports?: string[];
  /** Projects it builds after without importing them. */
  implicitDependencies?: string[];
};

interface Layout {
  /** Apps by folder name under `apps/`; each is the package `@fx/<name>`. */
  apps: Record<string, App>;
  /** nx.json `targetDefaults`. */
  targetDefaults?: Record<string, unknown>;
  greetTags?: string[];
  /** Projects greet builds after without importing them. */
  greetImplicitDependencies?: string[];
  greetDependencies?: Record<string, string>;
  /** Packages the root installs under another name, as `npm:<name>@<version>`, by alias. */
  aliases?: Record<string, { name: string; version: string }>;
  /** Fields that replace greet's own in its package.json, such as `exports`. */
  greetManifest?: Record<string, unknown>;
  /** greet's files under `src/`, by name; by default `index.ts` imports left-pad. */
  greetSource?: Record<string, string>;
  /** shout's files under `src/`, by name; by default `index.ts` imports nothing. */
  shoutSource?: Record<string, string>;
}

/**
 * A workspace of apps and two libraries: `greet` imports the npm package
 * `left-pad`, and `shout` imports nothing. Nx learns npm packages, `left-pad`
 * and `right-pad`, from the lockfile.
 */
function workspaceFiles({
  apps,
  targetDefaults = {},
  greetTags = [],
  greetImplicitDependencies = [],
  greetDependencies = { 'left-pad': '1.3.0' },
  greetManifest = {},
  aliases = {},
  greetSource = {
    'index.ts': `import leftPad from 'left-pad';\nexport const greet = () => leftPad('hi', 5);\n`,
  },
  shoutSource = {
    'index.ts': `export const shout = (text: string) => text.toUpperCase();\n`,
  },
}: Layout): Record<string, string> {
  const workspaces: [folder: string, name: string][] = [
    ...Object.keys(apps).map((name): [folder: string, name: string] => [
      `apps/${name}`,
      `@fx/${name}`,
    ]),
    ['libs/greet', '@fx/greet'],
    ['libs/shout', '@fx/shout'],
  ];
  const aliasSpecs = Object.fromEntries(
    Object.entries(aliases).map(([alias, { name, version }]) => [
      alias,
      `npm:${name}@${version}`,
    ]),
  );
  const lock = {
    name: 'fx',
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': {
        name: 'fx',
        workspaces: ['apps/*', 'libs/*'],
        dependencies: {
          'left-pad': '1.3.0',
          'right-pad': '1.0.1',
          ...aliasSpecs,
        },
      },
      ...Object.fromEntries(
        workspaces.flatMap(
          ([folder, name]): [path: string, entry: object][] => [
            [folder, { name, version: '0.0.0' }],
            [`node_modules/${name}`, { resolved: folder, link: true }],
          ],
        ),
      ),
      'node_modules/left-pad': {
        version: '1.3.0',
        resolved: 'https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz',
        integrity: LEFT_PAD,
      },
      ...Object.fromEntries(
        Object.entries(aliases).map(([alias, { name, version }]) => [
          `node_modules/${alias}`,
          {
            name,
            version,
            resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`,
            integrity: LEFT_PAD,
          },
        ]),
      ),
      'node_modules/right-pad': {
        version: '1.0.1',
        resolved: 'https://registry.npmjs.org/right-pad/-/right-pad-1.0.1.tgz',
        integrity: RIGHT_PAD,
      },
    },
  };
  const appFiles = Object.entries(apps).flatMap(
    ([name, app]): [path: string, text: string][] => {
      // With no dependencies section at all, Nx lists every package it
      // detects, ignored ones included.
      const manifest = {
        name: `@fx/${name}`,
        version: '0.0.0',
        repository: repository(`apps/${name}`),
        dependencies: {},
      };
      const source = [
        ...(app.imports ?? ['@fx/greet']).map(
          (pkg, index) =>
            `import * as m${index} from '${pkg}';\nconsole.log(m${index});\n`,
        ),
        ...(app.lazyImports ?? []).map((pkg) => `void import('${pkg}');\n`),
      ].join('');
      return 'build' in app
        ? [
            [`apps/${name}/package.json`, JSON.stringify(manifest)],
            [
              `apps/${name}/project.json`,
              JSON.stringify({
                name,
                projectType: 'application',
                implicitDependencies: app.implicitDependencies ?? [],
                targets: { build: app.build },
              }),
            ],
            [`apps/${name}/src/main.ts`, source],
          ]
        : [
            [
              `apps/${name}/package.json`,
              JSON.stringify({
                ...manifest,
                nx: {
                  projectType: 'application',
                  implicitDependencies: app.implicitDependencies ?? [],
                },
                scripts: { build: app.buildScript },
              }),
            ],
            [`apps/${name}/src/main.ts`, source],
          ];
    },
  );
  return {
    'nx.json': JSON.stringify({ ...parsedObject(NX_JSON), targetDefaults }),
    'package.json': JSON.stringify({
      name: 'fx',
      private: true,
      workspaces: ['apps/*', 'libs/*'],
      dependencies: {
        'left-pad': '1.3.0',
        'right-pad': '1.0.1',
        ...aliasSpecs,
      },
    }),
    'package-lock.json': JSON.stringify(lock),
    'node_modules/left-pad/package.json': JSON.stringify({
      name: 'left-pad',
      version: '1.3.0',
    }),
    'node_modules/right-pad/package.json': JSON.stringify({
      name: 'right-pad',
      version: '1.0.1',
    }),
    ...Object.fromEntries(
      Object.entries(aliases).map(([alias, { name, version }]) => [
        `node_modules/${alias}/package.json`,
        JSON.stringify({ name, version, main: 'index.js' }),
      ]),
    ),
    'eslint.config.mjs': fixtureConfig(`{
      plugins: { island, manifest },
      extends: ['island/recommended', 'manifest/recommended'],
    }`),
    ...Object.fromEntries(appFiles),
    'libs/greet/package.json': JSON.stringify({
      name: '@fx/greet',
      version: '0.0.0',
      repository: repository('libs/greet'),
      exports: { '.': './src/index.ts' },
      dependencies: greetDependencies,
      ...greetManifest,
    }),
    'libs/greet/project.json': JSON.stringify({
      name: 'greet',
      projectType: 'library',
      tags: greetTags,
      implicitDependencies: greetImplicitDependencies,
      targets: {
        build: { executor: 'nx:run-commands', options: { command: 'true' } },
      },
    }),
    ...Object.fromEntries(
      Object.entries(greetSource).map(([name, source]) => [
        `libs/greet/src/${name}`,
        source,
      ]),
    ),
    'libs/shout/package.json': JSON.stringify({
      name: '@fx/shout',
      version: '0.0.0',
      repository: repository('libs/shout'),
      exports: { '.': './src/index.ts' },
    }),
    'libs/shout/project.json': JSON.stringify({
      name: 'shout',
      projectType: 'library',
      targets: {
        build: { executor: 'nx:run-commands', options: { command: 'true' } },
      },
    }),
    ...Object.fromEntries(
      Object.entries(shoutSource).map(([name, source]) => [
        `libs/shout/src/${name}`,
        source,
      ]),
    ),
  };
}

/**
 * The files of `tools/runner`, a project outside the root workspaces, as a
 * plugin's script folder is: its own package.json asks for left-pad `range`,
 * and its own lockfile and node_modules install left-pad 1.4.0.
 */
function ownLockfileProject(range: string): Record<string, string> {
  return {
    'tools/runner/package.json': JSON.stringify({
      name: '@fx/runner',
      version: '0.0.0',
      repository: repository('tools/runner'),
      exports: { '.': './src/index.ts' },
      dependencies: { 'left-pad': range },
    }),
    'tools/runner/package-lock.json': JSON.stringify({
      name: '@fx/runner',
      lockfileVersion: 3,
      requires: true,
      packages: {
        '': { name: '@fx/runner', dependencies: { 'left-pad': range } },
        'node_modules/left-pad': {
          version: '1.4.0',
          resolved: 'https://registry.npmjs.org/left-pad/-/left-pad-1.4.0.tgz',
          integrity: LEFT_PAD,
        },
      },
    }),
    'tools/runner/node_modules/left-pad/package.json': JSON.stringify({
      name: 'left-pad',
      version: '1.4.0',
    }),
    'tools/runner/project.json': JSON.stringify({
      name: 'runner',
      projectType: 'library',
      targets: {
        build: { executor: 'nx:run-commands', options: { command: 'true' } },
      },
    }),
    'tools/runner/src/index.ts': `import leftPad from 'left-pad';\nexport const run = () => leftPad('hi', 5);\n`,
  };
}

const VITE_BUILD = { executor: '@nx/vite:build' };

const esbuild = (options?: Record<string, unknown>) => ({
  executor: '@nx/esbuild:esbuild',
  ...(options ? { options } : {}),
});

// Each test lints a workspace of its own, in ESLint processes of its own,
// so the tests run at the same time.
describe('dependency checks', () => {
  test('a bundled app must declare the npm packages its workspace imports pull in, from the root and from its folder', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace(
      workspaceFiles({ apps: { web: { build: VITE_BUILD } } }),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const fromRoot = await lint(workspace.root, ['apps/web/package.json']);
    const fromProject = await lint(workspace.path('apps/web'), [
      'package.json',
    ]);

    // Assert: left-pad comes through greet; greet itself is inlined, so not demanded.
    for (const findings of [fromRoot, fromProject]) {
      assert.equal(findings.length, 1);
      assert.equal(findings[0]?.ruleId, 'manifest/dependency-checks');
      assert.match(findings[0].message, /left-pad/);
      assert.doesNotMatch(findings[0].message, /@fx\/greet/);
    }
  });

  // greet's root imports left-pad and its ./pad subpath right-pad, as
  // @meddit/evidence-retrieval's ./dailymed alone imports yauzl.
  const greetWithSubpath = {
    greetManifest: {
      exports: { '.': './src/index.ts', './pad': './src/pad.ts' },
    },
    greetSource: {
      'index.ts': `import leftPad from 'left-pad';\nexport const greet = () => leftPad('hi', 5);\n`,
      'pad.ts': `import rightPad from 'right-pad';\nexport const pad = () => rightPad('hi', 5);\n`,
    },
  };

  /** The messages of the findings on `apps/<app>/package.json`, as one text. */
  const demandedBy =
    (workspace: { path(relativePath: string): string }, findings: Finding[]) =>
    (app: string) =>
      findings
        .filter(
          ({ file }) => file === workspace.path(`apps/${app}/package.json`),
        )
        .map(({ message }) => message)
        .join('\n');

  /**
   * A workspace whose bundled app `web` lists greet in its devDependencies,
   * as an app lists the workspace package its build.ts runs the bundler
   * through, and whose root build.ts imports greet. Its source imports
   * `imports`.
   */
  const buildScriptDevDependency = (imports: string[]) => {
    const files = workspaceFiles({
      apps: { web: { build: VITE_BUILD, imports } },
    });
    const manifest = parsedObject(files['apps/web/package.json']);
    return {
      ...files,
      'apps/web/package.json': JSON.stringify({
        ...manifest,
        devDependencies: { '@fx/greet': '0.0.0' },
      }),
      'apps/web/build.ts': `import { greet } from '@fx/greet';\ngreet();\n`,
    };
  };

  test('a bundled app does not declare the npm packages of a workspace package that only its root build script imports, though its manifest lists that package', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace(
      buildScriptDevDependency([]),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['apps/web/package.json']);

    // Assert
    assert.deepEqual(findings, []);
  });

  test('a bundled app declares the npm packages of a workspace package that its source imports and its manifest lists', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace(
      buildScriptDevDependency(['@fx/greet']),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['apps/web/package.json']);

    // Assert
    assert.equal(findings.length, 1);
    assert.equal(findings[0]?.ruleId, 'manifest/dependency-checks');
    assert.match(findings[0].message, /left-pad/);
  });

  test('a bundled app declares the npm packages of the subpaths of a workspace package it imports, not of the others', async () => {
    // Arrange: root imports greet's root only; subpath imports ./pad only.
    await using workspace = await fixtureWorkspace(
      workspaceFiles({
        apps: {
          root: { build: VITE_BUILD },
          subpath: { build: VITE_BUILD, imports: ['@fx/greet/pad'] },
        },
        ...greetWithSubpath,
      }),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, [
      'apps/root/package.json',
      'apps/subpath/package.json',
    ]);

    // Assert
    const demandedOf = demandedBy(workspace, findings);
    assert.match(demandedOf('root'), /left-pad/);
    assert.doesNotMatch(demandedOf('root'), /right-pad/);
    assert.match(demandedOf('subpath'), /right-pad/);
    assert.doesNotMatch(demandedOf('subpath'), /left-pad/);
  });

  test('a bundled app declares the npm packages of a subpath that it loads with a literal import()', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace(
      workspaceFiles({
        apps: {
          lazy: {
            build: VITE_BUILD,
            imports: [],
            lazyImports: ['@fx/greet/pad'],
          },
        },
        ...greetWithSubpath,
      }),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['apps/lazy/package.json']);

    // Assert
    const demanded = demandedBy(workspace, findings)('lazy');
    assert.match(demanded, /right-pad/);
    assert.doesNotMatch(demanded, /left-pad/);
  });

  test('a bundled app declares the npm packages of a subpath that the root of a workspace package re-exports', async () => {
    // Arrange: greet's root re-exports ./pad; lonely.ts is imported by nothing.
    await using workspace = await fixtureWorkspace(
      workspaceFiles({
        apps: { web: { build: VITE_BUILD } },
        greetManifest: greetWithSubpath.greetManifest,
        greetSource: {
          'index.ts': `export * from './pad.ts';\n`,
          'pad.ts': greetWithSubpath.greetSource['pad.ts'],
          'lonely.ts': greetWithSubpath.greetSource['index.ts'],
        },
      }),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['apps/web/package.json']);

    // Assert
    const demanded = demandedBy(workspace, findings)('web');
    assert.match(demanded, /right-pad/);
    assert.doesNotMatch(demanded, /left-pad/);
  });

  test('a bundled app declares the npm packages of a file that a workspace package loads through its #imports', async () => {
    // Arrange: greet's root imports #pad, which its imports map to pad.ts.
    await using workspace = await fixtureWorkspace(
      workspaceFiles({
        apps: { web: { build: VITE_BUILD } },
        greetManifest: {
          exports: { '.': './src/index.ts' },
          imports: { '#pad': './src/pad.ts' },
        },
        greetSource: {
          'index.ts': `export { pad } from '#pad';\n`,
          'pad.ts': greetWithSubpath.greetSource['pad.ts'],
          'lonely.ts': greetWithSubpath.greetSource['index.ts'],
        },
      }),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['apps/web/package.json']);

    // Assert
    const demanded = demandedBy(workspace, findings)('web');
    assert.match(demanded, /right-pad/);
    assert.doesNotMatch(demanded, /left-pad/);
  });

  test('a bundled app declares the npm packages of every file of a workspace package that imports a specifier no package names, such as a tsconfig paths alias', async () => {
    // Arrange: greet's root imports ~greet/pad, which only a bundler alias
    // could resolve; nothing else imports pad.ts.
    await using workspace = await fixtureWorkspace(
      workspaceFiles({
        apps: { web: { build: VITE_BUILD } },
        greetManifest: greetWithSubpath.greetManifest,
        greetSource: {
          'index.ts': `import leftPad from 'left-pad';\nimport { pad } from '~greet/pad';\nexport const greet = () => leftPad(pad(), 9);\n`,
          'pad.ts': greetWithSubpath.greetSource['pad.ts'],
        },
      }),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['apps/web/package.json']);

    // Assert
    const demanded = demandedBy(workspace, findings)('web');
    assert.match(demanded, /left-pad/);
    assert.match(demanded, /right-pad/);
  });

  test('a bundled app declares the npm packages that a generated, gitignored module of a workspace package leads to, and not those of the files no import reaches', async () => {
    // Arrange: greet's root imports its Prisma-style client, which a
    // generator writes and .gitignore keeps out of Nx's file map; the client
    // imports pad.ts, which imports right-pad. testing.ts imports left-pad,
    // and nothing the app loads imports it.
    await using workspace = await fixtureWorkspace({
      ...workspaceFiles({
        apps: { web: { build: VITE_BUILD } },
        greetDependencies: { 'right-pad': '1.0.1' },
        greetSource: {
          'index.ts': `export { client } from './generated/client.ts';\n`,
          'generated/client.ts': `import { pad } from '../pad.ts';\nexport const client = pad();\n`,
          'pad.ts': greetWithSubpath.greetSource['pad.ts'],
          'testing.ts': `import leftPad from 'left-pad';\nexport const padded = leftPad('hi', 5);\n`,
        },
      }),
      '.gitignore': 'libs/greet/src/generated\n',
    });
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['apps/web/package.json']);

    // Assert
    const demanded = demandedBy(workspace, findings)('web');
    assert.match(demanded, /right-pad/);
    assert.doesNotMatch(demanded, /left-pad/);
  });

  test('on an Nx whose @nx/devkit/internal lacks the file map functions, as Nx 22, a bundled app declares the npm packages of every file of a workspace package it inlines', async () => {
    // Arrange: module hooks give @zukhruf/eslint an @nx/devkit/internal that
    // loads without them, as Nx 22.7.8's does; Nx's own modules get the real one.
    await using workspace = await fixtureWorkspace({
      ...workspaceFiles({
        apps: { root: { build: VITE_BUILD } },
        ...greetWithSubpath,
      }),
      'nx22-internal.cjs': `module.exports = { readPackageJson() {} };\n`,
      'nx22.mjs': [
        `import { registerHooks } from 'node:module';`,
        `const stub = new URL('./nx22-internal.cjs', import.meta.url).href;`,
        `registerHooks({`,
        `  resolve(specifier, context, nextResolve) {`,
        `    if (specifier === '@nx/devkit/internal' && !context.parentURL?.includes('/node_modules/'))`,
        `      return { url: stub, format: 'commonjs', shortCircuit: true };`,
        `    return nextResolve(specifier, context);`,
        `  },`,
        `});`,
      ].join('\n'),
    });
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(
      workspace.root,
      ['apps/root/package.json'],
      ['--import', workspace.path('nx22.mjs')],
    );

    // Assert: right-pad comes from ./pad, which root never imports.
    const demanded = demandedBy(workspace, findings)('root');
    assert.match(demanded, /left-pad/);
    assert.match(demanded, /right-pad/);
  });

  test('a bundled app does not declare the npm packages of a project it only builds after', async () => {
    // Arrange: web imports greet and builds after shout, whose code imports
    // left-pad, as greet's does, and right-pad.
    await using workspace = await fixtureWorkspace(
      workspaceFiles({
        apps: { web: { build: VITE_BUILD, implicitDependencies: ['shout'] } },
        shoutSource: {
          'index.ts': `import leftPad from 'left-pad';\nimport rightPad from 'right-pad';\nexport const shout = () => leftPad(rightPad('hi', 5), 9);\n`,
        },
      }),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['apps/web/package.json']);

    // Assert
    assert.equal(findings.length, 1);
    assert.match(findings[0]?.message ?? '', /left-pad/);
    assert.doesNotMatch(findings[0]?.message ?? '', /right-pad/);
  });

  test('a bundled app does not declare the npm packages of a project that a project it imports only builds after', async () => {
    // Arrange: web imports greet, as a web imports a generated client, and
    // greet builds after shout, as the client builds after its backend.
    await using workspace = await fixtureWorkspace(
      workspaceFiles({
        apps: { web: { build: VITE_BUILD } },
        greetImplicitDependencies: ['shout'],
        shoutSource: {
          'index.ts': `import rightPad from 'right-pad';\nexport const shout = (text: string) => rightPad(text, 9);\n`,
        },
      }),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['apps/web/package.json']);

    // Assert
    assert.equal(findings.length, 1);
    assert.match(findings[0]?.message ?? '', /left-pad/);
    assert.doesNotMatch(findings[0]?.message ?? '', /right-pad/);
  });

  test('a bundled app declares what a project it builds after pulls in when it also imports that project, through another project or with import()', async () => {
    // Arrange: both apps build after shout, whose code imports right-pad. chain
    // imports greet, which imports shout; lazy loads shout with import().
    await using workspace = await fixtureWorkspace(
      workspaceFiles({
        apps: {
          chain: { build: VITE_BUILD, implicitDependencies: ['shout'] },
          lazy: {
            build: VITE_BUILD,
            imports: [],
            lazyImports: ['@fx/shout'],
            implicitDependencies: ['shout'],
          },
        },
        greetSource: {
          'index.ts': `import leftPad from 'left-pad';\nimport { shout } from '@fx/shout';\nexport const greet = () => shout(leftPad('hi', 5));\n`,
        },
        shoutSource: {
          'index.ts': `import rightPad from 'right-pad';\nexport const shout = (text: string) => rightPad(text, 9);\n`,
        },
      }),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, [
      'apps/chain/package.json',
      'apps/lazy/package.json',
    ]);

    // Assert
    const demandedOf = (app: string) =>
      findings
        .filter(
          ({ file }) => file === workspace.path(`apps/${app}/package.json`),
        )
        .map(({ message }) => message)
        .join('\n');
    assert.match(demandedOf('chain'), /right-pad/);
    assert.match(demandedOf('lazy'), /right-pad/);
  });

  test('an app that does not bundle declares its workspace imports, not their npm packages', async () => {
    // Arrange: esbuild with bundle: false transpiles file by file.
    await using workspace = await fixtureWorkspace(
      workspaceFiles({ apps: { web: { build: esbuild({ bundle: false }) } } }),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['apps/web/package.json']);

    // Assert
    assert.equal(findings.length, 1);
    assert.match(findings[0]?.message ?? '', /@fx\/greet/);
    assert.doesNotMatch(findings[0]?.message ?? '', /left-pad/);
  });

  test('an app declares the workspace packages its build leaves to node_modules, and the npm packages of those it inlines', async () => {
    // Arrange: every app imports greet, which imports left-pad.
    const installsGreet = {
      shell: { build: { executor: 'nx:noop' } },
      tsc: { build: { executor: '@nx/js:tsc' } },
      'inferred-tsc': {
        build: {
          executor: 'nx:run-commands',
          metadata: { technologies: ['typescript'] },
          options: { command: 'tsc --build tsconfig.lib.json' },
        },
      },
      external: { build: esbuild({ external: ['@fx/greet'] }) },
      'esbuild-options': {
        build: esbuild({ esbuildOptions: { external: ['@fx/greet'] } }),
      },
      'prefix-wildcard': { build: esbuild({ external: ['@fx/*'] }) },
      'suffix-wildcard': { build: esbuild({ external: ['*/greet'] }) },
      'packages-external': {
        build: esbuild({ esbuildOptions: { packages: 'external' } }),
      },
    };
    const inlinesGreet = {
      vite: { build: VITE_BUILD },
      scripted: { buildScript: 'vite build' },
      'esbuild-default': { build: esbuild() },
      'packages-bundle': {
        build: esbuild({ esbuildOptions: { packages: 'bundle' } }),
      },
      excluded: {
        build: esbuild({
          external: ['@fx/greet'],
          excludeFromExternal: ['@fx/greet'],
        }),
      },
      'other-suffix': { build: esbuild({ external: ['@fx/*-ui'] }) },
      'implicit-external': {
        build: esbuild({ external: ['@fx/shout'] }),
        implicitDependencies: ['shout'],
      },
      'overlapping-wildcard': { build: esbuild({ external: ['@fx/gr*reet'] }) },
      'not-imported': {
        build: esbuild({ external: ['@fx/shout', 'left-pad'] }),
      },
    };
    await using workspace = await fixtureWorkspace(
      workspaceFiles({ apps: { ...installsGreet, ...inlinesGreet } }),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(
      workspace.root,
      Object.keys({ ...installsGreet, ...inlinesGreet }).map(
        (app) => `apps/${app}/package.json`,
      ),
    );

    // Assert
    const demandedOf = (app: string) =>
      findings
        .filter(
          ({ file }) => file === workspace.path(`apps/${app}/package.json`),
        )
        .map(({ message }) => message)
        .join('\n');
    for (const app of Object.keys(installsGreet)) {
      assert.match(demandedOf(app), /@fx\/greet/, app);
      assert.doesNotMatch(demandedOf(app), /left-pad/, app);
    }
    for (const app of Object.keys(inlinesGreet)) {
      assert.match(demandedOf(app), /left-pad/, app);
      assert.doesNotMatch(demandedOf(app), /@fx\/greet/, app);
    }
  });

  test('an esbuild app takes its external list from the target defaults in nx.json', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace(
      workspaceFiles({
        apps: { api: { build: esbuild() } },
        targetDefaults: {
          '@nx/esbuild:esbuild': { options: { external: ['@fx/greet'] } },
        },
      }),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['apps/api/package.json']);

    // Assert
    assert.equal(findings.length, 1);
    assert.match(findings[0]?.message ?? '', /@fx\/greet/);
    assert.doesNotMatch(findings[0]?.message ?? '', /left-pad/);
  });

  test("an esbuild app takes esbuild's packages: 'external' from the target defaults in nx.json", async () => {
    // Arrange
    await using workspace = await fixtureWorkspace(
      workspaceFiles({
        apps: { api: { build: esbuild() } },
        targetDefaults: {
          '@nx/esbuild:esbuild': {
            options: { esbuildOptions: { packages: 'external' } },
          },
        },
      }),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['apps/api/package.json']);

    // Assert
    assert.equal(findings.length, 1);
    assert.match(findings[0]?.message ?? '', /@fx\/greet/);
    assert.doesNotMatch(findings[0]?.message ?? '', /left-pad/);
  });

  test('an app that leaves one workspace package to node_modules never declares one it inlines', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace(
      workspaceFiles({
        apps: {
          api: {
            build: esbuild({ external: ['@fx/greet'] }),
            imports: ['@fx/greet', '@fx/shout'],
          },
        },
      }),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['apps/api/package.json']);

    // Assert
    assert.equal(findings.length, 1);
    assert.match(findings[0]?.message ?? '', /@fx\/greet/);
    assert.doesNotMatch(findings[0]?.message ?? '', /@fx\/shout/);
  });

  test('a manifest is not checked before Nx caches a project graph, as on a fresh clone', async () => {
    // Arrange: no buildProjectGraph.
    await using workspace = await fixtureWorkspace(
      workspaceFiles({ apps: { web: { build: VITE_BUILD } } }),
    );

    // Act
    const findings = await lint(workspace.root, ['apps/web/package.json']);

    // Assert
    assert.deepEqual(findings, []);
  });

  test('an island manifest is reported once, by island/dependency-checks', async () => {
    // Arrange: greet becomes an island and no longer declares left-pad.
    await using workspace = await fixtureWorkspace(
      workspaceFiles({
        apps: { web: { build: VITE_BUILD } },
        greetTags: ['layer:island'],
        greetDependencies: {},
      }),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['libs/greet/package.json']);

    // Assert
    assert.deepEqual(
      findings.map(({ ruleId }) => ruleId),
      ['island/dependency-checks'],
    );
    assert.match(findings[0]?.message ?? '', /left-pad/);
  });

  test('a range that holds the version an npm: alias installs is not reported, though Nx reads the alias as the installed version', async () => {
    // Arrange: the root installs left-pad 1.3.0 as pad, and the island greet asks for pad ^1.0.0.
    await using workspace = await fixtureWorkspace(
      workspaceFiles({
        apps: { web: { build: VITE_BUILD } },
        greetTags: ['layer:island'],
        aliases: { pad: { name: 'left-pad', version: '1.3.0' } },
        greetDependencies: { pad: '^1.0.0' },
        greetSource: {
          'index.ts': `import pad from 'pad';\nexport const greet = () => pad('hi', 5);\n`,
        },
      }),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['libs/greet/package.json']);

    // Assert
    assert.deepEqual(findings, []);
  });

  test('a range that misses the version an npm: alias installs is reported with that version, and the fix writes it, not the alias', async () => {
    // Arrange: the root installs left-pad 1.3.0 as pad, and greet asks for pad ^2.0.0.
    await using workspace = await fixtureWorkspace(
      workspaceFiles({
        apps: { web: { build: VITE_BUILD } },
        greetTags: ['layer:island'],
        aliases: { pad: { name: 'left-pad', version: '1.3.0' } },
        greetDependencies: { pad: '^2.0.0' },
        greetSource: {
          'index.ts': `import pad from 'pad';\nexport const greet = () => pad('hi', 5);\n`,
        },
      }),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['libs/greet/package.json']);
    const manifest = await fixed(workspace.root, 'libs/greet/package.json');

    // Assert
    assert.deepEqual(
      findings.map(({ ruleId }) => ruleId),
      ['island/dependency-checks'],
    );
    assert.match(findings[0]?.message ?? '', /pad/);
    assert.match(findings[0]?.message ?? '', /1\.3\.0/);
    assert.doesNotMatch(findings[0]?.message ?? '', /npm:/);
    assert.partialDeepStrictEqual(JSON.parse(manifest), {
      dependencies: { pad: '1.3.0' },
    });
  });

  void test.each(['left-pad', '@fx/left-pad'], (target) =>
    test(`an npm: alias spec of ${target} whose range misses the installed version is reported with that version, and the fix keeps the alias`, async () => {
      // Arrange: the root installs target 1.3.0 as pad, and greet declares pad as npm:<target>@^2.0.0.
      await using workspace = await fixtureWorkspace(
        workspaceFiles({
          apps: { web: { build: VITE_BUILD } },
          aliases: { pad: { name: target, version: '1.3.0' } },
          greetDependencies: { pad: `npm:${target}@^2.0.0` },
          greetSource: {
            'index.ts': `import pad from 'pad';\nexport const greet = () => pad('hi', 5);\n`,
          },
        }),
      );
      await buildProjectGraph(workspace.root);

      // Act
      const findings = await lint(workspace.root, ['libs/greet/package.json']);
      const manifest = await fixed(workspace.root, 'libs/greet/package.json');

      // Assert
      assert.deepEqual(
        findings.map(({ ruleId, message }) => ({ ruleId, message })),
        [
          {
            ruleId: 'manifest/dependency-checks',
            message:
              'The version specifier does not contain the installed version of "pad" package: 1.3.0.',
          },
        ],
      );
      assert.partialDeepStrictEqual(JSON.parse(manifest), {
        dependencies: { pad: `npm:${target}@1.3.0` },
      });
    }),
  );

  void test.each(['npm:left-pad@^1.0.0', 'npm:left-pad'], (spec) =>
    test(`an npm: alias spec ${spec} that names no range missing the installed version is not reported`, async () => {
      // Arrange: the root installs left-pad 1.3.0 as pad.
      await using workspace = await fixtureWorkspace(
        workspaceFiles({
          apps: { web: { build: VITE_BUILD } },
          aliases: { pad: { name: 'left-pad', version: '1.3.0' } },
          greetDependencies: { pad: spec },
          greetSource: {
            'index.ts': `import pad from 'pad';\nexport const greet = () => pad('hi', 5);\n`,
          },
        }),
      );
      await buildProjectGraph(workspace.root);

      // Act
      const findings = await lint(workspace.root, ['libs/greet/package.json']);

      // Assert
      assert.deepEqual(findings, []);
    }),
  );

  test('a range that holds the version a project installs from its own lockfile is not reported, though the root lockfile holds an older one', async () => {
    // Arrange: runner is outside the root workspaces and installs left-pad 1.4.0 from its own lockfile; the root installs 1.3.0.
    await using workspace = await fixtureWorkspace({
      ...workspaceFiles({ apps: { web: { build: VITE_BUILD } } }),
      ...ownLockfileProject('^1.4.0'),
    });
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['tools/runner/package.json']);

    // Assert
    assert.deepEqual(findings, []);
  });

  test('a range that holds only the root lockfile version of a package a project installs from its own lockfile is reported with its own version, and the fix writes it', async () => {
    // Arrange: runner asks for exactly 1.3.0, the root's version, but loads its own 1.4.0.
    await using workspace = await fixtureWorkspace({
      ...workspaceFiles({ apps: { web: { build: VITE_BUILD } } }),
      ...ownLockfileProject('1.3.0'),
    });
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['tools/runner/package.json']);
    const manifest = await fixed(workspace.root, 'tools/runner/package.json');

    // Assert
    assert.deepEqual(
      findings.map(({ ruleId, message }) => ({ ruleId, message })),
      [
        {
          ruleId: 'manifest/dependency-checks',
          message:
            'The version specifier does not contain the installed version of "left-pad" package: 1.4.0.',
        },
      ],
    );
    assert.partialDeepStrictEqual(JSON.parse(manifest), {
      dependencies: { 'left-pad': '1.4.0' },
    });
  });

  void test.each(
    [
      { tags: [], ruleId: 'manifest/dependency-checks' },
      { tags: ['layer:island'], ruleId: 'island/dependency-checks' },
    ],
    ({ tags, ruleId }) =>
      test(`${ruleId} reports a workspace range that misses the version the root installs once, and the fix writes that version`, async () => {
        // Arrange: the root installs left-pad 1.3.0, and greet asks for ^2.0.0.
        await using workspace = await fixtureWorkspace(
          workspaceFiles({
            apps: { web: { build: VITE_BUILD } },
            greetTags: tags,
            greetDependencies: { 'left-pad': '^2.0.0' },
          }),
        );
        await buildProjectGraph(workspace.root);

        // Act
        const findings = await lint(workspace.root, [
          'libs/greet/package.json',
        ]);
        const manifest = await fixed(workspace.root, 'libs/greet/package.json');

        // Assert
        assert.deepEqual(
          findings.map((finding) => ({
            ruleId: finding.ruleId,
            message: finding.message,
          })),
          [
            {
              ruleId,
              message:
                'The version specifier does not contain the installed version of "left-pad" package: 1.3.0.',
            },
          ],
        );
        assert.partialDeepStrictEqual(JSON.parse(manifest), {
          dependencies: { 'left-pad': '1.3.0' },
        });
      }),
  );

  test('a declared dependency that the code does not import is reported when its range misses the installed version', async () => {
    // Arrange: greet imports only left-pad, and declares right-pad ^2.0.0 while the root installs 1.0.1.
    await using workspace = await fixtureWorkspace(
      workspaceFiles({
        apps: { web: { build: VITE_BUILD } },
        greetDependencies: { 'left-pad': '1.3.0', 'right-pad': '^2.0.0' },
      }),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['libs/greet/package.json']);

    // Assert
    assert.deepEqual(
      findings.map(({ ruleId, message }) => ({ ruleId, message })),
      [
        {
          ruleId: 'manifest/dependency-checks',
          message:
            'The version specifier does not contain the installed version of "right-pad" package: 1.0.1.',
        },
      ],
    );
  });

  test('a peer dependency range that misses the installed version is reported', async () => {
    // Arrange: greet asks for right-pad ^2.0.0 as a peer, and the root installs 1.0.1.
    await using workspace = await fixtureWorkspace(
      workspaceFiles({
        apps: { web: { build: VITE_BUILD } },
        greetManifest: { peerDependencies: { 'right-pad': '^2.0.0' } },
      }),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['libs/greet/package.json']);

    // Assert
    assert.deepEqual(
      findings.map(({ ruleId, message }) => ({ ruleId, message })),
      [
        {
          ruleId: 'manifest/dependency-checks',
          message:
            'The version specifier does not contain the installed version of "right-pad" package: 1.0.1.',
        },
      ],
    );
  });

  test('a repo that sets checkVersionMismatches: false gets no report for a range that misses the installed version', async () => {
    // Arrange: greet asks for left-pad ^2.0.0, and the root installs 1.3.0.
    await using workspace = await fixtureWorkspace({
      ...workspaceFiles({
        apps: { web: { build: VITE_BUILD } },
        greetDependencies: { 'left-pad': '^2.0.0' },
      }),
      'eslint.config.mjs': fixtureConfig(`{
        plugins: { island, manifest },
        extends: ['island/recommended', 'manifest/recommended'],
        rules: { 'manifest/dependency-checks': ['error', { checkVersionMismatches: false }] },
      }`),
    });
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['libs/greet/package.json']);

    // Assert
    assert.deepEqual(findings, []);
  });

  void test.each(
    [
      { option: 'ignoredDependencies', value: ['left-pad'] },
      { option: 'ignoredFiles', value: ['{projectRoot}/openapi.ts'] },
      {
        option: 'projects',
        value: { 'libs/greet': { ignoredDependencies: ['left-pad'] } },
      },
    ],
    ({ option, value }) =>
      test(`a repo config that sets ${option} is refused: a file that never ships is a concept of the package, a dependency left out an exception`, () => {
        // Arrange
        const config: Linter.Config = {
          plugins: { manifest: { rules: { 'dependency-checks': rule } } },
          rules: {
            'manifest/dependency-checks': ['error', { [option]: value }],
          },
        };

        // Act + Assert
        assert.throws(
          () => new Linter().verify('export {};', config),
          new RegExp(
            `"manifest/dependency-checks":[\\s\\S]*Unexpected property "${option}"`,
          ),
        );
      }),
  );

  void test.each(
    [
      {
        case: 'a package that is not installed',
        dependencies: { 'left-pad': '1.3.0', 'absent-pad': '^1.0.0' },
      },
      {
        case: 'a file: range',
        dependencies: { 'left-pad': 'file:../vendor/left-pad' },
      },
      {
        case: 'a dist-tag range',
        dependencies: { 'left-pad': 'latest' },
      },
    ],
    ({ case: name, dependencies }) =>
      test(`${name} is not reported and does not stop ESLint`, async () => {
        // Arrange
        await using workspace = await fixtureWorkspace(
          workspaceFiles({
            apps: { web: { build: VITE_BUILD } },
            greetDependencies: dependencies,
          }),
        );
        await buildProjectGraph(workspace.root);

        // Act
        const findings = await lint(workspace.root, [
          'libs/greet/package.json',
        ]);

        // Assert
        assert.deepEqual(findings, []);
      }),
  );

  test('a range that holds the version npm nests under a workspace package, not the hoisted one, is not reported', async () => {
    // Arrange: the root hoists left-pad 1.3.0, and npm nests 2.0.0 under greet, which asks for ^2.0.0.
    await using workspace = await fixtureWorkspace({
      ...workspaceFiles({
        apps: { web: { build: VITE_BUILD } },
        greetDependencies: { 'left-pad': '^2.0.0' },
      }),
      'libs/greet/node_modules/left-pad/package.json': JSON.stringify({
        name: 'left-pad',
        version: '2.0.0',
      }),
    });
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['libs/greet/package.json']);

    // Assert
    assert.deepEqual(findings, []);
  });

  void test.each(
    [
      'index.test.ts',
      'index.test.mjs',
      'index.test.js',
      'index.test.cjs',
      'index.spec.jsx',
    ],
    (testFile) =>
      test(`the imports of a test file named ${testFile} are not dependencies of the package`, async () => {
        // Arrange: greet ships nothing that imports left-pad; only its test does.
        await using workspace = await fixtureWorkspace(
          workspaceFiles({
            apps: { web: { build: VITE_BUILD } },
            greetTags: ['layer:island'],
            greetDependencies: {},
            greetSource: {
              'index.ts': `export const greet = () => 'hi';\n`,
              [testFile]: `import leftPad from 'left-pad';\nconsole.log(leftPad('hi', 5));\n`,
            },
          }),
        );
        await buildProjectGraph(workspace.root);

        // Act
        const findings = await lint(workspace.root, [
          'libs/greet/package.json',
        ]);

        // Assert
        assert.deepEqual(findings, []);
      }),
  );

  test('the imports of a JavaScript test file are not dependencies of a package that is not an island', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace(
      workspaceFiles({
        apps: { web: { build: VITE_BUILD } },
        greetDependencies: {},
        greetSource: {
          'index.ts': `export const greet = () => 'hi';\n`,
          'index.test.mjs': `import leftPad from 'left-pad';\nconsole.log(leftPad('hi', 5));\n`,
        },
      }),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['libs/greet/package.json']);

    // Assert
    assert.deepEqual(findings, []);
  });

  void test.each(['vite.config.ts', 'frontend/vite.config.mts'], (config) =>
    test(`the imports of a build config at ${config} are not dependencies of the package`, async () => {
      // Arrange: greet lists left-pad only in devDependencies, and only its config imports it.
      await using workspace = await fixtureWorkspace({
        ...workspaceFiles({
          apps: { web: { build: VITE_BUILD } },
          greetDependencies: {},
          greetManifest: { devDependencies: { 'left-pad': '1.3.0' } },
          greetSource: { 'index.ts': `export const greet = () => 'hi';\n` },
        }),
        [`libs/greet/${config}`]: `import leftPad from 'left-pad';\nexport default { base: leftPad('/', 2) };\n`,
      });
      await buildProjectGraph(workspace.root);

      // Act
      const findings = await lint(workspace.root, ['libs/greet/package.json']);

      // Assert
      assert.deepEqual(findings, []);
    }),
  );

  test('a package declares in its dependencies what its shipped source imports, though its devDependencies list it', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace(
      workspaceFiles({
        apps: { web: { build: VITE_BUILD } },
        greetDependencies: {},
        greetManifest: { devDependencies: { 'left-pad': '1.3.0' } },
      }),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['libs/greet/package.json']);

    // Assert
    assert.equal(findings.length, 1);
    assert.equal(findings[0]?.ruleId, 'manifest/dependency-checks');
    assert.match(findings[0].message, /left-pad/);
  });

  // greet ships index.ts; its src/testing folder imports left-pad, which greet
  // lists only in devDependencies.
  const greetWithTestSupport = {
    greetDependencies: {},
    greetSource: {
      'index.ts': `export const greet = () => 'hi';\n`,
      'testing/index.ts': `import leftPad from 'left-pad';\nexport const padded = leftPad('hi', 5);\n`,
    },
  };

  /** The tsconfig of greet's build, which no test runs: `dist` is never on the disk. */
  const greetBuild = (options: object) => ({
    'libs/greet/tsconfig.lib.json': JSON.stringify({
      compilerOptions: { rootDir: 'src', outDir: 'dist' },
      ...options,
    }),
  });

  /** greet with the build target `target`, whose `tsConfig` is not at greet's root. */
  const greetBuildTarget = (target: string) => ({
    'libs/greet/project.json': JSON.stringify({
      name: 'greet',
      projectType: 'library',
      targets: {
        [target]: {
          executor: 'nx:run-commands',
          options: {
            command: 'true',
            tsConfig: '{projectRoot}/config/tsconfig.build.json',
          },
        },
      },
    }),
    'libs/greet/config/tsconfig.build.json': JSON.stringify({
      compilerOptions: { rootDir: '../src', outDir: '../dist' },
      include: ['../src'],
    }),
  });

  void test.each(
    [
      ['outside the folder of every files entry', { files: ['dist'] }, {}],
      [
        'that a negated files entry leaves out',
        { files: ['src', '!src/testing'] },
        {},
      ],
      [
        'that an .npmignore leaves out',
        {},
        { 'libs/greet/.npmignore': 'src/testing\n' },
      ],
      [
        'whose built scripts a negated files entry leaves out',
        { files: ['dist', '!dist/testing'] },
        greetBuild({}),
      ],
      [
        'of which the build writes only declarations',
        { files: ['dist'] },
        {
          ...greetBuild({ exclude: ['src/testing/**'] }),
          'libs/greet/tsconfig.spec.json': JSON.stringify({
            compilerOptions: {
              rootDir: 'src',
              outDir: 'dist/spec',
              declaration: true,
              emitDeclarationOnly: true,
            },
          }),
        },
      ],
      [
        'for which the tsconfig writes nothing',
        { files: ['dist'] },
        greetBuild({
          compilerOptions: { rootDir: 'src', outDir: 'dist', noEmit: true },
        }),
      ],
      [
        'whose build goes out of the package',
        { files: ['dist'] },
        greetBuild({ compilerOptions: { outDir: '../../dist/out-tsc' } }),
      ],
      [
        'that only the tests build, out of the package',
        { files: ['dist'] },
        {
          ...greetBuild({ exclude: ['src/testing/**'] }),
          'libs/greet/tsconfig.spec.json': JSON.stringify({
            compilerOptions: { outDir: '../../dist/out-tsc' },
          }),
        },
      ],
      [
        'that negated files entries leave out of a glob for every folder',
        { files: ['*', '!src/testing', '!dist/testing'] },
        {},
      ],
      [
        'whose built folder one files entry names and a later one leaves out',
        { files: ['dist/testing', '!dist/testing'] },
        {},
      ],
      [
        'that an exports target names and a negated files entry leaves out',
        {
          exports: {
            '.': './dist/index.js',
            './testing': './dist/testing/index.js',
          },
          files: ['dist', '!dist/testing'],
        },
        {},
      ],
      [
        'that an exports pattern reaches and a negated files entry leaves out',
        {
          exports: { './*': './dist/*.js' },
          files: ['dist', '!dist/testing'],
        },
        {},
      ],
      [
        'of which npm publishes only a data file',
        { files: ['src/index.ts', 'src/**/*.txt'] },
        { 'libs/greet/src/testing/names.txt': 'greet\n' },
      ],
      [
        'of which npm publishes only a declaration file',
        { files: ['src/index.ts', 'src/**/*.d.ts'] },
        { 'libs/greet/src/testing/types.d.ts': 'export {};\n' },
      ],
      [
        'beside an exported command whose file is named testing',
        {
          bin: './bin/testing',
          exports: { '.': './src/index.ts', './testing': './bin/testing' },
          files: ['src/index.ts'],
        },
        { 'libs/greet/bin/testing': '#!/usr/bin/env node\n' },
      ],
      [
        'beside a files entry that names a folder whose name only ends in testing',
        { files: ['src/index.ts', 'dist/e2e-testing'] },
        {},
      ],
      [
        'whose built index a negated files entry leaves out, beside an exports pattern over the testing folder of each folder',
        {
          exports: {
            '.': './dist/index.js',
            './*/testing': './dist/*/testing/index.js',
          },
          files: ['dist', '!dist/testing/index.*'],
        },
        {},
      ],
      [
        'that a negated files entry leaves out of a build whose name ends in the name of the folder that holds it',
        {
          exports: { './*': './mylib/*/index.js' },
          files: ['mylib', '!mylib/lib'],
        },
        {
          'libs/greet/src/lib/testing/index.ts': `import leftPad from 'left-pad';\nexport const padded = leftPad('hi', 5);\n`,
          'libs/greet/src/testing/index.ts': 'export {};\n',
        },
      ],
      [
        'of which npm publishes only the data in a folder whose name ends in .js',
        { files: ['src/index.ts', 'src/testing/chart.js'] },
        { 'libs/greet/src/testing/chart.js/data.json': '{}\n' },
      ],
      ['of a private package', { private: true }, {}],
    ] as const,
    ([unpublished, manifest, files]) =>
      test(`the imports of a testing folder ${unpublished} are not dependencies of the package`, async () => {
        // Arrange
        await using workspace = await fixtureWorkspace({
          ...workspaceFiles({
            apps: { web: { build: VITE_BUILD } },
            ...greetWithTestSupport,
            greetManifest: {
              ...manifest,
              devDependencies: { 'left-pad': '1.3.0' },
            },
          }),
          ...files,
        });
        await buildProjectGraph(workspace.root);

        // Act
        const findings = await lint(workspace.root, [
          'libs/greet/package.json',
        ]);

        // Assert
        assert.deepEqual(findings, []);
      }),
  );

  void test.each(
    [
      [
        'an exports target in its build',
        {
          exports: {
            '.': './dist/index.js',
            './testing': './dist/testing/index.js',
          },
          files: ['dist'],
        },
        {},
      ],
      [
        'an exports pattern over its build',
        { exports: { './*': './dist/*.js' }, files: ['dist'] },
        {},
      ],
      [
        'an exports target that is a folder of its build',
        { exports: { './testing/': './dist/testing/' }, files: ['dist'] },
        {},
      ],
      [
        'an exports pattern over the folders of its build',
        { exports: { './*/': './dist/*/' }, files: ['dist'] },
        {},
      ],
      [
        'an exports pattern without an extension and a files glob over its built scripts',
        { exports: { './*': './dist/*' }, files: ['dist/**/*.js'] },
        {},
      ],
      [
        'an exports pattern for the index of each built folder and a files glob over them',
        { exports: { './*': './dist/*/index.js' }, files: ['dist/*/index.js'] },
        {},
      ],
      [
        'an exports pattern over its build in a folder that holds it',
        { exports: { './*': './dist/*.js' }, files: ['dist/pad'] },
        {
          'libs/greet/src/pad/testing/index.ts': `import leftPad from 'left-pad';\nexport const padded = leftPad('hi', 5);\n`,
        },
      ],
      [
        'an exports pattern over the folder that holds it and a files glob over the index of each folder there',
        {
          exports: { './pad/*': './dist/pad/*/index.js' },
          files: ['dist/pad/*/index.js'],
        },
        {
          'libs/greet/src/pad/testing/index.ts': `import leftPad from 'left-pad';\nexport const padded = leftPad('hi', 5);\n`,
          'libs/greet/src/testing/index.ts': 'export {};\n',
        },
      ],
      [
        'an exports pattern over the folder that holds it, while a negated files entry leaves out one of the two places that the pattern can mean,',
        {
          exports: { './pad/*': './dist/pad/*.js' },
          files: ['dist', '!dist/pad/testing'],
        },
        {
          'libs/greet/src/pad/testing/index.ts': `import leftPad from 'left-pad';\nexport const padded = leftPad('hi', 5);\n`,
          'libs/greet/src/testing/index.ts': 'export {};\n',
        },
      ],
      [
        'an exports pattern over the folder that holds it in a build at the root of the package',
        {
          exports: { './pad/*': './pad/*/index.js' },
          files: ['pad/*/index.js'],
        },
        {
          'libs/greet/src/pad/testing/index.ts': `import leftPad from 'left-pad';\nexport const padded = leftPad('hi', 5);\n`,
          'libs/greet/src/testing/index.ts': 'export {};\n',
        },
      ],
      [
        'an exports pattern over its build, whose folder has the name of the source folder that holds it,',
        {
          exports: { './*': './lib/*/index.js' },
          files: ['lib/lib/*/index.js'],
        },
        {
          'libs/greet/src/lib/testing/index.ts': `import leftPad from 'left-pad';\nexport const padded = leftPad('hi', 5);\n`,
          'libs/greet/src/testing/index.ts': 'export {};\n',
        },
      ],
      [
        'a files entry that names its built folder below another testing folder',
        { exports: undefined, files: ['dist/testing/pad/testing'] },
        {
          'libs/greet/src/testing/pad/testing/index.ts': `import leftPad from 'left-pad';\nexport const padded = leftPad('hi', 5);\n`,
          'libs/greet/src/testing/index.ts': 'export {};\n',
        },
      ],
      [
        'a files glob over its built scripts directly in another testing folder',
        { exports: undefined, files: ['dist/testing/testing/*.js'] },
        {
          'libs/greet/src/testing/testing/index.ts': `import leftPad from 'left-pad';\nexport const padded = leftPad('hi', 5);\n`,
          'libs/greet/src/testing/index.ts': 'export {};\n',
        },
      ],
      ['a files entry', { files: ['src/index.ts', 'src/testing'] }, {}],
      ['a files entry that names a folder holding it', { files: ['src'] }, {}],
      ['a files glob over a folder holding it', { files: ['src/**'] }, {}],
      ['a files glob over its files', { files: ['src/**/*.ts'] }, {}],
      ['having no files field', {}, {}],
      [
        'a files entry that names its built folder',
        { exports: undefined, files: ['dist/testing'] },
        greetBuild({}),
      ],
      [
        'a files entry that names the folder of its build',
        { exports: undefined, files: ['dist'] },
        greetBuild({}),
      ],
      [
        'a files entry that names its built folder, which no tsconfig builds,',
        { exports: undefined, files: ['/dist/testing'] },
        {},
      ],
      [
        'a files entry that names its built folder, for which the tsconfig writes only declarations,',
        { exports: undefined, files: ['dist/testing'] },
        greetBuild({
          compilerOptions: {
            rootDir: 'src',
            outDir: 'dist',
            declaration: true,
            emitDeclarationOnly: true,
          },
        }),
      ],
      [
        'a files entry that names its built folder, which a tsconfig in another folder builds,',
        { exports: undefined, files: ['dist/testing'] },
        {
          'libs/greet/config/tsconfig.build.json': JSON.stringify({
            compilerOptions: { rootDir: '../src', outDir: '../dist' },
            include: ['../src'],
          }),
        },
      ],
      [
        'a files entry that names a built file of it',
        { exports: undefined, files: ['dist/testing/index.js'] },
        {},
      ],
      [
        'a files glob with braces in its built folder',
        { exports: undefined, files: ['dist/testing/*.{js,mjs}'] },
        {},
      ],
      [
        'a files glob over the .mjs scripts of its build, beside one that leaves out the .js scripts,',
        {
          exports: undefined,
          files: ['dist/testing/*.mjs', '!dist/**/*.js'],
        },
        {},
      ],
      [
        'a files glob over the .jsx scripts of its build, which no tsconfig builds,',
        { exports: undefined, files: ['dist/testing/*.jsx'] },
        { 'libs/greet/src/testing/view.tsx': 'export {};\n' },
      ],
      [
        'a files entry that names the folder of its JSX build',
        { exports: undefined, files: ['dist'] },
        {
          ...greetBuild({
            compilerOptions: {
              rootDir: 'src',
              outDir: 'dist',
              jsx: 'preserve',
            },
            exclude: ['src/testing/index.ts'],
          }),
          'libs/greet/src/testing/view.tsx': 'export {};\n',
        },
      ],
      [
        'a files entry that names the folder to which the tsConfig of its build target builds',
        { exports: undefined, files: ['dist'] },
        greetBuildTarget('build'),
      ],
      [
        'a files entry that names the folder to which the tsConfig of the build target of the rule options builds',
        { exports: undefined, files: ['dist'] },
        {
          ...greetBuildTarget('compile'),
          'eslint.config.mjs': fixtureConfig(`[
            { plugins: { manifest }, extends: ['manifest/recommended'] },
            {
              files: ['**/package.json'],
              rules: {
                'manifest/dependency-checks': ['error', { buildTargets: ['compile'] }],
              },
            },
          ]`),
        },
      ],
      [
        'a files entry that names the folder to which the first of the two build targets of the rule options builds',
        { exports: undefined, files: ['dist'] },
        {
          ...greetBuildTarget('compile'),
          'libs/greet/project.json': JSON.stringify({
            name: 'greet',
            projectType: 'library',
            targets: {
              compile: {
                executor: 'nx:run-commands',
                options: {
                  command: 'true',
                  tsConfig: '{projectRoot}/config/tsconfig.build.json',
                },
              },
              build: {
                executor: 'nx:run-commands',
                options: { command: 'true' },
              },
            },
          }),
          'eslint.config.mjs': fixtureConfig(`[
            { plugins: { manifest }, extends: ['manifest/recommended'] },
            {
              files: ['**/package.json'],
              rules: {
                'manifest/dependency-checks': ['error', { buildTargets: ['compile', 'build'] }],
              },
            },
          ]`),
        },
      ],
      [
        'a files entry that names the folder of its build, while the tsconfig of its tests builds it out of the package,',
        { exports: undefined, files: ['dist'] },
        {
          ...greetBuild({}),
          'libs/greet/tsconfig.spec.json': JSON.stringify({
            compilerOptions: { outDir: '../../dist/out-tsc' },
          }),
        },
      ],
      [
        'a files glob over the .cjs scripts of its build',
        { exports: undefined, files: ['dist/testing/*.cjs'] },
        { 'libs/greet/src/testing/view.cts': 'export {};\n' },
      ],
      [
        'a files entry that names a folder in it',
        { files: ['src/index.ts', 'src/testing/deep'] },
        { 'libs/greet/src/testing/deep/pad.ts': 'export {};\n' },
      ],
      [
        'having no files field, while its own .npmignore leaves out src and the .gitignore of the workspace leaves out dist,',
        { exports: undefined },
        {
          ...greetBuild({}),
          'libs/greet/.npmignore': 'src\n',
          '.gitignore': 'dist\n',
        },
      ],
    ] as const,
    ([publishes, published, files]) =>
      test(`a package whose manifest publishes its testing folder through ${publishes} declares what that folder imports`, async () => {
        // Arrange
        await using workspace = await fixtureWorkspace({
          ...workspaceFiles({
            apps: { web: { build: VITE_BUILD } },
            ...greetWithTestSupport,
            greetManifest: {
              ...published,
              devDependencies: { 'left-pad': '1.3.0' },
            },
          }),
          ...files,
        });
        await buildProjectGraph(workspace.root);

        // Act
        const findings = await lint(workspace.root, [
          'libs/greet/package.json',
        ]);

        // Assert
        assert.equal(findings.length, 1);
        assert.equal(findings[0]?.ruleId, 'manifest/dependency-checks');
        assert.match(findings[0].message, /left-pad/);
      }),
  );

  // greet ships index.ts and exports src/testing.ts as ./testing, under the
  // conditions a workspace package maps to source and to its build; testing.ts
  // imports left-pad, which greet lists only in devDependencies.
  const greetWithTestingExport = (manifest: Record<string, unknown>) =>
    workspaceFiles({
      apps: { web: { build: VITE_BUILD } },
      greetDependencies: {},
      greetManifest: {
        ...manifest,
        exports: {
          '.': './src/index.ts',
          './testing': {
            development: './src/testing.ts',
            types: './dist/testing.d.ts',
            import: './dist/testing.js',
            default: './dist/testing.js',
          },
        },
        devDependencies: { 'left-pad': '1.3.0' },
      },
      greetSource: {
        'index.ts': `export const greet = () => 'hi';\n`,
        'testing.ts': `import leftPad from 'left-pad';\nexport const padded = leftPad('hi', 5);\n`,
      },
    });

  test('the imports of the files that the testing subpath of a private package maps to are not dependencies of the package', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace(
      greetWithTestingExport({ private: true }),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['libs/greet/package.json']);

    // Assert
    assert.deepEqual(findings, []);
  });

  test('a public package declares what the files of its testing subpath import', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace(greetWithTestingExport({}));
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['libs/greet/package.json']);

    // Assert
    assert.equal(findings.length, 1);
    assert.equal(findings[0]?.ruleId, 'manifest/dependency-checks');
    assert.match(findings[0].message, /left-pad/);
  });

  test('the imports of a testing folder that a private package exports are not dependencies of the package', async () => {
    // Arrange: the ./testing entry imports a helper beside it, which imports left-pad.
    await using workspace = await fixtureWorkspace(
      workspaceFiles({
        apps: { web: { build: VITE_BUILD } },
        greetDependencies: {},
        greetManifest: {
          private: true,
          exports: {
            '.': './src/index.ts',
            './testing': './src/testing/index.ts',
          },
          devDependencies: { 'left-pad': '1.3.0' },
        },
        greetSource: {
          'index.ts': `export const greet = () => 'hi';\n`,
          'testing/index.ts': `export { padded } from './pad.ts';\n`,
          'testing/pad.ts': `import leftPad from 'left-pad';\nexport const padded = leftPad('hi', 5);\n`,
        },
      }),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['libs/greet/package.json']);

    // Assert
    assert.deepEqual(findings, []);
  });

  void test.each(
    [
      ['a pattern', { './*': './src/*' }],
      ['a target in it', { './pad': './src/testing/pad.ts' }],
    ] as const,
    ([reached, exports]) =>
      test(`a private package declares what a testing folder that its other exports reach through ${reached} imports`, async () => {
        // Arrange: the ./* export can reach src/testing/pad.ts, which imports left-pad.
        await using workspace = await fixtureWorkspace(
          workspaceFiles({
            apps: { web: { build: VITE_BUILD } },
            greetDependencies: {},
            greetManifest: {
              private: true,
              exports: { '.': './src/index.ts', ...exports },
              devDependencies: { 'left-pad': '1.3.0' },
            },
            greetSource: {
              'index.ts': `export const greet = () => 'hi';\n`,
              'testing/pad.ts': `import leftPad from 'left-pad';\nexport const padded = leftPad('hi', 5);\n`,
            },
          }),
        );
        await buildProjectGraph(workspace.root);

        // Act
        const findings = await lint(workspace.root, [
          'libs/greet/package.json',
        ]);

        // Assert
        assert.equal(findings.length, 1);
        assert.equal(findings[0]?.ruleId, 'manifest/dependency-checks');
        assert.match(findings[0].message, /left-pad/);
      }),
  );

  test('a bundled app does not declare what the unexported testing folder of a package it inlines imports', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace(
      workspaceFiles({
        apps: { web: { build: VITE_BUILD } },
        ...greetWithTestSupport,
        greetManifest: { files: ['src/index.ts'] },
      }),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['apps/web/package.json']);

    // Assert
    assert.deepEqual(findings, []);
  });

  test('a bundled app declares what the published testing folder of a project inside another project it inlines imports, when it imports that folder', async () => {
    // Arrange: web imports @fx/inner/testing, a project inside greet.
    await using workspace = await fixtureWorkspace(
      workspaceFiles({
        apps: {
          web: {
            build: VITE_BUILD,
            imports: ['@fx/greet', '@fx/inner/testing'],
          },
        },
        greetDependencies: {},
        greetSource: {
          'index.ts': `export * from './inner/src/index.ts';\n`,
          'inner/package.json': JSON.stringify({
            name: '@fx/inner',
            version: '0.0.0',
            exports: {
              '.': './src/index.ts',
              './testing': './src/testing/index.ts',
            },
          }),
          'inner/project.json': JSON.stringify({
            name: 'inner',
            projectType: 'library',
          }),
          'inner/src/index.ts': `export const inner = 'inner';\n`,
          'inner/src/testing/index.ts': `import leftPad from 'left-pad';\nexport const padded = leftPad('hi', 5);\n`,
        },
      }),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['apps/web/package.json']);

    // Assert
    assert.equal(findings.length, 1);
    assert.equal(findings[0]?.ruleId, 'manifest/dependency-checks');
    assert.match(findings[0].message, /left-pad/);
  });

  /**
   * greet as sdk-it's @sdk-it/typescript is laid out: its exports name only
   * dist, its esbuild config imports `runtime-module.mjs` at its root, and
   * only that module imports left-pad, which greet lists in devDependencies.
   * Its shipped source imports `runtime-module`, a virtual module that the
   * esbuild config's plugin makes at build time and no package names. Its
   * tsconfig.lib.json writes `src` to `dist`, which names `src/index.ts` as
   * the entry behind `./dist/index.js`. `files` adds or replaces files.
   */
  const greetWithBuildTimeModule = (
    index: string,
    files: Record<string, string> = {},
  ) => ({
    ...workspaceFiles({
      apps: { web: { build: VITE_BUILD } },
      greetDependencies: {},
      greetManifest: {
        exports: { '.': './dist/index.js' },
        devDependencies: { 'left-pad': '1.3.0' },
      },
      greetSource: { 'index.ts': index },
    }),
    'libs/greet/esbuild.config.mjs': `import { runtimeModule } from './runtime-module.mjs';\nexport default { define: { RUNTIME: runtimeModule() } };\n`,
    'libs/greet/runtime-module.mjs': `import leftPad from 'left-pad';\nexport const runtimeModule = () => leftPad('runtime', 9);\n`,
    'libs/greet/tsconfig.lib.json': JSON.stringify({
      compilerOptions: { rootDir: 'src', outDir: 'dist' },
    }),
    ...files,
  });

  const VIRTUAL_IMPORT = `import runtime from 'runtime-module';\nexport const greet = () => runtime;\n`;

  test('the imports of a module that only a build config imports are not dependencies of the package', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace(
      greetWithBuildTimeModule(VIRTUAL_IMPORT),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['libs/greet/package.json']);

    // Assert
    assert.deepEqual(findings, []);
  });

  test('a bundled app does not declare what a module that only a build config of a package it inlines imports', async () => {
    // Arrange: greet's exports name dist only, so the app's bundle counts every shipped file of greet.
    await using workspace = await fixtureWorkspace(
      greetWithBuildTimeModule(VIRTUAL_IMPORT),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['apps/web/package.json']);

    // Assert
    assert.deepEqual(findings, []);
  });

  test('a package declares what a module imports that both its shipped source and a build config import', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace(
      greetWithBuildTimeModule(
        `import { runtimeModule } from '../runtime-module.mjs';\nexport const greet = () => runtimeModule();\n`,
      ),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['libs/greet/package.json']);

    // Assert
    assert.equal(findings.length, 1);
    assert.equal(findings[0]?.ruleId, 'manifest/dependency-checks');
    assert.match(findings[0].message, /left-pad/);
  });

  void test.each(
    [
      ['app/routes.tsx', `export default {};\n`],
      ['src/app/routes.ts', `export default { appDirectory: 'src/app' };\n`],
    ] as const,
    ([routes, config]) =>
      test(`the imports of React Router's route config at ${routes}, under the appDirectory of react-router.config.ts, are not dependencies of the app`, async () => {
        // Arrange: @react-router/dev loads the route config at build time; the app lists left-pad only in devDependencies.
        const files = workspaceFiles({
          apps: { web: { build: VITE_BUILD, imports: [] } },
        });
        const manifest = parsedObject(files['apps/web/package.json']);
        await using workspace = await fixtureWorkspace({
          ...files,
          'apps/web/package.json': JSON.stringify({
            ...manifest,
            devDependencies: { 'left-pad': '1.3.0' },
          }),
          'apps/web/react-router.config.ts': config,
          [`apps/web/${routes}`]: `import leftPad from 'left-pad';\nexport default [{ path: leftPad('/', 2), file: 'routes/home.tsx' }];\n`,
        });
        await buildProjectGraph(workspace.root);

        // Act
        const findings = await lint(workspace.root, ['apps/web/package.json']);

        // Assert
        assert.deepEqual(findings, []);
      }),
  );

  void test.each(
    [
      [
        'a package that does not use React Router ships an app/routes.ts that its source re-exports',
        {
          'libs/greet/app/routes.ts': `import leftPad from 'left-pad';\nexport const routes = [leftPad('/', 2)];\n`,
          'libs/greet/src/index.ts': `export { routes } from '../app/routes.ts';\n`,
        },
      ],
      [
        'a build config imports the entry that the build names',
        {
          'libs/greet/src/index.ts': `import leftPad from 'left-pad';\nexport const greet = () => leftPad('hi', 5);\n`,
          'libs/greet/vite.config.ts': `import { greet } from './src/index.ts';\nconsole.log(greet);\nexport default {};\n`,
        },
      ],
      [
        'a build config imports a module that the build names as an additional entry point',
        {
          'libs/greet/project.json': JSON.stringify({
            name: 'greet',
            projectType: 'library',
            targets: {
              build: {
                executor: 'nx:run-commands',
                options: {
                  command: 'true',
                  additionalEntryPoints: ['{projectRoot}/src/pad.ts'],
                },
              },
            },
          }),
          'libs/greet/src/pad.ts': `import leftPad from 'left-pad';\nexport const pad = () => leftPad('hi', 5);\n`,
          'libs/greet/vite.config.ts': `import { pad } from './src/pad.ts';\nconsole.log(pad);\nexport default {};\n`,
        },
      ],
      [
        'a build config imports a module that the entry reaches through an import cycle',
        {
          'libs/greet/src/index.ts': `export { greet } from './greet.ts';\n`,
          'libs/greet/src/greet.ts': `import leftPad from 'left-pad';\nimport { NAME } from './name.ts';\nexport const greet = () => leftPad(NAME, 5);\n`,
          'libs/greet/src/name.ts': `import type { greet } from './index.ts';\nexport const NAME = 'hi';\nexport type G = typeof greet;\n`,
          'libs/greet/esbuild.config.mjs': `import { NAME } from './src/name.ts';\nexport default { define: { NAME } };\n`,
          // Nothing imports runtime-module.mjs here, so it imports nothing: greet.ts alone imports left-pad.
          'libs/greet/runtime-module.mjs': `export const runtimeModule = () => 'runtime';\n`,
        },
      ],
      [
        'the shipped entry loads modules by a pattern, which may name a module that only a build config imports',
        {
          'libs/greet/src/index.ts': `const modules = import.meta.glob('../*.mjs');\nexport const greet = () => modules;\n`,
        },
      ],
      [
        'the shipped entry imports a module that only a build config imports through a paths alias of a tsconfig that an extensionless extends names',
        {
          'libs/greet/src/index.ts': `import { runtimeModule } from '~/runtime-module.mjs';\nexport const greet = () => runtimeModule();\n`,
          'libs/greet/tsconfig.base.json': JSON.stringify({
            compilerOptions: { paths: { '~/*': ['./*'] } },
          }),
          'libs/greet/tsconfig.lib.json': JSON.stringify({
            extends: './tsconfig.base',
            compilerOptions: { rootDir: 'src', outDir: 'dist' },
          }),
        },
      ],
    ] as const,
    ([when, files]) =>
      test(`a package declares what its shipped code may import when ${when}`, async () => {
        // Arrange
        await using workspace = await fixtureWorkspace(
          greetWithBuildTimeModule(VIRTUAL_IMPORT, files),
        );
        await buildProjectGraph(workspace.root);

        // Act
        const findings = await lint(workspace.root, [
          'libs/greet/package.json',
        ]);

        // Assert
        assert.equal(findings.length, 1);
        assert.equal(findings[0]?.ruleId, 'manifest/dependency-checks');
        assert.match(findings[0].message, /left-pad/);
      }),
  );

  /**
   * greet as sdk-it's @sdk-it/core is to apiref: its root re-exports
   * `types.ts`, which imports left-pad only as a type, and `pad.ts`, which
   * imports it as `padImport`. greet lists left-pad in its dependencies.
   */
  const greetWithTypeImport = (padImport: string) =>
    workspaceFiles({
      apps: { web: { build: VITE_BUILD } },
      greetSource: {
        'index.ts': `export * from './types.ts';\nexport * from './pad.ts';\n`,
        'types.ts': `import type { Options } from 'left-pad';\nexport type PadOptions = Options;\n`,
        'pad.ts': `${padImport}\nexport const pad = 'pad';\n`,
      },
    });

  test('a bundled app does not declare a package that the modules its bundle loads import only as types', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace(
      greetWithTypeImport(
        `export type { Options as PadOptionsAgain } from 'left-pad';\nimport type { Options as Both } from 'left-pad';\nexport type Same = Both;`,
      ),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['apps/web/package.json']);

    // Assert
    assert.deepEqual(findings, []);
  });

  void test.each(
    [
      `import { type Options, padStart } from 'left-pad';\nconsole.log(padStart as Options);`,
      `import 'left-pad';`,
      `export { padStart } from 'left-pad';`,
      `void import('left-pad');`,
    ],
    (padImport) =>
      test(`a bundled app declares a package that a module its bundle loads imports as a value with ${padImport.split('\n', 1).join('')}, though another imports it only as a type`, async () => {
        // Arrange
        await using workspace = await fixtureWorkspace(
          greetWithTypeImport(padImport),
        );
        await buildProjectGraph(workspace.root);

        // Act
        const findings = await lint(workspace.root, ['apps/web/package.json']);

        // Assert
        assert.equal(findings.length, 1);
        assert.equal(findings[0]?.ruleId, 'manifest/dependency-checks');
        assert.match(findings[0].message, /left-pad/);
      }),
  );

  /**
   * greet as sdk-it's @sdk-it/core is: its exports name only dist, which its
   * tsconfig.lib.json writes from src. Its root re-exports `types.ts`, which
   * imports left-pad only as a type, and `index` is the rest of its root;
   * `heavy.ts` imports left-pad as a value.
   */
  const greetBuiltToDist = (index: string) =>
    workspaceFiles({
      apps: { web: { build: VITE_BUILD } },
      greetManifest: { exports: { '.': './dist/index.js' } },
      greetSource: {
        'index.ts': `export * from './types.ts';\n${index}`,
        'types.ts': `import type { Options } from 'left-pad';\nexport type PadOptions = Options;\n`,
        'heavy.ts': `import leftPad from 'left-pad';\nexport const heavy = () => leftPad('x', 2);\n`,
      },
    });

  void test.each(
    [
      ['does not declare', '', 0],
      ['declares', `export * from './heavy.ts';\n`, 1],
    ] as const,
    ([declares, index, count]) =>
      test(`a bundled app ${declares} what the source that a package's built exports map back to imports as a value, by the package's tsconfig outDir and rootDir${count === 1 ? ', when its root reaches it' : ''}`, async () => {
        // Arrange
        await using workspace = await fixtureWorkspace({
          ...greetBuiltToDist(index),
          'libs/greet/tsconfig.lib.json': JSON.stringify({
            compilerOptions: { rootDir: 'src', outDir: 'dist' },
          }),
        });
        await buildProjectGraph(workspace.root);

        // Act
        const findings = await lint(workspace.root, ['apps/web/package.json']);

        // Assert
        assert.equal(findings.length, count);
        if (count === 1) assert.match(findings[0]?.message ?? '', /left-pad/);
      }),
  );

  test("a bundled app does not declare what an unloaded module of a package imports, when the package's built exports map back to a source folder whose name starts with two dots (#10282)", async () => {
    // Arrange: heavy.ts imports left-pad, and nothing loads it.
    await using workspace = await fixtureWorkspace({
      ...workspaceFiles({
        apps: { web: { build: VITE_BUILD } },
        greetManifest: { exports: { '.': './dist/..cache/index.js' } },
        greetSource: {
          '..cache/index.ts': `export const greet = 'hi';\n`,
          'heavy.ts': `import leftPad from 'left-pad';\nexport const heavy = () => leftPad('x', 2);\n`,
        },
      }),
      'libs/greet/tsconfig.lib.json': JSON.stringify({
        compilerOptions: { rootDir: 'src', outDir: 'dist' },
      }),
    });
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['apps/web/package.json']);

    // Assert
    assert.deepEqual(findings, []);
  });

  void test.each(
    [
      [
        'starts a worker from a literal new URL(…, import.meta.url)',
        `export const worker = new URL('./worker.ts', import.meta.url);\n`,
        `export const work = 'work';\n`,
        0,
      ],
      [
        'imports a module named by a variable, which no bundler resolves',
        `export const load = (url: string) => import(url);\n`,
        `export const work = 'work';\n`,
        0,
      ],
      [
        'starts a worker that imports a package from a literal new URL(…, import.meta.url)',
        `export const worker = new URL('./worker.ts', import.meta.url);\n`,
        `import rightPad from 'right-pad';\nexport const work = rightPad('w', 2);\n`,
        1,
      ],
    ] as const,
    ([loads, index, worker, count]) =>
      test(`a bundled app follows a package that ${loads} to the files it names, not to all of the package`, async () => {
        // Arrange: heavy.ts imports left-pad, and nothing loads it.
        await using workspace = await fixtureWorkspace(
          workspaceFiles({
            apps: { web: { build: VITE_BUILD } },
            greetSource: {
              'index.ts': index,
              'worker.ts': worker,
              'heavy.ts': `import leftPad from 'left-pad';\nexport const heavy = () => leftPad('x', 2);\n`,
            },
          }),
        );
        await buildProjectGraph(workspace.root);

        // Act
        const findings = await lint(workspace.root, ['apps/web/package.json']);

        // Assert
        assert.equal(findings.length, count);
        if (count === 1) {
          assert.match(findings[0]?.message ?? '', /right-pad/);
          assert.doesNotMatch(findings[0]?.message ?? '', /left-pad/);
        }
      }),
  );

  void test.each(
    [
      ['does not declare', 'no tsconfig maps', {}, 0],
      [
        'declares',
        'a tsconfig paths key maps',
        {
          'libs/greet/tsconfig.json': JSON.stringify({
            compilerOptions: {
              paths: { 'runtime-module': ['../shout/src/heavy.ts'] },
            },
          }),
        },
        1,
      ],
    ] as const,
    ([declares, mapping, files, count]) =>
      test(`a bundled app ${declares} what an unloaded module of a package imports, when a package it inlines imports that package and a bare name that ${mapping}`, async () => {
        // Arrange: greet imports shout's root and the virtual runtime-module; only shout's heavy.ts imports left-pad.
        await using workspace = await fixtureWorkspace({
          ...workspaceFiles({
            apps: { web: { build: VITE_BUILD } },
            greetSource: {
              'index.ts': `import runtime from 'runtime-module';\nimport { shout } from '@fx/shout';\nexport const greet = () => shout(String(runtime));\n`,
            },
            shoutSource: {
              'index.ts': `export const shout = (text: string) => text.toUpperCase();\n`,
              'heavy.ts': `import leftPad from 'left-pad';\nexport const heavy = () => leftPad('x', 2);\n`,
            },
          }),
          ...files,
        });
        await buildProjectGraph(workspace.root);

        // Act
        const findings = await lint(workspace.root, ['apps/web/package.json']);

        // Assert
        assert.equal(findings.length, count);
        if (count === 1) assert.match(findings[0]?.message ?? '', /left-pad/);
      }),
  );

  void test.each(
    [
      [
        'does not declare',
        `import type { Heavy } from './heavy.ts';\nexport type H = Heavy;\n`,
        0,
      ],
      [
        'declares',
        `import { type Heavy, heavy } from './heavy.ts';\nexport const h: Heavy = heavy;\n`,
        1,
      ],
    ] as const,
    ([declares, index, count]) =>
      test(`a bundled app ${declares} what a module imports that a module its bundle loads imports with ${index.split('\n', 1).join('')}`, async () => {
        // Arrange: only heavy.ts imports left-pad.
        await using workspace = await fixtureWorkspace(
          workspaceFiles({
            apps: { web: { build: VITE_BUILD } },
            greetSource: {
              'index.ts': index,
              'heavy.ts': `import leftPad from 'left-pad';\nexport type Heavy = () => string;\nexport const heavy: Heavy = () => leftPad('x', 2);\n`,
            },
          }),
        );
        await buildProjectGraph(workspace.root);

        // Act
        const findings = await lint(workspace.root, ['apps/web/package.json']);

        // Assert
        assert.equal(findings.length, count);
        if (count === 1) assert.match(findings[0]?.message ?? '', /left-pad/);
      }),
  );

  /** A tsconfig with `verbatimModuleSyntax`, under which a bundle keeps `import { type A } from 'x'` as `import 'x'`. */
  const VERBATIM = JSON.stringify({
    compilerOptions: { verbatimModuleSyntax: true },
  });
  const HEAVY = `import leftPad from 'left-pad';\nexport type Heavy = () => string;\nexport const heavy: Heavy = () => leftPad('x', 2);\n`;

  void test.each(
    [
      [
        'a module it bundles imports the package with every binding marked type, under verbatimModuleSyntax',
        workspaceFiles({
          apps: { web: { build: VITE_BUILD } },
          greetSource: {
            'index.ts': `export * from './pad.ts';\n`,
            'pad.ts': `import { type Options } from 'left-pad';\nexport type Same = Options;\nexport const pad = 'pad';\n`,
          },
        }),
      ],
      [
        'a module it bundles imports the module that imports the package with every binding marked type, under verbatimModuleSyntax',
        workspaceFiles({
          apps: { web: { build: VITE_BUILD } },
          greetSource: {
            'index.ts': `import { type Heavy } from './heavy.ts';\nexport type H = Heavy;\n`,
            'heavy.ts': HEAVY,
          },
        }),
      ],
      [
        "it imports a module through a paths alias of the workspace root's tsconfig.base.json, which its own tsconfig does not extend",
        {
          ...workspaceFiles({
            apps: {
              web: { build: VITE_BUILD, imports: ['@fx/greet', 'greet-heavy'] },
            },
            greetSource: {
              'index.ts': `export const greet = 'hi';\n`,
              'heavy.ts': HEAVY,
            },
          }),
          'tsconfig.base.json': JSON.stringify({
            compilerOptions: {
              paths: { 'greet-heavy': ['libs/greet/src/heavy.ts'] },
            },
          }),
        },
      ],
      [
        "a package it inlines exports a built root whose build's main is another source file than the tsconfig's outDir and rootDir name",
        (() => {
          const files = workspaceFiles({
            apps: { web: { build: VITE_BUILD } },
            greetManifest: { exports: { '.': './dist/index.js' } },
            greetSource: {
              'index.ts': `export type Greet = string;\n`,
              'main.ts': `export { heavy } from './heavy.ts';\n`,
              'heavy.ts': HEAVY,
            },
          });
          const project = parsedObject(files['libs/greet/project.json']);
          return {
            ...files,
            'libs/greet/project.json': JSON.stringify({
              ...project,
              targets: {
                build: esbuild({ main: 'libs/greet/src/main.ts' }),
              },
            }),
            'libs/greet/tsconfig.lib.json': JSON.stringify({
              compilerOptions: { rootDir: 'src', outDir: 'dist' },
            }),
          };
        })(),
      ],
    ] as const,
    ([when, files]) =>
      test(`a bundled app declares a package when ${when}`, async () => {
        // Arrange
        await using workspace = await fixtureWorkspace({
          ...files,
          'libs/greet/tsconfig.json': VERBATIM,
        });
        await buildProjectGraph(workspace.root);

        // Act
        const findings = await lint(workspace.root, ['apps/web/package.json']);

        // Assert
        assert.equal(findings.length, 1);
        assert.match(findings[0]?.message ?? '', /left-pad/);
      }),
  );

  /**
   * greet ships its source (`exports` names `./src/index.ts`) and lists
   * left-pad only in devDependencies; `src` and `files` give its files.
   */
  const greetShippingSource = (
    src: Record<string, string>,
    files: Record<string, string>,
    manifest: Record<string, unknown> = {},
  ) => ({
    ...workspaceFiles({
      apps: { web: { build: VITE_BUILD } },
      greetDependencies: {},
      greetManifest: {
        exports: { '.': './src/index.ts' },
        devDependencies: { 'left-pad': '1.3.0' },
        ...manifest,
      },
      greetSource: src,
    }),
    ...files,
  });

  void test.each(
    [
      [
        'its shipped source imports a module that a variable names, and a build config imports a module beside it',
        greetShippingSource(
          {
            'index.ts': `const target = './heavy.ts';\nexport const load = () => import(target);\n`,
            'heavy.ts': HEAVY,
          },
          {
            'libs/greet/vite.config.ts': `import { heavy } from './src/heavy.ts';\nconsole.log(heavy);\nexport default {};\n`,
          },
        ),
      ],
      [
        'its shipped source reads a folder URL at run time, and a build config imports a module in that folder',
        greetShippingSource(
          {
            'index.ts': `import { readdir } from 'node:fs/promises';\nconst dir = new URL('./plugins/', import.meta.url);\nexport const names = () => readdir(dir);\n`,
            'plugins/heavy.ts': HEAVY,
          },
          {
            'libs/greet/vite.config.ts': `import { heavy } from './src/plugins/heavy.ts';\nconsole.log(heavy);\nexport default {};\n`,
          },
        ),
      ],
      [
        'its bin imports the built CLI, and its root build script imports a module that the CLI source imports',
        greetShippingSource(
          {
            'index.ts': `export const greet = 'hi';\n`,
            'cli.ts': `import { commands } from './commands.ts';\nconsole.log(commands);\n`,
            'commands.ts': `import leftPad from 'left-pad';\nexport const commands = [leftPad('x', 2)];\n`,
          },
          {
            'libs/greet/bin/greet.js': `#!/usr/bin/env node\nimport '../dist/cli.js';\n`,
            'libs/greet/tsconfig.lib.json': JSON.stringify({
              compilerOptions: { rootDir: 'src', outDir: 'dist' },
            }),
            'libs/greet/build.ts': `import { commands } from './src/commands.ts';\nconsole.log(commands);\n`,
          },
          { bin: { greet: './bin/greet.js' } },
        ),
      ],
    ] as const,
    ([when, files]) =>
      test(`a package declares what its shipped code may load when ${when}`, async () => {
        // Arrange
        await using workspace = await fixtureWorkspace(files);
        await buildProjectGraph(workspace.root);

        // Act
        const findings = await lint(workspace.root, [
          'libs/greet/package.json',
        ]);

        // Assert
        assert.equal(findings.length, 1);
        assert.match(findings[0]?.message ?? '', /left-pad/);
      }),
  );

  test('a package declares what its shipped source imports only as a type, which its declarations name', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace(
      workspaceFiles({
        apps: { web: { build: VITE_BUILD } },
        greetDependencies: {},
        greetSource: {
          'index.ts': `import type { Options } from 'left-pad';\nexport type PadOptions = Options;\n`,
        },
      }),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['libs/greet/package.json']);

    // Assert
    assert.equal(findings.length, 1);
    assert.equal(findings[0]?.ruleId, 'manifest/dependency-checks');
    assert.match(findings[0].message, /left-pad/);
  });

  /** `files` with the `fields` in place of those of the manifest at `path`. */
  const withManifest = (
    files: Record<string, string>,
    path: string,
    fields: Record<string, unknown>,
  ) => ({
    ...files,
    [path]: JSON.stringify({ ...parsedObject(files[path]), ...fields }),
  });

  /** `files` whose root also installs the npm package `name` at `version`. */
  const installing = (
    files: Record<string, string>,
    name: string,
    version: string,
  ) => {
    const lock = parsedObject(files['package-lock.json']);
    const packages = lock['packages'];
    assert.ok(isRecord(packages));
    return {
      ...files,
      'package-lock.json': JSON.stringify({
        ...lock,
        packages: {
          ...packages,
          [`node_modules/${name}`]: {
            version,
            resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`,
            integrity: LEFT_PAD,
          },
        },
      }),
      [`node_modules/${name}/package.json`]: JSON.stringify({ name, version }),
    };
  };

  const PAD = `import leftPad from 'left-pad';\nexport const padded = leftPad('hi', 5);\n`;

  // A generator writes the module, and .gitignore keeps it out of Nx's file map.
  const generated = (source: string, files: Record<string, string> = {}) => ({
    'libs/greet/src/generated/client.ts': source,
    '.gitignore': 'libs/greet/src/generated\n',
    ...files,
  });
  const greetWithClient = (index: string) =>
    workspaceFiles({
      apps: { web: { build: VITE_BUILD } },
      greetDependencies: {},
      greetSource: { 'index.ts': index },
    });
  const LOADS_CLIENT = `export { padded } from './generated/client.ts';\n`;

  void test.each(
    [
      ['a bundled app', 'apps/web/package.json', LOADS_CLIENT, generated(PAD)],
      ['a package', 'libs/greet/package.json', LOADS_CLIENT, generated(PAD)],
      [
        'a package, through another generated module,',
        'libs/greet/package.json',
        LOADS_CLIENT,
        generated(`export { padded } from './runtime.js';\n`, {
          'libs/greet/src/generated/runtime.js': `module.exports.padded = require('left-pad')('hi', 5);\n`,
        }),
      ],
      [
        'a package that takes only a type from the module, which its declarations name,',
        'libs/greet/package.json',
        `export type { Padded } from './generated/client.ts';\n`,
        generated(
          `import type { Options } from 'left-pad';\nexport type Padded = Options;\n`,
        ),
      ],
    ] as const,
    ([who, manifest, index, files]) =>
      test(`${who} declares what only a generated, gitignored module of its code imports`, async () => {
        // Arrange
        await using workspace = await fixtureWorkspace({
          ...greetWithClient(index),
          ...files,
        });
        await buildProjectGraph(workspace.root);

        // Act
        const findings = await lint(workspace.root, [manifest]);

        // Assert
        assert.equal(findings.length, 1);
        assert.equal(findings[0]?.ruleId, 'manifest/dependency-checks');
        assert.match(findings[0].message, /left-pad/);
      }),
  );

  void test.each(
    [
      [
        'a bundled app',
        'whose module imports the package only as a type',
        'apps/web/package.json',
        greetWithClient(LOADS_CLIENT),
        generated(
          `import type { Options } from 'left-pad';\nexport const padded: Options = 'hi';\n`,
        ),
      ],
      [
        'a package',
        'that only its tests import',
        'libs/greet/package.json',
        greetWithClient(`export const greet = 'hi';\n`),
        generated(PAD, {
          'libs/greet/src/index.test.ts': `import { padded } from './generated/client.ts';\nconsole.log(padded);\n`,
        }),
      ],
    ] as const,
    ([who, which, manifest, workspaceOf, files]) =>
      test(`${who} does not declare what a generated, gitignored module imports ${which}`, async () => {
        // Arrange
        await using workspace = await fixtureWorkspace({
          ...workspaceOf,
          ...files,
        });
        await buildProjectGraph(workspace.root);

        // Act
        const findings = await lint(workspace.root, [manifest]);

        // Assert
        assert.deepEqual(findings, []);
      }),
  );

  test('an app that starts its own build output does not declare what only that output imports, so a lint gives one answer before and after a build', async () => {
    // Arrange: server.ts loads the server that the build wrote, with a package bundled into it.
    await using workspace = await fixtureWorkspace({
      ...workspaceFiles({
        apps: { web: { build: VITE_BUILD, imports: [] } },
      }),
      'apps/web/server.ts': `import './dist/server.js';\n`,
      'apps/web/dist/server.js': `import 'right-pad';\n`,
      '.gitignore': 'dist\n',
    });
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['apps/web/package.json']);

    // Assert
    assert.deepEqual(findings, []);
  });

  /** The files of the app `web`, which has no build target and runs its source: `main` is its `src/main.ts`. */
  const appWithoutBuild = (
    main: string,
    targets: Record<string, unknown> = {},
  ) => ({
    ...workspaceFiles({ apps: { web: { build: VITE_BUILD } } }),
    'apps/web/project.json': JSON.stringify({
      name: 'web',
      projectType: 'application',
      targets,
    }),
    'apps/web/src/main.ts': main,
  });

  test('an app does not declare what only a module imports that a target of another name than the build writes from its source', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({
      ...appWithoutBuild(`export const web = 'web';\n`, {
        bundle: {
          executor: 'nx:run-commands',
          options: { command: 'true' },
          outputs: ['{projectRoot}/out'],
        },
      }),
      'apps/web/server.ts': `import './out/server.js';\n`,
      'apps/web/out/server.js': `import 'right-pad';\n`,
      '.gitignore': 'out\n',
    });
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['apps/web/package.json']);

    // Assert
    assert.deepEqual(findings, []);
  });

  test('an app does not declare what only a module imports that a target writes into a folder of its output whose name starts with two dots (#10282)', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({
      ...appWithoutBuild(`export const web = 'web';\n`, {
        bundle: {
          executor: 'nx:run-commands',
          options: { command: 'true' },
          outputs: ['{projectRoot}/out'],
        },
      }),
      'apps/web/server.ts': `import './out/..cache/server.js';\n`,
      'apps/web/out/..cache/server.js': `import 'right-pad';\n`,
      '.gitignore': 'out\n',
    });
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['apps/web/package.json']);

    // Assert
    assert.deepEqual(findings, []);
  });

  void test.each(
    [
      [
        'a schema and a config',
        ['{projectRoot}/schema.prisma', '{projectRoot}/prisma.config.ts'],
      ],
      [
        'the output of another target alone',
        [{ dependentTasksOutputFiles: '**/openapi.json' }],
      ],
    ] as const,
    ([source, inputs]) =>
      test(`a package declares what only a module imports that a target of it generates from ${source}`, async () => {
        // Arrange
        await using workspace = await fixtureWorkspace({
          ...greetWithClient(LOADS_CLIENT),
          ...generated(PAD),
          'libs/greet/schema.prisma': '',
          'libs/greet/prisma.config.ts': 'export default {};\n',
          'libs/greet/project.json': JSON.stringify({
            name: 'greet',
            projectType: 'library',
            targets: {
              build: {
                executor: 'nx:run-commands',
                options: { command: 'true' },
              },
              generate: {
                executor: 'nx:run-commands',
                options: { command: 'true' },
                inputs,
                outputs: ['{projectRoot}/src/generated'],
              },
            },
          }),
        });
        await buildProjectGraph(workspace.root);

        // Act
        const findings = await lint(workspace.root, [
          'libs/greet/package.json',
        ]);

        // Assert
        assert.equal(findings.length, 1);
        assert.match(findings[0]?.message ?? '', /left-pad/);
      }),
  );

  test('a package does not declare what a file imports that its code names by a path into node_modules', async () => {
    // Arrange: the package of that file declares right-pad itself.
    await using workspace = await fixtureWorkspace({
      ...greetWithClient(`export * from '../node_modules/lib/index.js';\n`),
      'libs/greet/node_modules/lib/index.js': `import 'right-pad';\nexport const lib = 'lib';\n`,
      'libs/greet/node_modules/lib/package.json': JSON.stringify({
        name: 'lib',
        version: '1.0.0',
        type: 'module',
        dependencies: { 'right-pad': '1.0.1' },
      }),
      '.gitignore': 'node_modules\n',
    });
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['libs/greet/package.json']);

    // Assert
    assert.deepEqual(findings, []);
  });

  void test.each(
    [
      ['an npm package', PAD, /left-pad/],
      [
        'a workspace package, and not the npm packages of that',
        `import { greet } from '@fx/greet';\nconsole.log(greet());\n`,
        /@fx\/greet$/,
      ],
    ] as const,
    ([imported, main, demanded]) =>
      test(`an app without a build target declares what its source imports: ${imported}`, async () => {
        // Arrange
        await using workspace = await fixtureWorkspace(appWithoutBuild(main));
        await buildProjectGraph(workspace.root);

        // Act
        const findings = await lint(workspace.root, ['apps/web/package.json']);

        // Assert
        assert.equal(findings.length, 1);
        assert.equal(findings[0]?.ruleId, 'manifest/dependency-checks');
        assert.match(findings[0].message, demanded);
      }),
  );

  test('an app does not declare a workspace package that has no build target, which nobody can install', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({
      ...appWithoutBuild(
        `import { greet } from '@fx/greet';\nconsole.log(greet());\n`,
      ),
      'libs/greet/project.json': JSON.stringify({
        name: 'greet',
        projectType: 'library',
      }),
    });
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['apps/web/package.json']);

    // Assert
    assert.deepEqual(findings, []);
  });

  test('a module of a testing folder that a package does not publish is left out also when its shipped source imports it', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace(
      workspaceFiles({
        apps: { web: { build: VITE_BUILD } },
        ...greetWithTestSupport,
        greetManifest: { files: ['src/index.ts'] },
        greetSource: {
          ...greetWithTestSupport.greetSource,
          'index.ts': `export { padded } from './testing/index.ts';\n`,
        },
      }),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['libs/greet/package.json']);

    // Assert
    assert.deepEqual(findings, []);
  });

  test('a library without a build target declares what its source imports', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({
      ...workspaceFiles({
        apps: { web: { build: VITE_BUILD } },
        greetDependencies: {},
      }),
      'libs/greet/project.json': JSON.stringify({
        name: 'greet',
        projectType: 'library',
      }),
    });
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['libs/greet/package.json']);

    // Assert
    assert.equal(findings.length, 1);
    assert.match(findings[0]?.message ?? '', /left-pad/);
  });

  const PAD_TYPE = `import type { Options } from 'left-pad';\nexport const padded: Options = 'hi';\n`;

  void test.each(
    [
      ['loads, of a private app', PAD, { private: true }],
      ['uses only as a type, of a private app', PAD_TYPE, { private: true }],
      [
        'uses only as a type, in a file that npm does not publish',
        PAD_TYPE,
        { files: ['src/other.ts'] },
      ],
      [
        'loads in a file that npm does not publish',
        PAD,
        { files: ['src/other.ts'] },
      ],
    ] as const,
    ([which, main, fields]) =>
      test(`without a build target, devDependencies is enough for a package that the code ${which}`, async () => {
        // Arrange
        await using workspace = await fixtureWorkspace(
          withManifest(appWithoutBuild(main), 'apps/web/package.json', {
            ...fields,
            devDependencies: { 'left-pad': '1.3.0' },
          }),
        );
        await buildProjectGraph(workspace.root);

        // Act
        const findings = await lint(workspace.root, ['apps/web/package.json']);

        // Assert
        assert.deepEqual(
          findings.filter(({ ruleId }) => ruleId?.includes('dependency')),
          [],
        );
      }),
  );

  void test.each(
    [
      [
        'loads',
        { 'index.ts': PAD_TYPE, 'pad.ts': PAD, 'types.ts': PAD_TYPE },
        ['src/pad.ts'],
      ],
      ['uses only as a type', { 'index.ts': PAD_TYPE }, ['src']],
    ] as const,
    ([how, greetSource, published]) =>
      test(`without a build target, a package that a published file ${how} is reported when only devDependencies lists it`, async () => {
        // Arrange
        await using workspace = await fixtureWorkspace({
          ...workspaceFiles({
            apps: { web: { build: VITE_BUILD } },
            greetDependencies: {},
            greetManifest: {
              files: published,
              devDependencies: { 'left-pad': '^1.2.0' },
            },
            greetSource,
          }),
          'libs/greet/project.json': JSON.stringify({
            name: 'greet',
            projectType: 'library',
          }),
        });
        await buildProjectGraph(workspace.root);

        // Act
        const findings = await lint(workspace.root, [
          'libs/greet/package.json',
        ]);

        // Assert
        const missing = findings.filter(({ message }) =>
          message.includes('left-pad'),
        );
        assert.equal(missing.length, 1);
        assert.match(
          missing[0]?.message ?? '',
          /"dependencies":\s+- left-pad$/,
        );
      }),
  );

  test('without a build target, the fix writes a package that the code uses only as a type to devDependencies', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace(
      withManifest(appWithoutBuild(PAD_TYPE), 'apps/web/package.json', {
        private: true,
      }),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const manifest = parsedObject(
      await fixed(workspace.root, 'apps/web/package.json'),
    );

    // Assert
    assert.deepEqual(manifest['dependencies'], {});
    assert.deepEqual(manifest['devDependencies'], { 'left-pad': '1.3.0' });
  });

  void test.each(
    [
      ['its version, when npm can publish both', {}, {}, '0.0.0'],
      [
        '*, when nobody publishes the workspace package',
        {},
        { private: true },
        '*',
      ],
      [
        '*, when nobody publishes the manifest that gets it',
        { private: true },
        {},
        '*',
      ],
    ] as const,
    ([written, app, greet, spec]) =>
      test(`the fix writes a workspace package as ${written}`, async () => {
        // Arrange
        const files = withManifest(
          appWithoutBuild(
            `import { greet } from '@fx/greet';\nconsole.log(greet());\n`,
          ),
          'apps/web/package.json',
          app,
        );
        await using workspace = await fixtureWorkspace(
          withManifest(files, 'libs/greet/package.json', greet),
        );
        await buildProjectGraph(workspace.root);

        // Act
        const manifest = await fixed(workspace.root, 'apps/web/package.json');

        // Assert
        assert.deepEqual(parsedObject(manifest)['dependencies'], {
          '@fx/greet': spec,
        });
      }),
  );

  /** Changes the external node of left-pad in the project graph that Nx cached at `root`. */
  const changeLeftPadNode = async (
    root: string,
    change: (node: Record<string, unknown>) => Record<string, unknown>,
  ) => {
    const path = join(root, '.nx/workspace-data/project-graph.json');
    const graph = parsedObject(await readFile(path, 'utf8'));
    const nodes = graph['externalNodes'];
    assert.ok(isRecord(nodes));
    const node = nodes['npm:left-pad'];
    assert.ok(isRecord(node));
    nodes['npm:left-pad'] = change(node);
    await writeFile(path, JSON.stringify(graph));
  };

  test('a dependency that another ecosystem gives, such as a Gradle artifact, is no package to declare', async () => {
    // Arrange: a plugin of Nx names the ecosystem in the type of the external node.
    await using workspace = await fixtureWorkspace(appWithoutBuild(PAD));
    await buildProjectGraph(workspace.root);
    await changeLeftPadNode(workspace.root, (node) => ({
      ...node,
      type: 'gradle',
    }));

    // Act
    const findings = await lint(workspace.root, ['apps/web/package.json']);

    // Assert
    assert.deepEqual(findings, []);
  });

  test('a range that misses the installed version is reported in a project without a build target', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace(
      withManifest(appWithoutBuild(PAD), 'apps/web/package.json', {
        dependencies: { 'left-pad': '^1.4.0' },
      }),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['apps/web/package.json']);

    // Assert
    assert.equal(findings.length, 1);
    assert.match(findings[0]?.message ?? '', /"left-pad" package: 1\.3\.0/);
  });

  test('the tests and configs of an app without a build target are no reason to declare a package', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({
      ...appWithoutBuild(`export const web = 'web';\n`),
      'apps/web/src/main.test.ts': PAD,
      'apps/web/vite.config.ts': PAD,
    });
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['apps/web/package.json']);

    // Assert
    assert.deepEqual(findings, []);
  });

  void test.each(
    [
      ['without a build target ships nothing, so it does not declare', {}, 0],
      [
        'with a build target declares',
        {
          build: { executor: 'nx:run-commands', options: { command: 'true' } },
        },
        1,
      ],
    ] as const,
    ([declares, targets, count]) =>
      test(`the workspace root ${declares} what its own files import`, async () => {
        // Arrange: the root is a project of its own, whose tools/run.ts imports left-pad.
        const files = workspaceFiles({ apps: { web: { build: VITE_BUILD } } });
        await using workspace = await fixtureWorkspace({
          ...withManifest(files, 'package.json', {
            dependencies: {},
            devDependencies: { 'left-pad': '1.3.0', 'right-pad': '1.0.1' },
          }),
          'project.json': JSON.stringify({ name: 'fx', targets }),
          'tools/run.ts': PAD,
        });
        await buildProjectGraph(workspace.root);

        // Act
        const findings = await lint(workspace.root, ['package.json']);

        // Assert
        const missing = findings.filter(
          ({ ruleId }) => ruleId === 'manifest/dependency-checks',
        );
        assert.equal(missing.length, count);
        if (count === 1) assert.match(missing[0]?.message ?? '', /left-pad/);
      }),
  );

  void test.each(
    [
      [
        'the range that the workspace package it bundles declares, not the version of the root',
        { greetDependencies: { 'left-pad': '^1.4.0' } },
        '^1.4.0',
      ],
      [
        'the range that the workspace package it bundles asks for as a peer',
        {
          greetDependencies: {},
          greetManifest: { peerDependencies: { 'left-pad': '1.x' } },
        },
        '1.x',
      ],
      [
        "the root's range for a package that the workspace package it bundles does not declare",
        { greetDependencies: {} },
        '~1.3.0',
      ],
    ] as const,
    ([range, greet, written]) =>
      test(`the fix for a bundled app writes ${range}`, async () => {
        // Arrange: the root asks for left-pad ~1.3.0 and installs 1.3.0.
        await using workspace = await fixtureWorkspace(
          withManifest(
            workspaceFiles({ apps: { web: { build: VITE_BUILD } }, ...greet }),
            'package.json',
            { dependencies: { 'left-pad': '~1.3.0', 'right-pad': '1.0.1' } },
          ),
        );
        await buildProjectGraph(workspace.root);

        // Act
        const manifest = await fixed(workspace.root, 'apps/web/package.json');

        // Assert
        assert.deepEqual(parsedObject(manifest)['dependencies'], {
          'left-pad': written,
        });
      }),
  );

  test("the fix writes the range that the manifest's own devDependencies give a package that its shipped code imports, not the version of the root", async () => {
    // Arrange: the root installs left-pad 1.3.0.
    await using workspace = await fixtureWorkspace(
      workspaceFiles({
        apps: { web: { build: VITE_BUILD } },
        greetDependencies: {},
        greetManifest: { devDependencies: { 'left-pad': '^1.2.0' } },
      }),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const manifest = await fixed(workspace.root, 'libs/greet/package.json');

    // Assert
    assert.deepEqual(parsedObject(manifest)['dependencies'], {
      'left-pad': '^1.2.0',
    });
  });

  /** A bundled app that inlines greet and shout, which both load left-pad, each at its range. */
  const twoAskers = (
    shout: string,
    greet = '^1.4.0',
    build: Record<string, unknown> = VITE_BUILD,
  ) =>
    withManifest(
      workspaceFiles({
        apps: { web: { build, imports: ['@fx/greet', '@fx/shout'] } },
        greetDependencies: { 'left-pad': greet },
        shoutSource: { 'index.ts': PAD },
      }),
      'libs/shout/package.json',
      { dependencies: { 'left-pad': shout } },
    );

  test('a bundled app whose workspace packages ask for different ranges of a package it does not declare is told each range, and the fix writes none', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace(twoAskers('1.3.0'));
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['apps/web/package.json']);
    const manifest = await fixed(workspace.root, 'apps/web/package.json');

    // Assert
    assert.equal(findings.length, 1);
    assert.equal(findings[0]?.ruleId, 'manifest/dependency-checks');
    assert.match(findings[0].message, /@fx\/greet asks for \^1\.4\.0/);
    assert.match(findings[0].message, /@fx\/shout asks for 1\.3\.0/);
    assert.deepEqual(parsedObject(manifest)['dependencies'], {});
  });

  test('two ranges that share no version are named also when the installed version is a git URL', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace(twoAskers('1.3.0'));
    await buildProjectGraph(workspace.root);
    await changeLeftPadNode(workspace.root, (node) => ({
      ...node,
      data: {
        packageName: 'left-pad',
        version: 'git+https://github.com/fx/left-pad.git',
      },
    }));

    // Act
    const findings = await lint(workspace.root, ['apps/web/package.json']);

    // Assert
    assert.equal(findings.length, 1);
    assert.match(findings[0]?.message ?? '', /@fx\/greet asks for \^1\.4\.0/);
  });

  void test.each(
    [
      ['the range that both ask for', '^1.4.0', '^1.4.0', '^1.4.0'],
      ['the narrower of two ranges', '*', '^1.3.0', '^1.3.0'],
      ['the version that one of them pins', '^1.3.0', '1.3.0', '1.3.0'],
      [
        'the installed version, when it is in both ranges and neither range is in the other',
        '^1.2.0',
        '>=1.3.0 <3.0.0',
        '1.3.0',
      ],
    ] as const,
    ([range, greet, shout, written]) =>
      test(`the fix for a bundled app with two workspace packages that ask for a package writes ${range}`, async () => {
        // Arrange: the root installs left-pad 1.3.0, and the bundle leaves it outside.
        await using workspace = await fixtureWorkspace(
          twoAskers(shout, greet, esbuild()),
        );
        await buildProjectGraph(workspace.root);

        // Act
        const manifest = await fixed(workspace.root, 'apps/web/package.json');

        // Assert
        assert.deepEqual(parsedObject(manifest)['dependencies'], {
          'left-pad': written,
        });
      }),
  );

  void test.each(
    [
      ['a path', 'file:./vendor/left-pad'],
      ['a workspace protocol', 'workspace:^'],
      ['an alias', 'npm:right-pad@1.0.1'],
      ['a tag', 'latest'],
      ['a git URL', 'git+https://github.com/fx/left-pad.git'],
    ] as const,
    ([kind, spec]) =>
      test(`a bundled app is told ${kind} that a workspace package it bundles asks for, and the fix does not copy it`, async () => {
        // Arrange
        await using workspace = await fixtureWorkspace(
          workspaceFiles({
            apps: { web: { build: VITE_BUILD } },
            greetDependencies: { 'left-pad': spec },
          }),
        );
        await buildProjectGraph(workspace.root);

        // Act
        const findings = await lint(workspace.root, ['apps/web/package.json']);
        const manifest = await fixed(workspace.root, 'apps/web/package.json');

        // Assert
        assert.equal(findings.length, 1);
        assert.ok(
          findings[0]?.message.includes(`@fx/greet asks for ${spec}\n`),
        );
        assert.deepEqual(parsedObject(manifest)['dependencies'], {});
      }),
  );

  void test.each(
    [
      ["does not copy a path from the root's manifest", {}, {}],
      [
        "copies a path from the manifest's own devDependencies",
        { devDependencies: { 'left-pad': 'file:./vendor/left-pad' } },
        { 'left-pad': 'file:./vendor/left-pad' },
      ],
    ] as const,
    ([copies, fields, written]) =>
      test(`the fix ${copies}`, async () => {
        // Arrange
        await using workspace = await fixtureWorkspace(
          withManifest(
            workspaceFiles({
              apps: { web: { build: VITE_BUILD } },
              greetDependencies: {},
              greetManifest: fields,
            }),
            'package.json',
            { dependencies: { 'left-pad': 'file:./vendor/left-pad' } },
          ),
        );
        await buildProjectGraph(workspace.root);

        // Act
        const findings = await lint(workspace.root, [
          'libs/greet/package.json',
        ]);
        const manifest = await fixed(workspace.root, 'libs/greet/package.json');

        // Assert
        assert.equal(findings.length, 1);
        assert.match(findings[0]?.message ?? '', /left-pad/);
        assert.deepEqual(parsedObject(manifest)['dependencies'], written);
      }),
  );

  /** greet asks for left-pad 1, which the root installs, and shout for left-pad 2, which is installed in its folder. */
  const twoMajors = (
    build: Record<string, unknown>,
    dependencies: Record<string, string>,
  ) => ({
    ...withManifest(
      twoAskers('^2.0.0', '^1.3.0', build),
      'apps/web/package.json',
      { dependencies },
    ),
    'libs/shout/node_modules/left-pad/package.json': JSON.stringify({
      name: 'left-pad',
      version: '2.0.0',
    }),
  });

  void test.each(
    [
      ['Vite', VITE_BUILD, {}],
      [
        'Vite, when the app has a copy of its own',
        VITE_BUILD,
        {
          'apps/web/node_modules/left-pad/package.json': JSON.stringify({
            name: 'left-pad',
            version: '1.3.5',
          }),
        },
      ],
      ['esbuild with thirdParty', esbuild({ thirdParty: true }), {}],
      [
        'esbuild that excludes the package from the external ones',
        esbuild({ excludeFromExternal: ['left-pad'] }),
        {},
      ],
    ] as const,
    ([bundler, build, files]) =>
      test(`an app whose workspace packages each install their own major of a package is right with the one it installs: ${bundler}`, async () => {
        // Arrange
        await using workspace = await fixtureWorkspace({
          ...twoMajors(build, { 'left-pad': '^1.3.0' }),
          ...files,
        });
        await buildProjectGraph(workspace.root);

        // Act
        const findings = await lint(workspace.root, ['apps/web/package.json']);

        // Assert
        assert.deepEqual(findings, []);
      }),
  );

  test('the fix writes the version of the root for a package that each bundled workspace package installs in its own major', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace(twoMajors(VITE_BUILD, {}));
    await buildProjectGraph(workspace.root);

    // Act
    const manifest = await fixed(workspace.root, 'apps/web/package.json');

    // Assert
    assert.deepEqual(parsedObject(manifest)['dependencies'], {
      'left-pad': '1.3.0',
    });
  });

  void test.each(
    [
      ['every package', esbuild()],
      [
        'the packages that external names',
        esbuild({ thirdParty: true, external: ['left-*'] }),
      ],
    ] as const,
    ([outside, build]) =>
      test(`an app whose esbuild leaves ${outside} outside the bundle is told of the workspace package whose major it does not install`, async () => {
        // Arrange: at run time the code of shout loads the left-pad 1.3.0 of the app.
        await using workspace = await fixtureWorkspace(
          twoMajors(build, { 'left-pad': '^1.3.0' }),
        );
        await buildProjectGraph(workspace.root);

        // Act
        const findings = await lint(workspace.root, ['apps/web/package.json']);

        // Assert
        assert.equal(findings.length, 1);
        assert.match(
          findings[0]?.message ?? '',
          /"left-pad" is 1\.3\.0[\s\S]*@fx\/shout asks for \^2\.0\.0$/,
        );
      }),
  );

  test('a bundled app is reported, with no fix, when the installed version of a package it declares is outside the range of a workspace package it bundles', async () => {
    // Arrange: the root installs left-pad 1.3.0.
    const dependencies = { 'left-pad': '1.3.0' };
    await using workspace = await fixtureWorkspace(
      withManifest(twoAskers('1.3.0'), 'apps/web/package.json', {
        dependencies,
      }),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['apps/web/package.json']);
    const manifest = await fixed(workspace.root, 'apps/web/package.json');

    // Assert
    assert.equal(findings.length, 1);
    assert.equal(findings[0]?.ruleId, 'manifest/dependency-checks');
    assert.match(findings[0].message, /"left-pad" is 1\.3\.0/);
    assert.match(findings[0].message, /@fx\/greet asks for \^1\.4\.0/);
    assert.doesNotMatch(findings[0].message, /@fx\/shout/);
    assert.deepEqual(parsedObject(manifest)['dependencies'], dependencies);
  });

  test('a bundled app that declares the range of the workspace package it bundles keeps it under --fix while the older install is still there', async () => {
    // Arrange: the root installs left-pad 1.3.0.
    const dependencies = { 'left-pad': '^1.4.0' };
    await using workspace = await fixtureWorkspace(
      withManifest(
        workspaceFiles({
          apps: { web: { build: VITE_BUILD } },
          greetDependencies: dependencies,
        }),
        'apps/web/package.json',
        { dependencies },
      ),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['apps/web/package.json']);
    const manifest = await fixed(workspace.root, 'apps/web/package.json');

    // Assert
    assert.equal(findings.length, 1);
    assert.match(findings[0]?.message ?? '', /"left-pad" package: 1\.3\.0/);
    assert.deepEqual(parsedObject(manifest)['dependencies'], dependencies);
  });

  void test.each(
    [
      [
        'the workspace package loads no value of the package',
        workspaceFiles({
          apps: {
            web: { build: VITE_BUILD, imports: ['@fx/greet', 'left-pad'] },
          },
          greetDependencies: { 'left-pad': '^1.4.0' },
          greetSource: {
            'index.ts': `import type { Options } from 'left-pad';\nexport type PadOptions = Options;\n`,
          },
        }),
      ],
      [
        'the app does not bundle the workspace package',
        withManifest(
          workspaceFiles({
            apps: {
              web: {
                build: esbuild({ bundle: false }),
                imports: ['@fx/greet', 'left-pad'],
              },
            },
            greetDependencies: { 'left-pad': '^1.4.0' },
          }),
          'libs/shout/package.json',
          {},
        ),
      ],
    ] as const,
    ([when, files]) =>
      test(`the range of a workspace package does not count for the version an app installs when ${when}`, async () => {
        // Arrange: the root installs left-pad 1.3.0.
        await using workspace = await fixtureWorkspace(
          withManifest(files, 'apps/web/package.json', {
            dependencies: { '@fx/greet': '0.0.0', 'left-pad': '1.3.0' },
          }),
        );
        await buildProjectGraph(workspace.root);

        // Act
        const findings = await lint(workspace.root, ['apps/web/package.json']);

        // Assert
        assert.deepEqual(findings, []);
      }),
  );

  /** A bundled app whose code imports electron 43.1.0, with `fields` in its manifest. */
  const electronApp = (fields: Record<string, unknown>) =>
    withManifest(
      installing(
        workspaceFiles({
          apps: {
            web: { build: VITE_BUILD, imports: ['electron', 'right-pad'] },
          },
        }),
        'electron',
        '43.1.0',
      ),
      'apps/web/package.json',
      fields,
    );

  test('an app declares a package that its runtime provides, such as electron, in devDependencies, and its other packages in dependencies', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace(
      electronApp({
        devDependencies: { electron: '43.1.0', 'right-pad': '1.0.1' },
      }),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['apps/web/package.json']);

    // Assert
    assert.equal(findings.length, 1);
    assert.match(findings[0]?.message ?? '', /right-pad/);
    assert.doesNotMatch(findings[0]?.message ?? '', /electron/);
  });

  test('an app that declares electron in no section is reported, and the fix adds it to devDependencies', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace(
      electronApp({ dependencies: { 'right-pad': '1.0.1' } }),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['apps/web/package.json']);
    const manifest = parsedObject(
      await fixed(workspace.root, 'apps/web/package.json'),
    );

    // Assert
    assert.equal(findings.length, 1);
    assert.equal(findings[0]?.ruleId, 'manifest/dependency-checks');
    assert.match(findings[0].message, /"devDependencies":\s+- electron$/);
    assert.deepEqual(manifest['dependencies'], { 'right-pad': '1.0.1' });
    assert.deepEqual(manifest['devDependencies'], { electron: '43.1.0' });
  });

  void test.each(
    [
      [
        'to dependencies in a manifest with no section',
        { dependencies: undefined },
        { dependencies: { 'left-pad': '1.3.0' } },
      ],
      [
        'to peerDependencies in a manifest with no other section',
        { dependencies: undefined, peerDependencies: {} },
        { peerDependencies: { 'left-pad': '1.3.0' } },
      ],
      [
        'to the first section in a manifest with peerDependencies and optionalDependencies',
        {
          dependencies: undefined,
          peerDependencies: { 'right-pad': '1.0.1' },
          optionalDependencies: {},
        },
        {
          peerDependencies: { 'right-pad': '1.0.1', 'left-pad': '1.3.0' },
          optionalDependencies: {},
        },
      ],
    ] as const,
    ([where, fields, written]) =>
      test(`the fix writes a missing package once, ${where}`, async () => {
        // Arrange
        await using workspace = await fixtureWorkspace(
          workspaceFiles({
            apps: { web: { build: VITE_BUILD } },
            greetManifest: fields,
          }),
        );
        await buildProjectGraph(workspace.root);

        // Act
        const findings = await lint(workspace.root, [
          'libs/greet/package.json',
        ]);
        const manifest = parsedObject(
          await fixed(workspace.root, 'libs/greet/package.json'),
        );

        // Assert
        assert.equal(findings.length, 1);
        assert.partialDeepStrictEqual(manifest, written);
      }),
  );

  void test.each(
    [
      ['with a dependencies section', {}],
      ['with no section', { dependencies: undefined }],
    ] as const,
    ([sections, fields]) =>
      test(`a package whose tsc build imports helpers declares tslib, which none of its files imports, in a manifest ${sections}`, async () => {
        // Arrange
        await using workspace = await fixtureWorkspace({
          ...installing(
            workspaceFiles({
              apps: { web: { build: VITE_BUILD } },
              greetDependencies: {},
              greetManifest: fields,
              greetSource: { 'index.ts': `export const greet = 'hi';\n` },
            }),
            'tslib',
            '2.8.1',
          ),
          'libs/greet/project.json': JSON.stringify({
            name: 'greet',
            projectType: 'library',
            targets: {
              build: {
                executor: '@nx/js:tsc',
                options: { tsConfig: 'libs/greet/tsconfig.lib.json' },
              },
            },
          }),
          'libs/greet/tsconfig.lib.json': JSON.stringify({
            compilerOptions: { importHelpers: true },
          }),
        });
        await buildProjectGraph(workspace.root);

        // Act
        const findings = await lint(workspace.root, [
          'libs/greet/package.json',
        ]);

        // Assert
        assert.equal(findings.length, 1);
        assert.match(findings[0]?.message ?? '', /tslib/);
      }),
  );

  test('the fix for a manifest with no production section adds the helper of a compiler alone, and not electron, which devDependencies lists', async () => {
    // Arrange
    const build = {
      executor: '@nx/js:tsc',
      options: { tsConfig: 'apps/web/tsconfig.app.json' },
    };
    const files = withManifest(
      workspaceFiles({ apps: { web: { build, imports: ['electron'] } } }),
      'apps/web/package.json',
      { dependencies: undefined, devDependencies: { electron: '43.1.0' } },
    );
    await using workspace = await fixtureWorkspace({
      ...installing(installing(files, 'electron', '43.1.0'), 'tslib', '2.8.1'),
      'apps/web/tsconfig.app.json': JSON.stringify({
        compilerOptions: { importHelpers: true },
      }),
    });
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['apps/web/package.json']);
    const manifest = parsedObject(
      await fixed(workspace.root, 'apps/web/package.json'),
    );

    // Assert
    assert.equal(findings.length, 1);
    assert.match(findings[0]?.message ?? '', /tslib/);
    assert.doesNotMatch(findings[0]?.message ?? '', /electron/);
    assert.deepEqual(manifest['dependencies'], { tslib: '2.8.1' });
    assert.deepEqual(manifest['devDependencies'], { electron: '43.1.0' });
  });
});
