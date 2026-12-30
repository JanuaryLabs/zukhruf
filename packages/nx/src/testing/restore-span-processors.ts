import { type Tree, joinPathFragments, updateJson } from '@nx/devkit';

import { instrumentationTsWithSdkProcessors } from '../migrations/remove-error-text-from-spans/written-before-error-text-removal.ts';
import { nodeAppRoots } from '../migrations/workspace.ts';
import { generatedFile } from './generator-tree.ts';
import { restoreProtocolChoice } from './restore-protocol-choice.ts';

/**
 * Brings each backend that today's node-app wrote back to the one before
 * #11901, whose spans held the text of errors. A backend with no list of span
 * processors stays.
 */
export function restoreSpanProcessors(tree: Tree): void {
  restoreProtocolChoice(tree);
  for (const root of nodeAppRoots(tree)) {
    const path = joinPathFragments(root, 'src/instrumentation.ts');
    if (!generatedFile(tree, path).includes('spanProcessors')) continue;
    tree.write(path, instrumentationTsWithSdkProcessors);
    updateJson(
      tree,
      joinPathFragments(root, 'package.json'),
      (manifest: { dependencies: Record<string, string> }) => {
        delete manifest.dependencies['@opentelemetry/exporter-trace-otlp-http'];
        delete manifest.dependencies[
          '@opentelemetry/exporter-trace-otlp-proto'
        ];
        delete manifest.dependencies['@opentelemetry/sdk-trace'];
        return manifest;
      },
    );
  }
}
