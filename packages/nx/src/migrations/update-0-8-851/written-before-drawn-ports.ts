import { hash } from 'node:crypto';

/** The port that prisma gave the database of a new workspace up to 0.8.850. */
export const databasePortBefore = 5432;

/** The port that node-app gave a new app up to 0.8.850: the first from 3000 that no other service of the workspace had. */
export function appPortBefore(taken: ReadonlySet<number>): number {
  let port = 3000;
  while (taken.has(port)) port += 1;
  return port;
}

/** The port that node-app gave the MCP server of the telemetry up to 0.8.850, from the name of the root package. */
export function mcpPortBefore(rootName: string): number {
  return (
    28_500 + (Number.parseInt(hash('sha256', rootName).slice(0, 8), 16) % 1000)
  );
}
