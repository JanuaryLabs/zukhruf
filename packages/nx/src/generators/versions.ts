import { readFileSync } from 'node:fs';

import { parseJson } from '@nx/devkit';

/**
 * The one exact version of `nx` and each `@nx/*` that a generator writes. A
 * generator sets it also over another version, so npm installs one `nx`
 * (#4532). An update is a release of @zukhruf/nx.
 */
export const nxVersion = '24.1.1';

/** The Nx packages that the root files load: `@nx/js/typescript`, `@nx/eslint/plugin`, the root ESLint config, and the peers of @zukhruf/nx. */
export const nxFamily = [
  'nx',
  '@nx/devkit',
  '@nx/eslint',
  '@nx/eslint-plugin',
  '@nx/js',
];

/**
 * The other root tools, at exact versions. A generator adds a missing one and
 * keeps a version that is there. TypeScript 7 compiles and TypeScript 6 gives
 * its API to typescript-eslint and `@nx/js` (README, monorepo standard).
 * @zukhruf/eslint brings its plugins and parsers, so only its peers are here.
 */
export const rootToolVersions = {
  // `flat/javascript` and `flat/typescript` of @nx/eslint-plugin load it, and
  // Nx 24.1.1 declares it only as an optional peer, which npm does not install.
  '@eslint/js': '10.0.1',
  '@trivago/prettier-plugin-sort-imports': '6.0.2',
  '@typescript/native': 'npm:typescript@7.1.2',
  eslint: '10.16.0',
  prettier: '3.10.1',
  typescript: 'npm:@typescript/typescript6@6.0.2',
  'typescript-eslint': '8.74.0',
} as const satisfies Record<string, string>;

/**
 * The packages of the app generators, at exact versions, each the latest on
 * 2026-11-18 (#3338). A generator adds a missing package, and keeps a version
 * that was there before it ran. Each `@nx/*` plugin gets `nxVersion`.
 */
export const appPackageVersions = {
  // node-app: the runtime of the backend, and its build tools.
  '@hono/node-server': '2.2.0',
  // The ten of OpenTelemetry are the latest on 2026-12-28 (#11674, #11901) and
  // 2027-01-01 (#12174). sdk-node depends on exactly these exporters, this
  // resources, this sdk-logs and this sdk-trace, so they move with it. The API stays a range: the SDK and each traced library share
  // one copy of it, and some of them pin another version (ADR 0042).
  '@hono/otel': '1.4.1',
  '@opentelemetry/api': '^1.10.0',
  '@opentelemetry/exporter-logs-otlp-http': '0.303.0',
  '@opentelemetry/exporter-trace-otlp-proto': '0.303.0',
  '@opentelemetry/instrumentation-runtime-node': '0.40.0',
  '@opentelemetry/resources': '3.2.0',
  '@opentelemetry/sdk-logs': '3.2.0',
  '@opentelemetry/sdk-node': '0.303.0',
  '@opentelemetry/sdk-trace': '3.2.0',
  '@opentelemetry/semantic-conventions': '1.45.0',
  '@sdk-it/cli': '0.53.43',
  '@sdk-it/hono': '0.53.43',
  // openapi.ts imports defineOpenApi. It releases with the CLI.
  '@sdk-it/openapi': '0.53.43',
  esbuild: '0.28.2',
  // The Nx generators add these two with a range.
  '@types/node': '26.6.6',
  tslib: '2.9.1',
  evlog: '2.41.0',
  hono: '5.0.6',
  zod: '4.6.7',
  // pair: the generated client imports it. sdk-it 0.53.43 writes ^4.0.1 in
  // the client manifest, so the web app takes the same version.
  'fast-content-type-parse': '4.0.1',
  // react-app and ui-package: React, Vite and Tailwind.
  '@juristr/nx-tailwind-sync': '0.0.9',
  '@rolldown/plugin-babel': '0.3.1',
  '@tailwindcss/vite': '4.3.5',
  '@types/react': '19.3.0',
  '@types/react-dom': '19.3.0',
  '@vitejs/plugin-react': '6.3.0',
  'babel-plugin-react-compiler': '1.0.0',
  'prettier-plugin-tailwindcss': '0.8.1',
  react: '19.3.1',
  'react-dom': '19.3.1',
  // @zukhruf/authentication peers on ^8.5.2, and npm refuses a lower one
  // (ERESOLVE), so auth --web raises a lower version to this one.
  'react-router': '8.5.2',
  tailwindcss: '4.3.5',
  vite: '8.3.8',
  'vite-plugin-compression2': '2.5.4',
  'vite-plugin-dts': '5.1.2',
  // react-app: component tests.
  '@testing-library/dom': '10.4.2',
  '@testing-library/jest-dom': '7.0.1',
  '@testing-library/react': '16.3.3',
  '@vitest/coverage-v8': '5.1.1',
  'happy-dom': '21.0.4',
  vitest: '5.1.1',
  // ui-package: the component test registers happy-dom's DOM in node:test.
  // It releases with happy-dom.
  '@happy-dom/global-registrator': '21.0.4',
  // prisma: the CLI, the client and its Postgres adapter release together and
  // must have one version. The `latest` tag of `prisma` is a release candidate
  // of 8 (8.0.0-rc.34 on 2026-11-18), so the three are pinned to the last
  // stable version, and a test checks that they are equal (#4604).
  prisma: '7.10.1',
  '@prisma/client': '7.10.1',
  '@prisma/adapter-pg': '7.10.1',
  // The test helper of a db package replays the migrations with pg.
  pg: '8.23.1',
  '@types/pg': '8.23.1',
  // auth: better-auth and its CLI release together and must have one version.
  // The CLI writes the models of the plugins of one better-auth.
  'better-auth': '1.7.30',
  auth: '1.7.30',
} as const satisfies Record<string, string>;

/** The zukhruf packages that the root files load. */
export const zukhrufPackages = [
  '@zukhruf/eslint',
  '@zukhruf/git-hooks',
  '@zukhruf/nx',
];

const ownPackageJson = parseJson<{
  version: string;
  devDependencies: { '@testrig/postgres': string };
}>(readFileSync(new URL('../../package.json', import.meta.url), 'utf-8'));

/**
 * The version of this package. nx release gives each public package of zukhruf
 * the same version, so it is also the version of each zukhruf package.
 */
export const zukhrufVersion = ownPackageJson.version;

/**
 * The version of the packages of the testrig repo, which releases all of them
 * at one: the pin that the NewestRelease step of zukhruf's pre-push hook moves.
 */
export const testrigVersion = ownPackageJson.devDependencies[
  '@testrig/postgres'
].replace(/^[~^]/, '');
