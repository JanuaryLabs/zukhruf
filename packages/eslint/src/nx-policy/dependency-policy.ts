import { CONFIG_FILES, IMAGES, TESTS } from '../files.ts';

export interface DependencyPolicyOptions {
  includeTransitiveDependencies?: boolean;
  checkMissingDependencies?: boolean;
  checkObsoleteDependencies?: boolean;
  checkVersionMismatches?: boolean;
  buildTargets?: string[];
}

/**
 * The files a build tool runs at build time: what they import runs there too,
 * unless shipped code imports it as well (`manifest/dependency-checks` follows
 * their imports).
 */
export const BUILD_TIME = [
  ...CONFIG_FILES.map((glob) => `{projectRoot}/${glob}`),
  // A build script at the root writes what ships and is not part of it, as a
  // config is; a build.ts under src/ (git-hooks' Build step) ships.
  '{projectRoot}/build.{js,cjs,mjs,ts,mts,cts}',
];

// Test and build-tool files never ship, so their imports are not dependencies.
export const NEVER_SHIPPED = [
  ...TESTS.map((glob) => `{projectRoot}/${glob}`),
  '{projectRoot}/**/{tests,test,e2e,__tests__,__mocks__}/**',
  '{projectRoot}/**/test-setup.{ts,tsx,mts,cts}',
  ...BUILD_TIME,
  // An image's build context runs in the image, which installs what it
  // imports from the context's own manifest, never as the package's code: the
  // package may copy it into its build to build the image from, as a file.
  ...IMAGES.map((glob) => `{projectRoot}/${glob}`),
];

/**
 * Options for `@nx/dependency-checks`: a package declares every package its
 * shipped code imports, and only its direct imports. Obsolete dependencies are
 * not checked: the check sees static imports only, so it would flag a package
 * loaded through a dynamic import(), a CSS `@source` or a CLI.
 *
 * The policy is complete: setting the rule with only some of its options would
 * let the rule's own defaults fill in the rest — obsolete-dependency checks on,
 * test files counted as shipped — which is how per-project configs silently
 * lost the policy. It takes no files or dependencies of a host to ignore: a
 * file that never ships is a concept of the package, and a dependency that a
 * manifest leaves out is an exception (ADR 0021).
 */
export function dependencyPolicy({
  includeTransitiveDependencies = false,
  checkMissingDependencies = true,
  checkObsoleteDependencies = false,
  checkVersionMismatches = true,
  buildTargets,
}: DependencyPolicyOptions = {}) {
  return {
    includeTransitiveDependencies,
    checkMissingDependencies,
    checkObsoleteDependencies,
    checkVersionMismatches,
    // Left out, Nx's own default applies: the `build` target.
    ...(buildTargets === undefined ? {} : { buildTargets }),
    ignoredFiles: [...NEVER_SHIPPED],
  };
}
