import { projectManifestCheck } from '../manifest/project-manifest-check.ts';
import { testSupportFiles } from '../manifest/test-support.ts';
import { isRecord, stringsAt } from '../unknown-values.ts';

const strings = { type: 'array', items: { type: 'string' } } as const;
const flag = { type: 'boolean' } as const;

/**
 * The check of an island's manifest, with the config's options for Nx's
 * `dependency-checks`, and the project's test support added to their
 * `ignoredFiles` as `manifest/dependency-checks` adds it: the `testing/`
 * folders that the package does not publish and, in a private package, the
 * files of its `./testing` export. Which files those are depends on the linted
 * manifest and the project's folders, ignore files and tsconfigs, which a
 * config's file globs cannot see, so the rule reads them per manifest.
 */
export default projectManifestCheck(
  [
    {
      type: 'object',
      properties: {
        buildTargets: strings,
        ignoredDependencies: strings,
        ignoredFiles: strings,
        runtimeHelpers: strings,
        includeTransitiveDependencies: flag,
        checkMissingDependencies: flag,
        checkObsoleteDependencies: flag,
        checkVersionMismatches: flag,
      },
      additionalProperties: false,
    },
  ],
  (graph, project, given) => {
    const options = isRecord(given) ? given : {};
    const bundled = options['includeTransitiveDependencies'] === true;
    const buildTargets =
      'buildTargets' in options
        ? stringsAt(options, 'buildTargets')
        : ['build'];
    return {
      ...options,
      buildTargets,
      includeTransitiveDependencies: bundled,
      checkMissingDependencies: options['checkMissingDependencies'] !== false,
      checkVersionMismatches: options['checkVersionMismatches'] !== false,
      ignoredDependencies: stringsAt(options, 'ignoredDependencies'),
      ignoredFiles: [
        ...stringsAt(options, 'ignoredFiles'),
        ...testSupportFiles(graph, project, bundled, buildTargets),
      ],
    };
  },
);
