import { type Tree, joinPathFragments } from '@nx/devkit';

import { recordShapeTs } from '../require-otlp-endpoint/written-before-required-endpoint.ts';
import { migrateBackends } from '../workspace.ts';

const shapeBefore = `          // evlog 3 changes both defaults, and with them the stored logs.
          recordShape: 'json',
          semanticConventions: false,
`;

/**
 * #11698: the logs of a backend leave in the record shape of evlog 3, in which
 * the body is a summary and each field of the event is an attribute.
 */
export default async function sendCompactLogs(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  return migrateBackends(tree, 'send-compact-logs', (root) => {
    const path = joinPathFragments(root, 'src/logging.ts');
    const logging = tree.read(path, 'utf-8') ?? '';
    if (logging.includes(shapeBefore)) {
      tree.write(
        path,
        logging.replace(shapeBefore, () => recordShapeTs),
      );
      return [];
    }
    if (!/\bcreateOTLPDrain\(/.test(logging) || isCompact(logging)) return [];
    return [
      `${path} lost the lines node-app wrote for the record shape of the logs, so it stays. By hand: give createOTLPDrain recordShape: 'compact' and semanticConventions: true, and read LogAttributes in each query of yours that reads Body, which is then only a summary`,
    ];
  });
}

const isCompact = (logging: string): boolean =>
  /\brecordShape:\s*['"]compact['"]/.test(logging) &&
  /\bsemanticConventions:\s*true\b/.test(logging);
