import nx from '@nx/eslint-plugin';
import { defineConfig, globalIgnores } from 'eslint/config';
import * as jsonc from 'jsonc-eslint-parser';

import { TESTS, TEST_SUPPORT } from './packages/eslint/src/files.ts';
import zukhruf from './packages/eslint/src/index.ts';
import modernNode from './packages/eslint/src/modern-node.ts';
import island, {
  islandConstraint,
  manifest,
  moduleBoundaries,
} from './packages/eslint/src/nx.ts';
import shadcnStrict from './packages/eslint/src/shadcn-strict.ts';
import tailwind from './packages/eslint/src/tailwind.ts';

// The workspace lints with @zukhruf/eslint's source, which Node runs with its
// types stripped: Nx loads this file to build the project graph before
// anything is built, and a rule edit applies on the next lint. Consumers
// install the built package (packages/eslint/docs/adr/0003).

// The std layers (docs/adr/0001): the layers each layer's shipped code may
// import, and the layers its tests and test helpers may import. Each entry
// checks direct imports only, so a host that imports mutex does not also need
// the test tools that mutex's tests import.
const LAYERS = [
  {
    sourceTag: 'std:base',
    shipped: ['std:base'],
    tests: ['std:base', 'std:tool'],
  },
  {
    sourceTag: 'std:tool',
    shipped: ['std:base', 'std:tool'],
    tests: ['std:base', 'std:tool'],
  },
  { sourceTag: 'std:ui', shipped: [], tests: ['std:tool'] },
  {
    sourceTag: 'std:ui-extension',
    shipped: ['std:ui'],
    tests: ['std:ui', 'std:tool'],
  },
  {
    sourceTag: 'std:host',
    shipped: ['std:base', 'std:ui', 'std:ui-extension'],
    tests: ['std:base', 'std:ui', 'std:ui-extension', 'std:tool'],
  },
];

const DIAGRAM_OUTPUTS = ['svg', 'canvas', 'html'];

export default defineConfig(
  nx.configs['flat/base'],
  // The frozen files of the relevance-filtering research rounds, kept byte for
  // byte (their sha256 files beside them). Their scripts ran from the
  // research folder, not from this workspace.
  globalIgnores(['docs/research/relevance-filtering/']),
  // The dataset folders that datasets was recorded on. The bytes of a card are
  // its test, and some are broken on purpose.
  globalIgnores(['packages/hugging-face/src/testing/cases/']),
  {
    plugins: { zukhruf, island, manifest },
    extends: [
      'zukhruf/base',
      'zukhruf/tests',
      'zukhruf/hono',
      'zukhruf/diagnostics',
      'zukhruf/nx-project-json',
      'zukhruf/tsconfig',
      'zukhruf/github-actions',
      'zukhruf/markdown',
      'island/recommended',
      'manifest/recommended',
    ],
    settings: {
      island: { libraries: ['packages/**/*.ts', 'packages/**/*.tsx'] },
    },
  },
  {
    files: [
      'packages/shadcn/**',
      'packages/diagram/**',
      'packages/ui/**',
      'apps/diagram-playground/**',
    ],
    plugins: { zukhruf },
    extends: ['zukhruf/shadcn', tailwind],
  },
  // The kit's hosts use it as installed (packages/eslint/docs/adr/0011). The
  // kit's own source styles its parts, so it stays out.
  {
    files: [
      'packages/diagram/**',
      'packages/ui/**',
      'apps/diagram-playground/**',
    ],
    extends: [shadcnStrict],
  },
  // The loader guard throws React Router's replace(), as a loader does.
  {
    files: ['packages/authentication/src/react-router*.ts'],
    plugins: { zukhruf },
    extends: ['zukhruf/react-router'],
  },
  // Modern Node is for code that runs on Node, and these packages run in
  // browsers (packages/eslint/docs/adr/0008).
  {
    ignores: [
      'packages/shadcn/**',
      'packages/diagram/**',
      'packages/ui/**',
      'apps/diagram-playground/**',
    ],
    plugins: { 'modern-node': modernNode },
    extends: ['modern-node/recommended'],
  },
  // A release rewrites only the ranges of the npm:public group. A caret in a
  // private package stops matching at the next minor, and npm then locks a
  // registry copy of the workspace package under that package (#3438).
  {
    files: ['**/package.json'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "JSONObjectExpression:has(> JSONProperty[key.value='private'][value.value=true]) > JSONProperty[key.value=/^(dev|peer|optional)?[dD]ependencies$/] > JSONObjectExpression > JSONProperty[key.value=/^@zukhruf./][value.value!='*']",
          message:
            'A private package takes a workspace @zukhruf/* package with "*": a release does not rewrite its ranges (#3438).',
        },
        // No native dependencies: a feature of another driver comes to
        // node:sqlite in JS, or not at all (sqlite-open ADR 0007).
        {
          selector:
            'JSONProperty[key.value=/^(dev|peer|optional)?[dD]ependencies$/] > JSONObjectExpression > JSONProperty[key.value=/^(better-sqlite3|sqlite3|@photostructure\\u002Fsqlite|libsql|@libsql\\u002Fclient)$/]',
          message:
            'zukhruf uses node:sqlite, not a native SQLite driver. Open a connection with open() of @zukhruf/sqlite-open, and bring a feature of the driver to node:sqlite in JS.',
        },
        // The scope in the name keeps the condition ours: the dev server of Vite
        // sets `development`, and a dependency can define a bare `source`
        // (#3631).
        {
          selector:
            "JSONExpressionStatement > JSONObjectExpression > JSONProperty[key.value=/^(ex|im)ports$/] JSONLiteral[value=/^[.]\\u002Fsrc\\u002F/]:not(JSONProperty[key.value='@zukhruf/source'] *)",
          message:
            'Give a file of ./src/ under the condition "@zukhruf/source" only: npm gets no src/, so under any other key a consumer resolves to a file that is not there (#3631).',
        },
      ],
    },
  },
  // The workspace root project's lint lints the lockfile (ADR 0035 of
  // @zukhruf/nx). The packages of the testrig repo take released @zukhruf
  // packages, and npm locks those below them (#9618).
  {
    files: ['package-lock.json'],
    languageOptions: { parser: jsonc },
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "JSONProperty[key.value=/^(?!.*node_modules.@testrig.).+node_modules.@zukhruf./] > JSONObjectExpression > JSONProperty[key.value='resolved'][value.value=/^https?:/]",
          message:
            'A workspace package is locked from the registry: its range stopped matching the workspace version. Fix the range and drop this entry (#3438).',
        },
      ],
    },
  },
  {
    files: ['**/*.ts', '**/*.tsx', '**/*.js'],
    rules: {
      '@nx/enforce-module-boundaries': moduleBoundaryRule('shipped'),
    },
  },
  // The pre-commit hook runs steps that tools/readme-table and
  // tools/peer-dependencies own. The hook is a file that git runs, not a
  // package, so it imports each step by its path.
  {
    files: ['.husky/*.ts'],
    rules: {
      '@nx/enforce-module-boundaries': moduleBoundaryRule('shipped', [
        '../tools/readme-table/src/readme-table-step.ts',
        '../tools/readme-table/src/package-group-step.ts',
        '../tools/readme-table/src/migrations-table-step.ts',
        '../tools/peer-dependencies/src/peer-dependencies-step.ts',
      ]),
    },
  },
  // The peer-dependencies check runs the root package.json merge of
  // @zukhruf/nx's init and reads its pins, which the package does not export,
  // so it imports each module by its path.
  {
    files: ['tools/peer-dependencies/src/*.ts'],
    rules: {
      '@nx/enforce-module-boundaries': moduleBoundaryRule('shipped', [
        '../../../packages/nx/src/generators/init/root-package-json.ts',
        '../../../packages/nx/src/generators/versions.ts',
      ]),
    },
  },
  {
    files: [...TESTS, ...TEST_SUPPORT],
    rules: {
      '@nx/enforce-module-boundaries': moduleBoundaryRule('tests'),
    },
  },
  // The evals of information-filtering and the benchmarks of retrieval are
  // not shipped. Like the tests, they run the package with real Collections of
  // @zukhruf/embeddings or on a database they make.
  {
    files: [
      'packages/information-filtering/event-detection/eval/**',
      'packages/information-filtering/relevance-filtering/eval/**',
      'packages/retrieval/bench/**',
    ],
    rules: {
      '@nx/enforce-module-boundaries': moduleBoundaryRule('tests'),
    },
  },
  // The nightly checks of @zukhruf/nx are not shipped. Like the tests, they
  // import the tool layer (packages/nx ADR 0020).
  {
    files: ['packages/nx/src/e2e/**'],
    rules: {
      '@nx/enforce-module-boundaries': moduleBoundaryRule('tests'),
    },
  },
  // A migration returns what the user must do as { nextSteps }, which Nx
  // prints after the whole run; the logger of @nx/devkit prints in the middle
  // of it, and a test reads it only through a fake of the process-wide logger
  // (#8550).
  {
    files: ['packages/nx/src/migrations/**/*.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "ImportDeclaration[source.value='@nx/devkit'] > ImportSpecifier[imported.name='logger']",
          message:
            'Return the message as { nextSteps } from the migration: Nx prints it after the run, and its test asserts the returned value (#8550).',
        },
      ],
    },
  },
  // pg-pool's end() resolves before the sockets of its clients close, so the
  // FORCE drop of a test database can end a session the pool still owns
  // (#3305). A pool of a Postgres handle of @zukhruf/testing, or of its
  // postgresPool, waits for every socket (testing ADR 0026).
  {
    files: ['packages/mutex/src/**/*.test.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "NewExpression[callee.object.name='pg'][callee.property.name='Pool']",
          message:
            'Take the pool from the database handle, `database.pool()`, or from postgresPool of @zukhruf/testing/postgres with `await using`: it ends once the server has no session of the pool, so the database can be dropped (#3305).',
        },
        {
          selector:
            "ImportDeclaration[source.value='pg'] > ImportSpecifier[imported.name='Pool']",
          message:
            'Take the pool from the database handle, `database.pool()`, or from postgresPool of @zukhruf/testing/postgres with `await using`, instead of a Pool of pg: it ends once the server has no session of the pool, so the database can be dropped (#3305).',
        },
      ],
    },
  },
  // The tests of the UI packages import them by their names, as an app does,
  // so they check the published entry and not the source files.
  {
    files: ['packages/shadcn/src/**/*.test.ts'],
    rules: {
      '@nx/enforce-module-boundaries': moduleBoundaryRule('tests', [
        '@zukhruf/shadcn',
      ]),
    },
  },
  {
    files: ['packages/diagram/src/**/*.test.ts'],
    rules: {
      '@nx/enforce-module-boundaries': moduleBoundaryRule('tests', [
        '@zukhruf/diagram',
      ]),
    },
  },
  {
    files: ['packages/ui/src/**/*.test.ts'],
    rules: {
      '@nx/enforce-module-boundaries': moduleBoundaryRule('tests', [
        '@zukhruf/ui',
      ]),
    },
  },
  // The diagram outputs (svg, canvas, html) never import each other, and
  // renderers/shared/, which every output uses, imports none of them.
  {
    files: ['packages/diagram/src/**'],
    rules: {
      'import-x/no-restricted-paths': [
        'error',
        {
          basePath: `${import.meta.dirname}/packages/diagram/src/lib/renderers`,
          zones: [
            ...DIAGRAM_OUTPUTS.map((output) => ({
              target: `./${output}`,
              from: DIAGRAM_OUTPUTS.filter((other) => other !== output).map(
                (other) => `./${other}`,
              ),
              message:
                'Diagram outputs never import each other; share code through renderers/shared/, compiler/, layouts/ or react/chrome/.',
            })),
            {
              target: './shared',
              from: DIAGRAM_OUTPUTS.map((output) => `./${output}`),
              message:
                'renderers/shared/ is used by every output and imports none of them.',
            },
          ],
        },
      ],
    },
  },
  // A family of @zukhruf/evals imports only the core, never another family or
  // the adapter, and the core imports no subpath (packages/evals ADR 0001,
  // rule 1). A test may compose the core with a family, so tests are out.
  {
    files: ['packages/evals/src/**'],
    ignores: ['packages/evals/src/**/*.test.ts'],
    rules: {
      'import-x/no-restricted-paths': [
        'error',
        {
          basePath: `${import.meta.dirname}/packages/evals/src`,
          zones: [
            {
              target: './structured',
              from: [
                './classification',
                './ranking',
                './promptfoo',
                './report',
              ],
              message:
                'A family of @zukhruf/evals imports only the core (ADR 0001, rule 1).',
            },
            {
              target: './classification',
              from: ['./structured', './ranking', './promptfoo', './report'],
              message:
                'A family of @zukhruf/evals imports only the core (ADR 0001, rule 1).',
            },
            {
              target: './ranking',
              from: [
                './structured',
                './classification',
                './promptfoo',
                './report',
              ],
              message:
                'A family of @zukhruf/evals imports only the core (ADR 0001, rule 1).',
            },
            {
              target: './promptfoo',
              from: [
                './structured',
                './classification',
                './ranking',
                './report',
              ],
              message:
                'The promptfoo adapter imports only the core (ADR 0001, rule 1).',
            },
            {
              target: './report',
              from: [
                './structured',
                './classification',
                './ranking',
                './promptfoo',
              ],
              message:
                'The renderers of @zukhruf/evals draw the primitives of the core and import no family or adapter (ADR 0008).',
            },
            {
              target: [
                './index.ts',
                './aggregation',
                './presentation',
                './scoring',
                './scorers',
              ],
              from: [
                './structured',
                './classification',
                './ranking',
                './promptfoo',
                './report',
              ],
              message:
                'The core of @zukhruf/evals imports no subpath (ADR 0001, rule 1).',
            },
          ],
        },
      ],
    },
  },
  // Each pg-boss line that sqlite-queue cites is a line of the pinned pg-boss
  // (its ADR 0001). The rules are in tools/eslint-rules.
  {
    files: ['packages/sqlite/queue/**/*.ts'],
    rules: { '@nx/workspace-pg-boss-cited-lines': 'error' },
  },
  {
    files: ['packages/sqlite/queue/package.json'],
    rules: { '@nx/workspace-pg-boss-cited-version': 'error' },
  },
  // The shadcn CLI writes these files (`nx run shadcn:sync`), and nobody edits
  // them by hand, so the rules that the stock code fails are off here only.
  {
    name: 'generated/shadcn',
    files: [
      'packages/shadcn/src/components/**',
      'packages/shadcn/src/hooks/**',
      'packages/shadcn/src/lib/**',
      'packages/shadcn/src/index.ts',
    ],
    rules: {
      // `#components/*` and the like are the package's private imports
      // (package.json `imports`); the layer check stays on.
      '@nx/enforce-module-boundaries': moduleBoundaryRule('shipped', [
        '#components/*',
        '#lib/*',
        '#hooks/*',
      ]),
      // A UI package can not import the clock of @zukhruf/ui, so the timers
      // of the stock code stay (packages/ui ADR 0001).
      'island/no-ambient-time': 'off',
      '@typescript-eslint/consistent-type-assertions': 'off',
      'zukhruf/no-fabricated-fallback': 'off',
      'zukhruf/no-will-change': 'off',
      'zukhruf/no-arbitrary-z-index': 'off',
      'functional/no-let': 'off',
      // shadcn 4.23's use-highlighted-code cancels with `let cancelled`.
      'zukhruf/no-phase-flag': 'off',
      // shadcn 4.23's code-block drops a clipboard rejection and
      // use-highlighted-code a highlighter rejection (#3619).
      'zukhruf/no-silent-catch': 'off',
      // shadcn 4.23's native-select wraps the <select> that the rule keeps
      // out of app code.
      'zukhruf/no-native-control': 'off',
      // shadcn's chart (registry, 2026-11-20) reads the Legend's
      // verticalAlign, which recharts 3.11 deprecates for position.
      '@typescript-eslint/no-deprecated': 'off',
      // The strict checks of zukhruf/base that the stock code of the shadcn
      // CLI fails (packages/eslint/docs/adr/0034).
      '@typescript-eslint/strict-boolean-expressions': 'off',
      '@typescript-eslint/no-unnecessary-condition': 'off',
      '@typescript-eslint/restrict-template-expressions': 'off',
      '@typescript-eslint/prefer-nullish-coalescing': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unnecessary-type-assertion': 'off',
      '@typescript-eslint/no-confusing-void-expression': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
    },
  },
  // Every child process of zukhruf starts through @zukhruf/process, so it ends
  // with its parent (process ADR 0004), runs with the environment it is given
  // (ADR 0003) and reports its end as a value (ADR 0002). A type import of
  // ChildProcess stays allowed: the IPC channel of rpc and the IPC store of
  // mutex take one.
  {
    files: ['packages/**/*.ts', 'tools/**/*.ts'],
    ignores: [
      'packages/process/**',
      // @zukhruf/process depends on, or tests with, these packages, so their
      // tests cannot import it (a cycle in the project graph).
      'packages/async/src/**',
      'packages/fs/src/**',
      'packages/sqlite/open/src/**',
      // OpenSSH's own process contract: the ProxyCommand is a shell command
      // whose stdin and stdout are the transport, and SIGHUP ends it.
      'packages/ssh/src/proxy-command.ts',
      // A synchronous getter: `pane` runs plutil while it builds an Error.
      'packages/macos/tcc/src/service.ts',
      // A synchronous ESLint rule: create() runs git rev-parse and git ls-files,
      // and @zukhruf/process has no synchronous API.
      'packages/eslint/src/markdown/no-line-citation.ts',
      // The guard of a start outlives this program, and @zukhruf/process ends
      // each process with it (docker-reaper ADR 0005).
      'packages/docker-reaper/src/start-guard.ts',
      // Its Windows tests start powershell.exe with spawn; #11078 moves them to
      // Command and removes this exception.
      'packages/mutex/src/lock-stores/file-system/file-lock-store.test.ts',
      // Watches the spawns on diagnostics_channel 'child_process' with an
      // instanceof ChildProcess.
      'packages/sqlite/notify/src/contract.test.ts',
    ],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          paths: ['node:child_process', 'child_process'].map((name) => ({
            name,
            allowTypeImports: true,
            message:
              'Start a child process with Command or NodeCommand of @zukhruf/process (process ADR 0001).',
          })),
        },
      ],
    },
  },
  // On Linux a name on the disk is bytes, and Node gives U+FFFD for each one
  // that is not UTF-8. That string names another file, and a prune deleted it
  // (#10207). disk-names.ts reads the bytes, and its callers must answer for
  // such a name.
  {
    files: ['packages/incremental/src/**/*.ts'],
    ignores: [
      'packages/incremental/src/disk-names.ts',
      'packages/incremental/src/**/*.test.ts',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            ...['node:fs', 'node:fs/promises', 'fs', 'fs/promises'].map(
              (name) => ({
                name,
                importNames: [
                  'readlink',
                  'realpath',
                  'readdir',
                  'opendir',
                  'readlinkSync',
                  'realpathSync',
                  'readdirSync',
                  'opendirSync',
                  'glob',
                  'globSync',
                  // The whole module, which has each of them.
                  'default',
                  'promises',
                ],
                message:
                  'Read a name from the disk with disk-names.ts: a name is bytes, and Node gives U+FFFD for those that are not UTF-8, which names another file (#10207).',
              }),
            ),
            {
              name: '@zukhruf/fs',
              importNames: ['glob', 'DirFileSystem'],
              message:
                'Read a name from the disk with disk-names.ts: glob and DirFileSystem give each name as a string, with U+FFFD for bytes that are not UTF-8, which names another file (#10207).',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector:
            'ImportExpression[source.value=/^((node:)?fs(\\u002Fpromises)?|@zukhruf\\u002Ffs)$/]',
          message:
            'Import the function of node:fs or @zukhruf/fs by its name at the top of the module: the rule that keeps each read of a name in disk-names.ts does not see an import() (#10207).',
        },
        {
          selector: "Identifier[name='getBuiltinModule']",
          message:
            'Import the function of node:fs by its name at the top of the module: the rule that keeps each read of a name in disk-names.ts does not see getBuiltinModule (#10207).',
        },
      ],
    },
  },
);

/**
 * The rule with the std layer table for one kind of file. A later block
 * replaces the rule's options (packages/eslint/docs/adr/0004), so each block
 * carries the island constraint and the whole table.
 */
function moduleBoundaryRule(files, allow = []) {
  return [
    'error',
    moduleBoundaries({
      allow,
      // Nx forbids a static import of a package that shipped code of the
      // project loads lazily, to keep it out of the first bundle. A test is
      // never bundled, so it imports such a package statically (#5743: the
      // tests of @zukhruf/nx and the optional peer @zukhruf/testing).
      ...(files === 'tests' && { checkDynamicDependenciesExceptions: ['.*'] }),
      depConstraints: [
        islandConstraint([]),
        ...LAYERS.map((layer) => ({
          sourceTag: layer.sourceTag,
          onlyDependOnLibsWithTags: layer[files],
        })),
      ],
    }),
  ];
}
