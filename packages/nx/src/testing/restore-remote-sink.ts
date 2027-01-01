import { type Tree, joinPathFragments, updateJson } from '@nx/devkit';

import { appDirectory } from '../generators/app-directory.ts';
import { loggingTsWithRemoteSink } from '../migrations/send-logs-through-opentelemetry/written-before-opentelemetry-logs.ts';
import { nodeAppRoots } from '../migrations/workspace.ts';
import { generatedFile } from './generator-tree.ts';

/**
 * Brings each backend that today's node-app wrote back to the one before
 * #12174, whose logs left through a RemoteSink. A logging.ts that is older
 * already stays.
 */
export function restoreRemoteSink(tree: Tree): void {
  for (const root of nodeAppRoots(tree)) {
    const path = joinPathFragments(root, 'src/logging.ts');
    if (!generatedFile(tree, path).includes('sendEventsToOpenTelemetry'))
      continue;
    tree.write(path, loggingTsWithRemoteSink(appDirectory(root).name));
    updateJson(
      tree,
      joinPathFragments(root, 'package.json'),
      (manifest: { dependencies: Record<string, string> }) => {
        delete manifest.dependencies['@opentelemetry/exporter-logs-otlp-http'];
        delete manifest.dependencies['@opentelemetry/resources'];
        delete manifest.dependencies['@opentelemetry/sdk-logs'];
        return manifest;
      },
    );
  }
}
