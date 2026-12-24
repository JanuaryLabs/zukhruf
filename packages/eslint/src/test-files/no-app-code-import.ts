import { dirname, join, resolve, sep } from 'node:path';

import type { Rule } from 'eslint';

import { scopedRule } from '../authoring/scoped-rule.ts';
import { projectOf } from '../workspace/project-manifest.ts';
import { inTestingFolder, isServerTest } from './server-test.ts';

const RELATIVE_IMPORT = String.raw`:matches(ImportDeclaration, ExportNamedDeclaration, ExportAllDeclaration, ImportExpression)[source.value=/^\.\.?([\/]|$)/]`;

/** The `test` folder of the project when it holds `filename`. */
function enclosingTestFolder(filename: string): string | undefined {
  const project = projectOf(filename);
  if (project === undefined) return undefined;
  const folder = join(project.root, 'test');
  return filename.startsWith(folder + sep) ? folder : undefined;
}

export default scopedRule(
  {
    meta: {
      type: 'problem',
      docs: {
        description: "Disallow an import of the app's code in a black-box test",
      },
      schema: [],
      messages: {
        appCode:
          "A black-box test uses the app only from outside, and this import takes the app's own code. Use the harness, which is in the test's own test/ folder or in testing/, and assert on what the app answers.",
      },
    },
    create(context) {
      const filename = context.physicalFilename;
      const testFolder = enclosingTestFolder(filename);
      const isHarness = (path: string) =>
        inTestingFolder(path) ||
        (testFolder !== undefined &&
          (path === testFolder || path.startsWith(testFolder + sep)));
      return {
        [RELATIVE_IMPORT](node: Rule.Node) {
          if (
            'source' in node &&
            node.source?.type === 'Literal' &&
            !isHarness(resolve(dirname(filename), String(node.source.value)))
          ) {
            context.report({ node, messageId: 'appCode' });
          }
        },
      };
    },
  },
  isServerTest,
);
