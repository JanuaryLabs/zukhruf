/**
 * The compiler options a Node library needs on top of the base. The base of
 * `init` is for bundled apps: it resolves like a bundler and emits only
 * declarations. A library is run by Node from its `dist`, so tsc emits its
 * JavaScript, resolves as Node does, and rewrites each `.ts` import to `.js`.
 * @nx/js writes `nodenext` into a library's own tsconfig the same way
 * (`library.js`, `getCompilerOptions`), so a repo can mix bundled apps and
 * libraries (ADR 0028).
 */
export const nodeLibraryOptions = {
  module: 'NodeNext',
  moduleResolution: 'NodeNext',
  emitDeclarationOnly: false,
  rewriteRelativeImportExtensions: true,
  // A helper import would need tslib in the package's dependencies.
  importHelpers: false,
  types: ['node'],
} as const;

type CompilerOptions = Record<string, unknown>;

function same(base: unknown, wanted: unknown): boolean {
  if (typeof base === 'string' && typeof wanted === 'string') {
    return base.toLowerCase() === wanted.toLowerCase();
  }
  return JSON.stringify(base) === JSON.stringify(wanted);
}

/**
 * The options of {@link nodeLibraryOptions} that the base does not already
 * set to the same value. `module: NodeNext` implies its resolution, so a base
 * with `module: NodeNext` and no `moduleResolution` needs neither.
 */
export function overridesOf(base: CompilerOptions): CompilerOptions {
  const overrides: CompilerOptions = {};
  for (const [key, wanted] of Object.entries(nodeLibraryOptions)) {
    const current =
      key === 'moduleResolution' &&
      base.moduleResolution === undefined &&
      same(base.module, 'NodeNext')
        ? 'NodeNext'
        : key === 'emitDeclarationOnly'
          ? (base.emitDeclarationOnly ?? false)
          : key === 'importHelpers'
            ? (base.importHelpers ?? false)
            : base[key];
    if (!same(current, wanted)) {
      overrides[key] = wanted;
    }
  }
  return overrides;
}

/**
 * The library's own lint config. The root config of `init` applies Modern Node
 * to config files only, because a browser bundle must stay out of it, and
 * each project that runs on Node spreads `modernNodeRecommended` itself, as
 * node-app and prisma do. A library runs on Node (ADR 0028). The
 * add-library-eslint-config migration writes the same file.
 */
export function eslintConfig(rootOffset: string): string {
  return `import baseConfig, { modernNodeRecommended } from '${rootOffset}eslint.config.mjs';

export default [...baseConfig, ...modernNodeRecommended];
`;
}

export function rootTsconfig(rootOffset: string) {
  return {
    extends: `${rootOffset}tsconfig.base.json`,
    files: [],
    include: [],
    references: [
      { path: './tsconfig.lib.json' },
      { path: './tsconfig.spec.json' },
    ],
  };
}

export function libraryTsconfig(
  rootOffset: string,
  overrides: CompilerOptions,
) {
  return {
    extends: `${rootOffset}tsconfig.base.json`,
    compilerOptions: {
      ...overrides,
      rootDir: 'src',
      outDir: 'dist',
      tsBuildInfoFile: 'dist/tsconfig.lib.tsbuildinfo',
    },
    include: ['src/**/*.ts'],
    exclude: ['src/**/*.test.ts', 'src/testing/**'],
  };
}

/** The tests type check against the library and emit declarations only, as in zukhruf's packages. */
export function specTsconfig(rootOffset: string, overrides: CompilerOptions) {
  return {
    extends: `${rootOffset}tsconfig.base.json`,
    compilerOptions: {
      ...overrides,
      rootDir: 'src',
      outDir: 'dist/spec',
      emitDeclarationOnly: true,
      rewriteRelativeImportExtensions: false,
      tsBuildInfoFile: 'dist/spec/tsconfig.spec.tsbuildinfo',
    },
    include: ['src/**/*.test.ts', 'src/testing/**/*.ts'],
    references: [{ path: './tsconfig.lib.json' }],
  };
}
