import { type Tree, joinPathFragments } from '@nx/devkit';

import {
  allowedHostsComment,
  allowedHostsTs,
} from '../../generators/auth/files.ts';
import { migrateBackends } from '../workspace.ts';

const commentBefore = `  // BETTER_AUTH_URL. better-auth refuses an empty allowedHosts, so
  // ALLOWED_ORIGINS names at least one origin.
`;

const hostsBefore = `    allowedHosts: allowedOrigins.map((origin) => new URL(origin).host),
`;

/** The hosts of ALLOWED_ORIGINS and no other, in any layout and with any name of the parameter. */
const hostsOfOriginsAlone =
  /^[ \t]*allowedHosts:\s*allowedOrigins\s*\.map\(\s*\(?(\w+)\)?\s*=>\s*new URL\(\1\)\.host,?\s*\)\s*[,}]/m;

/**
 * #11684, ADR 0014: better-auth refuses an empty allowedHosts, so a backend
 * with an empty ALLOWED_ORIGINS stopped at its start. The list of startup.ts
 * now has the host of BETTER_AUTH_URL first.
 */
export default async function allowHostOfAuthServer(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  return migrateBackends(tree, 'allow-host-of-auth-server', (root) => {
    const path = joinPathFragments(root, 'src/startup.ts');
    const startup = tree.read(path, 'utf-8') ?? '';
    if (startup.includes(hostsBefore)) {
      tree.write(
        path,
        startup
          .replace(hostsBefore, () => allowedHostsTs)
          .replace(commentBefore, () => allowedHostsComment),
      );
      return [];
    }
    if (!hostsOfOriginsAlone.test(startup)) return [];
    return [
      `${path} gives better-auth only the hosts of ALLOWED_ORIGINS, and the server stops at its start when that is empty, so replace its allowedHosts with\n${allowedHostsTs.trimEnd()}`,
    ];
  });
}
