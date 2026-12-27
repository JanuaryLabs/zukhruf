import type { Tree } from '@nx/devkit';

const blank = String.raw`[^\S\r\n]`;

/** The source of a RegExp for the start of a line of the key, up to its `=` or `:`, in each form that Docker Compose reads. */
export function entryStart(key: string): string {
  return `^${blank}*(?:export${blank}+)?${key}${blank}*[=:]`;
}

/**
 * Adds `KEY=value` to an env file that has no line for the key. A line that is
 * there keeps its value. A missing file gets the one line. The prisma and auth
 * generators and the migrations use it (ADR 0014 decision 12, ADR 0017).
 */
export function addEnvEntry(
  tree: Tree,
  path: string,
  key: string,
  value: string,
): void {
  const content = tree.read(path, 'utf-8') ?? '';
  if (new RegExp(entryStart(key), 'm').test(content)) return;
  const separator = content === '' || content.endsWith('\n') ? '' : '\n';
  tree.write(path, `${content}${separator}${key}=${value}\n`);
}
