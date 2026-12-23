import type { ESLint, Linter } from 'eslint';

import manifest from '../../package.json' with { type: 'json' };
import { concepts } from '../plugin.ts';
import { type Applies, RECOMMENDED } from '../presets.ts';
import { isRecord } from '../unknown-values.ts';

// Where each preset applies, by `<namespace>/<config>`. A host says where a
// preset applies `by-place`, but never where one applies `everywhere`
// (docs/adr/0021, step 5).
const APPLIES: ReadonlyMap<string, Applies> = new Map([
  ...concepts.map(({ name, applies }) => [`zukhruf/${name}`, applies] as const),
  ...Object.entries(RECOMMENDED).map(
    ([namespace, applies]) => [`${namespace}/recommended`, applies] as const,
  ),
]);

/** A block of a config of the package, as the package ships it. */
interface ShippedBlock {
  /** `<namespace>/<config>`, such as `zukhruf/base`. */
  readonly preset: string;
  readonly block: Linter.Config;
}

/** A preset of every file that a host block scopes with its own globs (docs/adr/0021, step 5). */
export interface Scope {
  readonly preset: string;
  readonly globs: readonly string[];
}

type OwnPlugin = ESLint.Plugin & {
  readonly meta: { readonly namespace: string };
};

// A plugin of the package names the package, or one of its subpaths, in its
// `meta.name`.
function isOwnPlugin(plugin: ESLint.Plugin): plugin is OwnPlugin {
  const name = plugin.meta?.name;
  return (
    plugin.meta?.namespace !== undefined &&
    (name === manifest.name || name?.startsWith(`${manifest.name}/`) === true)
  );
}

function isConfig(value: unknown): value is Linter.Config {
  return isRecord(value);
}

function segments(block: Linter.Config): string[] {
  return (block.name ?? '').split('>').map((segment) => segment.trim());
}

// The globs of `kept` that `shipped` does not have: ESLint joins the globs of
// the block that extends a preset to each block of the preset.
function added(
  kept: readonly (string | string[])[] | undefined,
  shipped: readonly (string | string[])[] | undefined,
): string[] {
  const own = new Set((shipped ?? []).flat());
  return (kept ?? []).flat().filter((glob) => !own.has(glob));
}

/**
 * The package's own blocks in a host's config, found through the plugins of
 * the package that the config registers. A preset block keeps its name, with
 * the namespace of its plugin, in each way a host references it:
 * `UserConfig[2] > zukhruf/base[4]` from a string in `extends`,
 * `UserConfig[0] > zukhruf/base/ignores` from an object in `extends`,
 * `zukhruf/base/ignores` from a spread (docs/adr/0021, step 1).
 */
export class PackagePresets {
  readonly #namespaces: ReadonlySet<string>;
  readonly #shipped = new Map<string, ShippedBlock>();

  constructor(blocks: readonly Linter.Config[]) {
    const plugins = new Map<string, OwnPlugin>();
    for (const block of blocks) {
      for (const [key, plugin] of Object.entries(block.plugins ?? {})) {
        if (isOwnPlugin(plugin)) plugins.set(key, plugin);
      }
    }
    // Only a plugin with configs names blocks: the blocks of the plugin `tests`
    // are zukhruf/tests, so a host block named tests/… is the host's.
    this.#namespaces = new Set(
      [...plugins.values()]
        .filter(({ configs }) => configs !== undefined)
        .map(({ meta }) => meta.namespace),
    );
    for (const [key, plugin] of plugins) {
      for (const [config, value] of Object.entries(plugin.configs ?? {})) {
        this.#addShipped(
          key,
          `${plugin.meta.namespace}/${config}`,
          config,
          value,
        );
      }
    }
  }

  // The name ESLint gives a block of a config named by a string in `extends`
  // is `<key>/<config>`, with `[<index>]` when the config is an array.
  #addShipped(key: string, preset: string, config: string, value: unknown) {
    const blocks = Array.isArray(value) ? value : [value];
    for (const [index, block] of blocks.entries()) {
      if (!isConfig(block)) continue;
      const shipped = { preset, block };
      const extended = Array.isArray(value)
        ? `${key}/${config}[${index}]`
        : `${key}/${config}`;
      this.#shipped.set(extended, shipped);
      if (block.name !== undefined) this.#shipped.set(block.name, shipped);
    }
  }

  /** Whether `block` is one of the package's own, by a segment of its name. */
  isPresetBlock(block: Linter.Config): boolean {
    return segments(block).some((segment) =>
      [...this.#namespaces].some((namespace) =>
        segment.startsWith(`${namespace}/`),
      ),
    );
  }

  /**
   * The preset of every file and the globs that the host joined to `block`,
   * a block of that preset: each glob of `block` that the package's own block
   * of the same name does not have.
   */
  scope(block: Linter.Config): Scope | undefined {
    const shipped = segments(block)
      .map((segment) => this.#shipped.get(segment))
      .find((found) => found !== undefined);
    if (shipped === undefined || APPLIES.get(shipped.preset) !== 'everywhere')
      return undefined;
    const globs = [
      ...new Set([
        ...added(block.files, shipped.block.files),
        ...added(block.ignores, shipped.block.ignores),
      ]),
    ];
    return globs.length === 0 ? undefined : { preset: shipped.preset, globs };
  }
}
