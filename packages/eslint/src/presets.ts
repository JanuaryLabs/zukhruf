/**
 * Where a preset applies (docs/adr/0021, step 5). A preset that applies
 * `everywhere` covers each file of its kind, and a host never scopes it. A
 * preset that applies `by-place` covers the place that the host gives it with
 * the block that extends it, such as the projects that run on Node.
 */
export type Applies = 'everywhere' | 'by-place';

/** The `meta.namespace` of each plugin of the package. */
export type Namespace =
  'zukhruf' | 'tests' | 'island' | 'manifest' | 'hermes' | 'modern-node';

/**
 * Where the one `recommended` preset of each plugin other than zukhruf
 * applies. Each concept of zukhruf says where its own preset applies, and the
 * concepts `tests` and `black-box-tests` turn on the rules of the plugin
 * `tests`, which has no preset.
 */
export const RECOMMENDED = {
  island: 'everywhere',
  manifest: 'everywhere',
  hermes: 'by-place',
  'modern-node': 'by-place',
} as const satisfies Record<Exclude<Namespace, 'zukhruf' | 'tests'>, Applies>;
