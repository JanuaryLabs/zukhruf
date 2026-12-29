import type { Tree } from '@nx/devkit';
import { isMap, parseDocument } from 'yaml';

import { composePath } from '../generators/compose.ts';
import { collectorEntryWithUnset } from '../migrations/require-otlp-endpoint/written-before-required-endpoint.ts';
import { collectorEntryBefore } from '../migrations/update-0-8-844/written-before-telemetry.ts';
import { generatedFile } from './generator-tree.ts';
import { replaceIn } from './replace-in.ts';
import { restoreDefaultPorts } from './restore-default-ports.ts';
import { restoreOptionalEndpoint } from './restore-optional-endpoint.ts';
import { restoreTerminus } from './restore-terminus.ts';

const services = [
  'telemetry-clickhouse',
  'telemetry-collector',
  'telemetry-mcp',
];

/**
 * Brings a workspace whose one backend, `apps/backend`, today's node-app wrote
 * back to the one of 0.8.843, which had no local telemetry.
 */
export function removeTelemetry(tree: Tree): void {
  restoreDefaultPorts(tree);
  restoreTerminus(tree);
  restoreOptionalEndpoint(tree);
  const document = parseDocument(generatedFile(tree, composePath));
  for (const service of services) {
    document.deleteIn(['services', service]);
    document.deleteIn(['services', 'backend', 'depends_on', service]);
  }
  document.deleteIn(['volumes', 'telemetry-clickhouse']);
  document.deleteIn(['configs']);
  for (const path of [['services', 'backend', 'depends_on'], ['volumes']]) {
    const map = document.getIn(path);
    if (isMap(map) && map.items.length === 0) document.deleteIn(path);
  }
  tree.write(composePath, document.toString({ lineWidth: 0 }));

  for (const path of ['.env.example', '.env'])
    tree.write(
      path,
      generatedFile(tree, path)
        .replace(/^(COMPOSE_PROFILES=.*),telemetry\b/m, '$1')
        .replace(/^TELEMETRY_(?:MCP|UI)_PORT=.*\n/gm, ''),
    );
  removeCollector(tree);
}

/** The part of `removeTelemetry` that is outside compose.yml and the root env files. */
export function removeCollector(tree: Tree): void {
  for (const file of ['.env.example', '.env'])
    replaceIn(tree, file, [[collectorEntryWithUnset, collectorEntryBefore]]);
  tree.delete('.mcp.json');
}
