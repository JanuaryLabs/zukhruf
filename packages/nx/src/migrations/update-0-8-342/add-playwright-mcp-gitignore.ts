import type { Tree } from '@nx/devkit';

import { addLines } from '../../generators/add-lines.ts';
import { agentToolsGitignore } from '../../generators/init/files.ts';
import { ranInit } from '../workspace.ts';

/**
 * #4767: a repo whose nx.json init wrote ignores `.playwright-mcp/`, where
 * Playwright MCP writes its snapshots, as the .gitignore of init does now.
 */
export default function addPlaywrightMcpGitignore(tree: Tree): void {
  if (!ranInit(tree)) return;
  addLines(tree, '.gitignore', agentToolsGitignore);
}
