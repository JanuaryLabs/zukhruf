import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import type { Rule } from 'eslint';

import { isType } from '../authoring/ast.ts';
import { objectProperties } from '../authoring/json-ast.ts';
import { type Project, projectOf } from '../workspace/project-manifest.ts';

const TAG = 'type:dataset';

/** A name of a dataset project: `dataset`, or a name that ends in `-dataset`; `datasets` is a library of datasets. */
const DATASET_NAME = /(?:^|-)dataset$/;

/** The `name` of the linted manifest: the project name of a project.json, the package name of a package.json. */
function manifestName(manifest: Rule.Node): string | undefined {
  const own = new Map(objectProperties(manifest)).get('name')?.['value'];
  const value = isType(own, 'JSONLiteral') ? own['value'] : undefined;
  return typeof value === 'string' ? value : undefined;
}

/** The project's name that marks it as a dataset: its package name without the scope, its project name or its folder. */
function datasetName(project: Project, manifest: Rule.Node) {
  return [
    project.name?.split('/').at(-1),
    manifestName(manifest),
    basename(project.root),
  ].find((name) => name !== undefined && DATASET_NAME.test(name));
}

/**
 * A project named as a dataset carries the Nx tag `type:dataset`, because the
 * dataset target of @zukhruf/nx checks the Hugging Face card of each project
 * with that tag (#9426). Without the tag the card is never checked. The rule
 * runs on the project.json, or on the package.json when the folder has no
 * project.json, so a project is reported once.
 */
const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require a project named as a dataset to carry the Nx tag type:dataset',
    },
    schema: [],
    messages: {
      untagged:
        'Project "{{project}}" is named as a dataset ("{{name}}") but has no type:dataset tag. Add "type:dataset" to its tags: the dataset target of @zukhruf/nx checks the Hugging Face card of each project with that tag (#9426). A warning until the dataset repos are tagged (ADR 0025).',
    },
  },
  create(context) {
    const filename = context.physicalFilename;
    const project = projectOf(filename);
    if (project?.root !== dirname(filename)) return {};
    // A folder with a project.json reports there, so a project reports once.
    if (
      basename(filename) === 'package.json' &&
      existsSync(join(project.root, 'project.json'))
    )
      return {};
    if (project.tags.includes(TAG)) return {};
    return {
      'JSONExpressionStatement > JSONObjectExpression'(manifest: Rule.Node) {
        if (!isType(manifest, 'JSONObjectExpression')) return;
        const marked = datasetName(project, manifest);
        if (marked === undefined) return;
        // Nx names a project by its project.json, then its package.json, then its folder.
        const name =
          manifestName(manifest) ?? project.name ?? basename(project.root);
        context.report({
          node: manifest,
          messageId: 'untagged',
          data: { project: name, name: marked },
        });
      },
    };
  },
};

export default rule;
