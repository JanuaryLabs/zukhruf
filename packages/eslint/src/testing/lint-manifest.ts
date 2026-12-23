import { fixtureWorkspace } from './fixture-workspace.ts';
import { type Finding, fixtureConfig, lint } from './run-eslint.ts';

/** The workspace around the linted manifest. */
export interface ManifestWorkspace {
  /** The fields of the root package.json `fx`; a private root by default. */
  readonly root?: Record<string, unknown>;
  /** The file to lint; `libs/greet/package.json` by default. */
  readonly file?: 'package.json' | 'libs/greet/package.json';
}

/**
 * Lints a manifest of an Nx workspace with `manifest/recommended` and returns
 * its findings. `greet` is `libs/greet/package.json`: the fields of
 * `@fx/greet` 0.0.0, or the exact text of the file.
 */
export async function lintManifest(
  greet: Record<string, unknown> | string,
  {
    root = { private: true },
    file = 'libs/greet/package.json',
  }: ManifestWorkspace = {},
): Promise<Finding[]> {
  await using workspace = await fixtureWorkspace({
    'nx.json': '{}',
    'package.json': JSON.stringify({ name: 'fx', ...root }),
    'eslint.config.mjs': fixtureConfig(`{
      plugins: { manifest },
      extends: ['manifest/recommended'],
    }`),
    'libs/greet/package.json':
      typeof greet === 'string'
        ? greet
        : JSON.stringify({ name: '@fx/greet', version: '0.0.0', ...greet }),
  });
  return await lint(workspace.root, [file]);
}
