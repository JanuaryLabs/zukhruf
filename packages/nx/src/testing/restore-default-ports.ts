import type { Tree } from '@nx/devkit';
import { readJson } from '@nx/devkit';

import { hostPorts } from '../generators/host-port.ts';
import {
  appPortBefore,
  databasePortBefore,
  mcpPortBefore,
} from '../migrations/update-0-8-851/written-before-drawn-ports.ts';
import { changes } from './generator-tree.ts';

/**
 * Gives a workspace that today's generators wrote the ports of this machine of
 * 0.8.850, which every workspace of one name had, in each file that names one.
 * So two workspaces can be compared, and an older one has the ports of then.
 */
export function restoreDefaultPorts(tree: Tree): void {
  const { name = '' } = readJson<{ name?: string }>(tree, 'package.json');
  const apps = new Set<number>();
  const before = new Map(
    [...hostPorts(tree)].map(([drawn, owner]): [string, string] => {
      if (owner.startsWith('DATABASE_PORT '))
        return [String(drawn), String(databasePortBefore)];
      if (owner.startsWith('TELEMETRY_MCP_PORT '))
        return [String(drawn), String(mcpPortBefore(name))];
      // No release before the draw had it, so each workspace gets one number.
      if (owner.startsWith('TELEMETRY_UI_PORT '))
        return [String(drawn), '28123'];
      const port = appPortBefore(apps);
      apps.add(port);
      return [String(drawn), String(port)];
    }),
  );
  for (const [path, content] of changes(tree)) {
    const moved = content?.replaceAll(
      /\b2\d{4}\b/g,
      (port) => before.get(port) ?? port,
    );
    if (moved !== undefined && moved !== content) tree.write(path, moved);
  }
}
