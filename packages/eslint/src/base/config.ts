import js from '@eslint/js';
import functional from 'eslint-plugin-functional';
import importX, { createNodeResolver } from 'eslint-plugin-import-x';
import regexp from 'eslint-plugin-regexp';
import { defineConfig } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

import noCollectLoop from '../async-values/no-collect-loop.ts';
import noPromiseField from '../async-values/no-promise-field.ts';
import noStaticMethod from '../class-shape/no-static-method.ts';
import noPhaseFlag from '../class-state/no-phase-flag.ts';
import noCapturedAssignment from '../closure-state/no-captured-assignment.ts';
import noRegionComment from '../comments/no-region-comment.ts';
import { type Concept, enable } from '../concept.ts';
import noNodeEnv from '../environment/no-node-env.ts';
import noErrorMessageParameter from '../errors/no-error-message-parameter.ts';
import noForeignErrorScope from '../errors/no-foreign-error-scope.ts';
import noLeafErrorSubclass from '../errors/no-leaf-error-subclass.ts';
import noSilentCatch from '../errors/no-silent-catch.ts';
import noUnhandledReadlineError from '../errors/no-unhandled-readline-error.ts';
import oneErrorScope from '../errors/one-error-scope.ts';
import requireErrorBrand from '../errors/require-error-brand.ts';
import requireWarningCode from '../errors/require-warning-code.ts';
import uniqueErrorName from '../errors/unique-error-name.ts';
import {
  BUILD_OUTPUT,
  COMMONJS,
  FIXTURES,
  JAVASCRIPT,
  SOURCE,
  TESTS,
  TEST_SUPPORT,
  TYPESCRIPT,
} from '../files.ts';
import noHonoValidator from '../imports/no-hono-validator.ts';
import noMssql from '../imports/no-mssql.ts';
import noNock from '../imports/no-nock.ts';
import noOtherTestRunner from '../imports/no-other-test-runner.ts';
import noPlaywrightTest from '../imports/no-playwright-runner.ts';
import noRawDatabaseSync from '../imports/no-raw-database-sync.ts';
import noRawTempDirectory from '../imports/no-raw-temp-directory.ts';
import noStateManagers from '../imports/no-state-managers.ts';
import noTedious from '../imports/no-tedious.ts';
import noTestFileImport from '../imports/no-test-file-import.ts';
import noZodToJsonSchema from '../imports/no-zod-to-json-schema.ts';
import noTsBesideDts from '../language/no-ts-beside-dts.ts';
import noUnnecessaryTypeParameters from '../language/no-unnecessary-type-parameters.ts';
import noOfSuffix from '../naming/no-of-suffix.ts';
import noReflectGetChain from '../payloads/no-reflect-get-chain.ts';
import noAbortOnlySignalListener from '../process-state/no-abort-only-signal-listener.ts';
import noProcessGlobalWrite from '../process-state/no-process-global-write.ts';
import noNamespaceExport from '../public-types/no-namespace-export.ts';
import noOwnSymbolKey from '../public-types/no-own-symbol-key.ts';
import requireShadcnConfig from '../react/require-shadcn-config.ts';
import requirePayloadSelect from '../sdk-it/require-payload-select.ts';
import { warningsAsErrors } from '../severity.ts';
import noAllowDefaultProject from '../typed-lint/no-allow-default-project.ts';
import { workspaceRootOf } from '../workspace/workspace-root.ts';
import noAddIssueString from '../zod/no-add-issue-string.ts';
import { noFloatingPromises, noLet, noUnassignedImport } from './options.ts';

const importBans = {
  'no-state-managers': noStateManagers,
  'no-playwright-test': noPlaywrightTest,
  'no-other-test-runner': noOtherTestRunner,
  'no-test-file-import': noTestFileImport,
  'no-raw-database-sync': noRawDatabaseSync,
  'no-raw-temp-directory': noRawTempDirectory,
  'no-zod-to-json-schema': noZodToJsonSchema,
  'no-nock': noNock,
  'no-hono-validator': noHonoValidator,
  'no-mssql': noMssql,
  'no-tedious': noTedious,
};

const rules = {
  'no-promise-field': noPromiseField,
  'no-phase-flag': noPhaseFlag,
  'no-collect-loop': noCollectLoop,
  'no-captured-assignment': noCapturedAssignment,
  'no-region-comment': noRegionComment,
  'no-node-env': noNodeEnv,
  'no-ts-beside-dts': noTsBesideDts,
  'no-unnecessary-type-parameters': noUnnecessaryTypeParameters,
  'no-of-suffix': noOfSuffix,
  'no-static-method': noStaticMethod,
  'no-reflect-get-chain': noReflectGetChain,
  'no-process-global-write': noProcessGlobalWrite,
  'no-abort-only-signal-listener': noAbortOnlySignalListener,
  'require-payload-select': requirePayloadSelect,
  'no-add-issue-string': noAddIssueString,
  'no-silent-catch': noSilentCatch,
  'no-unhandled-readline-error': noUnhandledReadlineError,
  'require-warning-code': requireWarningCode,
  'no-leaf-error-subclass': noLeafErrorSubclass,
  'one-error-scope': oneErrorScope,
  'no-foreign-error-scope': noForeignErrorScope,
  'unique-error-name': uniqueErrorName,
  'require-error-brand': requireErrorBrand,
  'no-error-message-parameter': noErrorMessageParameter,
  'no-own-symbol-key': noOwnSymbolKey,
  'no-namespace-export': noNamespaceExport,
  'require-shadcn-config': requireShadcnConfig,
  'no-allow-default-project': noAllowDefaultProject,
  ...importBans,
};

/**
 * What every TypeScript repo gets: the community sets (@eslint/js,
 * typescript-eslint up to its strict type-checked one, eslint-plugin-regexp),
 * embedded first so a framework preset can never sit between them and this
 * config's changes, then the taste rules and the typed checks.
 */
export const base: Concept = {
  name: 'base',
  applies: 'everywhere',
  rules,
  config: (plugins) =>
    defineConfig(
      { name: 'zukhruf/base/ignores', ignores: [...BUILD_OUTPUT, '**/.nx'] },
      {
        // A directive, even with a reason, is a way around a rule: fix the code
        // or the rule. ESLint then reports the rule again and warns that the
        // comment has no effect. No `files`, so it holds in every file ESLint
        // lints, JavaScript, JSON and YAML as well as TypeScript.
        name: 'zukhruf/base/linter-options',
        linterOptions: { noInlineConfig: true },
      },
      {
        // Plugins apply to every file, and each rule keeps its own scope, so a
        // repo can set a rule's options in a scope that this config skips.
        name: 'zukhruf/base/plugins',
        plugins: {
          ...plugins,
          '@typescript-eslint': tseslint.plugin,
          'import-x': importX,
          functional,
          regexp,
        },
      },
      {
        name: 'zukhruf/base/recommended',
        files: SOURCE,
        extends: [js.configs.recommended, tseslint.configs.recommended],
      },
      {
        // An agent silences the compiler with `any` and `!`, and reads a
        // missing value as a false one; these rules make it handle the real
        // type (ADR 0034). The blocks after it change single rules.
        name: 'zukhruf/base/strict',
        files: TYPESCRIPT,
        extends: [tseslint.configs.strictTypeChecked],
      },
      {
        name: 'zukhruf/base/strict-changes',
        files: TYPESCRIPT,
        rules: {
          // An async function with no await keeps a synchronous throw a
          // rejection.
          '@typescript-eslint/require-await': 'off',
          // It made the lint of packages/shell six times as long and found
          // nothing. The compiler refuses an enum of our own
          // (erasableSyntaxOnly), so it could guard only one of a dependency.
          '@typescript-eslint/no-unsafe-enum-assignment': 'off',
          // It also reports the type parameter of an abstract class that each
          // subclass gives, which is a contract. zukhruf's rule is the same
          // one without its check of classes.
          '@typescript-eslint/no-unnecessary-type-parameters': 'off',
          'zukhruf/no-unnecessary-type-parameters': 'error',
          // `() => close()` hands on a call whose value nobody reads.
          '@typescript-eslint/no-confusing-void-expression': [
            'error',
            { ignoreArrowShorthand: true },
          ],
          // An empty class is a state with no data, such as `class Idle {}`.
          '@typescript-eslint/no-extraneous-class': [
            'error',
            { allowEmpty: true },
          ],
          // An option left out falls back to the rule's own default, which
          // allows it, so the refusals of the strict set stand beside
          // allowNumber.
          '@typescript-eslint/restrict-template-expressions': [
            'error',
            {
              allowAny: false,
              allowBoolean: false,
              allowNever: false,
              allowNullish: false,
              allowNumber: true,
              allowRegExp: false,
            },
          ],
          // The strict set leaves these five out.
          '@typescript-eslint/strict-void-return': 'error',
          '@typescript-eslint/strict-boolean-expressions': [
            'error',
            { allowNullableBoolean: true },
          ],
          '@typescript-eslint/require-array-sort-compare': 'error',
          // The ternary passes, because zukhruf/no-fabricated-fallback refuses
          // the `name ?? \`chat ${id}\`` that the rule asks for in its place.
          '@typescript-eslint/prefer-nullish-coalescing': [
            'error',
            { ignoreTernaryTests: true },
          ],
          '@typescript-eslint/prefer-optional-chain': 'error',
        },
      },
      {
        // A regular expression that can match nothing, or that backtracks for
        // minutes on one input, reads like a correct one.
        name: 'zukhruf/base/regexp',
        files: SOURCE,
        extends: [warningsAsErrors(regexp.configs.recommended)],
      },
      {
        // Code in a string has no types, no lint and no source of its own.
        name: 'zukhruf/base/no-eval',
        files: SOURCE,
        rules: { 'no-eval': 'error' },
      },
      {
        name: 'zukhruf/base/javascript-globals',
        files: JAVASCRIPT,
        languageOptions: { globals: { ...globals.browser, ...globals.node } },
      },
      {
        name: 'zukhruf/base/recommended-changes',
        files: SOURCE,
        rules: {
          // TypeScript reports a redeclaration itself (TS2451), and the lint
          // rule also refuses a type and a value of one name, the companion
          // object; typescript-eslint advises against it in TypeScript.
          'no-redeclare': 'off',
          'no-unused-private-class-members': 'off',
          '@typescript-eslint/no-unused-vars': 'off',
          'no-empty': 'off',
          '@typescript-eslint/no-empty-function': 'off',
          '@typescript-eslint/parameter-properties': 'error',
          '@typescript-eslint/adjacent-overload-signatures': 'error',
          '@typescript-eslint/prefer-namespace-keyword': 'error',
          '@typescript-eslint/no-inferrable-types': 'error',
        },
      },
      {
        // In a CommonJS file require() is the only import form: Node runs a
        // `.cts` with its types stripped, which rejects `import x = require()`,
        // and `verbatimModuleSyntax` rejects ESM imports there.
        name: 'zukhruf/base/commonjs',
        files: COMMONJS,
        rules: { '@typescript-eslint/no-require-imports': 'off' },
      },
      {
        name: 'zukhruf/base/typescript',
        files: TYPESCRIPT,
        rules: {
          // `as X` papers over a type error instead of fixing it: narrow with
          // control flow. `as const` and `satisfies` stay allowed.
          '@typescript-eslint/consistent-type-assertions': [
            'error',
            { assertionStyle: 'never' },
          ],
          // A value namespace needs a runtime transform, which Node's
          // strip-only `.ts` execution does not do. A declared namespace, such
          // as `NodeJS` in the `declare global` of env.ts, is types only.
          '@typescript-eslint/no-namespace': [
            'error',
            { allowDeclarations: true },
          ],
          // TypeScript reads `x.d.ts` as the declaration file of a sibling
          // `x.ts`, so its globals vanish and the error lands in a consumer.
          'zukhruf/no-ts-beside-dts': 'error',
          // An interface that extends one type is an augmentation point, such
          // as ProcessEnv in env.ts. typescript-eslint replaced
          // no-empty-interface, which Nx's TypeScript preset still turns on,
          // with no-empty-object-type.
          '@typescript-eslint/no-empty-object-type': [
            'error',
            { allowInterfaces: 'with-single-extends' },
          ],
          '@typescript-eslint/no-empty-interface': 'off',
        },
      },
      {
        name: 'zukhruf/base/imports',
        files: SOURCE,
        rules: {
          ...enable(importBans),
          // Two imports of one module read as unrelated; type imports stay a
          // separate statement so they remain erasable on their own.
          'import-x/no-duplicates': ['error', { 'prefer-inline': false }],
          // A bare `import './x.ts'` hides a registration behind evaluation
          // order; a module you need is a value you bind.
          'import-x/no-unassigned-import': ['error', noUnassignedImport()],
        },
      },
      {
        // ESM resolves a relative path as written, and TypeScript refuses an
        // extensionless relative import in a published .d.ts under nodenext
        // (TS2835), so every consumer of the package breaks. A JavaScript
        // file names the file it imports. A `#` subpath import is skipped:
        // its target in package.json `imports` carries the extension.
        // CommonJS require() adds the extension itself.
        name: 'zukhruf/base/import-extensions',
        files: JAVASCRIPT,
        ignores: COMMONJS,
        rules: {
          'import-x/extensions': [
            'error',
            'ignorePackages',
            {
              checkTypeImports: true,
              pathGroupOverrides: [
                { pattern: '#*', action: 'ignore' },
                { pattern: '#*/**', action: 'ignore' },
              ],
            },
          ],
        },
      },
      {
        // A relative import in TypeScript names the .ts or .tsx file, as
        // Node.js runs it and tsc's rewriteRelativeImportExtensions emits it,
        // so `./x.js` and an extensionless `./x` are reported. The resolver
        // maps `./x.js` to x.ts, so --fix rewrites both to `./x.ts`. A package
        // subpath (`@scope/pkg/sub.js`) names a file of its dist and keeps
        // .js, and so does a relative path into a dist folder; a `#`
        // subpath import is skipped as above (ADR 0024, #9314).
        name: 'zukhruf/base/import-extensions-typescript',
        files: TYPESCRIPT,
        ignores: COMMONJS,
        settings: {
          'import-x/resolver-next': [
            createNodeResolver({
              extensions: ['.ts', '.tsx', '.js', '.mjs', '.json'],
              extensionAlias: { '.js': ['.ts', '.tsx', '.js'] },
            }),
          ],
        },
        rules: {
          'import-x/extensions': [
            'error',
            'ignorePackages',
            {
              checkTypeImports: true,
              fix: true,
              pattern: { js: 'never', ts: 'always', tsx: 'always' },
              pathGroupOverrides: [
                { pattern: '#*', action: 'ignore' },
                { pattern: '#*/**', action: 'ignore' },
                { pattern: '@*/**', action: 'ignore' },
                { pattern: '[!.]*/**', action: 'ignore' },
                // A relative path into a dist folder names built JavaScript,
                // as a type test of the published output imports it.
                // minimatch's ** never matches a `..` segment, so the
                // pattern spells up to six of them.
                {
                  pattern: '{.,..}{,/..}{,/..}{,/..}{,/..}{,/..}/**/dist/**',
                  action: 'ignore',
                },
              ],
            },
          ],
        },
      },
      {
        // An async iterable read to its end into an array is Array.fromAsync,
        // in shipped code and in tests alike.
        name: 'zukhruf/base/async-values',
        files: SOURCE,
        rules: { 'zukhruf/no-collect-loop': 'error' },
      },
      {
        // A region folds a part of a long file out of sight; the part belongs
        // in a file of its own.
        name: 'zukhruf/base/comments',
        files: SOURCE,
        rules: { 'zukhruf/no-region-comment': 'error' },
      },
      {
        // NODE_ENV is production on a laptop, in CI and in production, so code
        // that branches on it never switches. Tools still read it.
        name: 'zukhruf/base/node-env',
        files: SOURCE,
        rules: { 'zukhruf/no-node-env': 'error' },
      },
      {
        // A function named for the data it reads (signalOf) is behaviour kept
        // outside the type that owns that data. A warning until the repos
        // redesign their findings (ADR 0018, #7718).
        name: 'zukhruf/base/naming',
        files: SOURCE,
        rules: { 'zukhruf/no-of-suffix': 'warn' },
      },
      {
        // A static method other than a sync from or parse that returns its own
        // class is a factory, a format or a helper parked on a class. A
        // warning until the packages move off their statics (ADR 0020, #6278).
        // It reads types, so it covers the files that typed lint parses.
        name: 'zukhruf/base/static-method',
        files: TYPESCRIPT,
        rules: { 'zukhruf/no-static-method': 'warn' },
      },
      {
        // A payload walked with Reflect.get one field at a time guesses its
        // shape at each step; type it from the real data and parse it once.
        name: 'zukhruf/base/payloads',
        files: SOURCE,
        rules: { 'zukhruf/no-reflect-get-chain': 'error' },
      },
      {
        // A catch that drops the error hides the failure, in shipped code and
        // in test cleanup alike.
        name: 'zukhruf/base/errors',
        files: SOURCE,
        rules: { 'zukhruf/no-silent-catch': 'error' },
      },
      {
        // A package brands its errors with one ErrorScope of @zukhruf/errors
        // that names it, each with a name of its own, and only an abstract
        // family has subclasses; the compiler checks one call at a time and
        // sees none of it. The rules read types. A test of @zukhruf/errors
        // builds the scopes, names and subclasses they refuse, so tests are not
        // checked (ADR 0023, ADR 0039).
        name: 'zukhruf/base/error-scope',
        files: TYPESCRIPT,
        ignores: [...TESTS, ...TEST_SUPPORT, ...FIXTURES],
        rules: {
          'zukhruf/no-leaf-error-subclass': 'error',
          'zukhruf/one-error-scope': 'error',
          'zukhruf/no-foreign-error-scope': 'error',
          'zukhruf/unique-error-name': 'error',
          'zukhruf/require-error-brand': 'error',
          'zukhruf/no-error-message-parameter': 'error',
        },
      },
      {
        // A consumer's .d.ts can hold neither a key that is a symbol of ours nor
        // a type that is public only in a namespace, and API Extractor reports
        // neither. The build ships no test, so tests are not checked (ADR 0035).
        name: 'zukhruf/base/public-types',
        files: TYPESCRIPT,
        ignores: [...TESTS, ...TEST_SUPPORT, ...FIXTURES],
        rules: {
          'zukhruf/no-own-symbol-key': 'error',
          'zukhruf/no-namespace-export': 'error',
        },
      },
      {
        // A file that uses the kit needs the kit rules, and nothing else
        // tells a repo that spread @zukhruf/eslint/react and stopped there.
        name: 'zukhruf/base/shadcn',
        files: SOURCE,
        rules: { 'zukhruf/require-shadcn-config': 'error' },
      },
      {
        // A process-wide global (console) patched in one module changes every
        // other module, in shipped code and in tests alike, and no call site
        // shows the patch.
        name: 'zukhruf/base/process-state',
        files: SOURCE,
        rules: { 'zukhruf/no-process-global-write': 'error' },
      },
      {
        // A program that only aborts its work at Ctrl-C ends with exit code 0,
        // so its parent sees a process that completed its work.
        name: 'zukhruf/base/termination-signals',
        files: SOURCE,
        rules: { 'zukhruf/no-abort-only-signal-listener': 'error' },
      },
      {
        // sdk-it refuses such a field only when it generates the OpenAPI
        // document; the import of validate() gates the rule, so a repo needs
        // no hono config for it. A test of the validator writes the selects
        // that it refuses, so tests are not checked.
        name: 'zukhruf/base/sdk-it',
        files: SOURCE,
        ignores: [...TESTS, ...TEST_SUPPORT, ...FIXTURES],
        rules: { 'zukhruf/require-payload-select': 'error' },
      },
      {
        // A module-scope `let` is a global, and the functions that read it
        // cannot be closures over it, so their other dependencies get drilled
        // through their signatures. Keep mutable state in its owner.
        name: 'zukhruf/base/module-state',
        files: TYPESCRIPT,
        ignores: [...TESTS, ...TEST_SUPPORT, ...FIXTURES],
        rules: { 'functional/no-let': ['error', noLet()] },
      },
      {
        // A closure that assigns a variable of its enclosing function shares
        // that state with every other closure, so the result depends on the
        // order in which they run. Off until zukhruf, elt and
        // context-compiler fix their findings (ADR 0007, #3878).
        name: 'zukhruf/base/closure-state',
        files: SOURCE,
        rules: { 'zukhruf/no-captured-assignment': 'off' },
      },
      {
        // A file that allowDefaultProject lets typed lint parse is in no
        // tsconfig, so tsc never type-checks it and lint still passes.
        name: 'zukhruf/base/default-project',
        files: SOURCE,
        rules: { 'zukhruf/no-allow-default-project': 'error' },
      },
      {
        // Typed lint: the project service gives each file its nearest
        // tsconfig.json. The root comes from where ESLint runs, walked up to the
        // workspace, so it is right under `nx lint` (cwd = the project).
        name: 'zukhruf/base/typed',
        files: TYPESCRIPT,
        languageOptions: {
          parserOptions: {
            projectService: true,
            tsconfigRootDir: workspaceRootOf(process.cwd()) ?? process.cwd(),
          },
        },
        rules: {
          // A promise nobody awaits has nowhere to send its rejection; state
          // the intent with `void`, never `.catch(() => {})`.
          '@typescript-eslint/no-floating-promises': [
            'error',
            noFloatingPromises(),
          ],
          // A promise returned without await from a `try`, `catch` or
          // `finally`, or from a scope that holds a `using` declaration,
          // leaves that block while the work still runs: the `finally` runs
          // and an `await using` resource is disposed under it.
          '@typescript-eslint/return-await': [
            'error',
            'error-handling-correctness-only',
          ],
          // A promise-returning function in a void slot loses its rejection
          // the same way.
          '@typescript-eslint/no-misused-promises': [
            'error',
            { checksConditionals: false, checksSpreads: false },
          ],
          // A spread copies only own enumerable properties, so a Map, a
          // Promise or a function spread into an object loses its data, and a
          // class instance loses its prototype (its methods and getters); tsc
          // still accepts it (agent-plugin's scorer read `{}` from a spread
          // Map, 2026-12-07).
          '@typescript-eslint/no-misused-spread': 'error',
          // A thrown string or object has no stack, and `catch (error)` code
          // reads `error.message`.
          '@typescript-eslint/only-throw-error': 'error',
          // A switch over a union that misses a member and has no `default`
          // silently does nothing for it.
          '@typescript-eslint/switch-exhaustiveness-check': [
            'error',
            { considerDefaultExhaustiveForUnions: true },
          ],
          // A dependency marks an API @deprecated before it removes it; the
          // note names the replacement, so move to it while it is one edit.
          '@typescript-eslint/no-deprecated': 'error',
          'zukhruf/no-promise-field': 'error',
          'zukhruf/no-phase-flag': 'error',
          // readline emits a socket's errors again on its interface, so a
          // reset that Linux gives and macOS does not stops the process.
          'zukhruf/no-unhandled-readline-error': 'error',
          // A warning with no code cannot be told apart or silenced by code,
          // and Node ignores the options of an Error warning.
          'zukhruf/require-warning-code': 'error',
          // zod 4 aborts every parent schema's checks on a string issue.
          'zukhruf/no-add-issue-string': 'error',
        },
      },
    ),
};
