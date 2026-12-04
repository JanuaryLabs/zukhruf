import { type Tree, readJson, writeJson } from '@nx/devkit';

interface ClaudeSettings {
  env?: Record<string, string>;
  permissions?: { allow?: string[] };
}

const settingsPath = '.claude/settings.json';
const allow = ['Bash(git commit:*)', 'Bash(git push:*)'];

/**
 * The push switch of the repo (ADR 0029): Claude Code may commit and push
 * without asking, in a shared checkout. Merges `SHARED_CHECKOUT=1` and the
 * commit and push permissions into `.claude/settings.json`, keeps every other
 * key, and writes nothing when they are there.
 */
export function allowAgentsToPush(tree: Tree): void {
  const settings: ClaudeSettings = tree.exists(settingsPath)
    ? readJson<ClaudeSettings>(tree, settingsPath)
    : {};
  const allowed = settings.permissions?.allow ?? [];
  const missing = allow.filter((rule) => !allowed.includes(rule));
  if (settings.env?.['SHARED_CHECKOUT'] === '1' && missing.length === 0) {
    return;
  }
  writeJson(tree, settingsPath, {
    ...settings,
    env: { ...settings.env, SHARED_CHECKOUT: '1' },
    permissions: { ...settings.permissions, allow: [...allowed, ...missing] },
  });
}
