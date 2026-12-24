/**
 * The committed stub of the generated client. \`sdk-it generate\` (0.53.43,
 * project mode) keeps an existing package.json and assigns only its own
 * fields into it: name, version 0.0.1, type, main, module, types,
 * \`publishConfig.access\`, the two \`exports\` entries, and the dependencies
 * fast-content-type-parse ^4.0.1 and zod ^4.6.7. A stub with each of those
 * values, and the \`nx\` block that sdk-it never touches, is written back
 * unchanged. With the stub committed,
 * \`npm ci\` links the client on a fresh clone before the first \`sdk\` run, and
 * the client is an Nx library whose \`sdk\` target is its build: consumers reach
 * it through the \`^sdk\` target default. sdk-it reads the api's types, and
 * through them the generated code of the api's dependencies (the Prisma
 * client), but the client imports neither, so the implicit dependency on the
 * api is the edge: \`nx affected\` reaches the client and its consumers, and
 * \`^build-deps\` runs the api's dependency builds, with their generators,
 * before sdk-it. Their \`.ts\` outputs are in the hash. The edge brings no npm
 * package into a consumer manifest: an implicit dependency is order, never an
 * import (\`manifest/dependency-checks\` of @zukhruf/eslint, its ADR 0005).
 */
export function clientManifest(name: string, apiProjectName: string): string {
  const manifest = {
    name,
    version: '0.0.1',
    private: true,
    type: 'module',
    main: './dist/index.js',
    module: './dist/index.js',
    types: './dist/index.d.ts',
    publishConfig: { access: 'public' },
    exports: {
      './package.json': './package.json',
      '.': {
        types: './dist/index.d.ts',
        import: './dist/index.js',
        default: './dist/index.js',
      },
    },
    dependencies: { 'fast-content-type-parse': '^4.0.1', zod: '^4.6.7' },
    nx: {
      projectType: 'library',
      implicitDependencies: [apiProjectName],
      targets: {
        sdk: {
          // Config discovery walks up from cwd to the api's sdk-it.config.ts.
          command: 'sdk-it generate',
          options: {
            cwd: '{projectRoot}',
            env: { NODE_ENV: 'production' },
          },
          cache: true,
          dependsOn: ['^build-deps'],
          inputs: [
            '^production',
            { dependentTasksOutputFiles: '**/*.ts', transitive: true },
            '{workspaceRoot}/package-lock.json',
            '{projectRoot}/package.json',
          ],
          outputs: [
            '{projectRoot}/src',
            '{projectRoot}/dist',
            '{projectRoot}/.project-hash',
          ],
        },
      },
    },
  };
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

/**
 * A placeholder for the TypeScript sync of Nx and \`tsc --build\`: a consumer
 * gets a project reference to the client, but its types resolve through the
 * package.json exports (dist/index.d.ts). sdk-it keeps an existing
 * tsconfig.json (its own sets noEmit, which \`tsc --build\` refuses) and
 * compiles the client with its own program.
 */
export function clientTsconfig(rootOffset: string): string {
  const tsconfig = {
    extends: `../${rootOffset}tsconfig.base.json`,
    compilerOptions: {
      outDir: 'out-tsc',
      tsBuildInfoFile: 'out-tsc/tsconfig.tsbuildinfo',
    },
    files: [],
    include: [],
  };
  return `${JSON.stringify(tsconfig, null, 2)}\n`;
}
