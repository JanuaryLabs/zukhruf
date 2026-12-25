import nx from '@nx/eslint-plugin';
import type { Rule } from 'eslint';

import { ruleOf } from '../authoring/rule-module.ts';
import { contextWithOptions } from '../authoring/rule-options.ts';
import { testSupportFiles } from '../manifest/test-support.ts';
import { withInstalledVersions } from '../nx-policy/installed-versions.ts';
import { isRecord, stringsAt } from '../unknown-values.ts';
import {
  cachedProjectGraph,
  projectNodeAt,
} from '../workspace/cached-project-graph.ts';
import { projectOf } from '../workspace/project-manifest.ts';

const nxDependencyChecks = withInstalledVersions(
  ruleOf(nx, 'dependency-checks'),
);

/**
 * Nx's `dependency-checks` with the config's options, and the project's test
 * support added to their `ignoredFiles` as `manifest/dependency-checks` adds
 * it: the `testing/` folders that the package does not publish and, in a
 * private package, the files of its `./testing` export. Which files those are
 * depends on the linted manifest and the project's folders, ignore files and
 * tsconfigs, which a config's file globs cannot see, so the rule reads them
 * per manifest.
 */
const rule: Rule.RuleModule = {
  ...nxDependencyChecks,
  create(context) {
    const project = projectOf(context.physicalFilename);
    // Nx's rule checks nothing without the graph or a project in it.
    const graph = cachedProjectGraph();
    const node = project && graph && projectNodeAt(graph, project.root);
    if (!graph || !node) return {};
    const options: unknown = context.options[0];
    const testSupport = testSupportFiles(
      graph,
      node,
      isRecord(options) && options['includeTransitiveDependencies'] === true,
      isRecord(options) && 'buildTargets' in options
        ? stringsAt(options, 'buildTargets')
        : undefined,
    );
    return nxDependencyChecks.create(
      contextWithOptions(context, [
        {
          ...(isRecord(options) ? options : {}),
          ignoredFiles: [...stringsAt(options, 'ignoredFiles'), ...testSupport],
        },
      ]),
    );
  },
};

export default rule;
