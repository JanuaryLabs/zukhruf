import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import { ESLint, type Linter } from 'eslint';

import { isRecord } from '../unknown-values.ts';
import { PackagePresets, type Scope } from './preset-blocks.ts';
import { type Setting, changedSetting } from './setting.ts';
import type { Weakening } from './weakenings.ts';

/** A scope of a preset of every file, and the label of the host's block that has it. */
export interface ScopedBlock extends Scope {
  readonly block: string;
}

/** The host block behind a weakening. */
export interface HostBlock {
  readonly label: string;
  /**
   * A block named `generated/…` declares an exception for code that a tool
   * writes and nobody edits, such as a kit's stock components.
   */
  readonly generated: boolean;
}

// An unnamed block is told by its files, as a reader finds it in the file.
function label(blocks: readonly Linter.Config[], index: number): string {
  const block = blocks[index];
  if (block?.name !== undefined) return `block ${index} "${block.name}"`;
  const files = (block?.files ?? []).flat();
  return files.length === 0
    ? `block ${index}`
    : `block ${index} (files: ${files.join(', ')})`;
}

function isConfig(value: unknown): value is Linter.Config {
  return isRecord(value);
}

/**
 * A config file of the host: its blocks as it exports them, and the ESLint
 * instances, built once, that give a file the preset's config and find the
 * block behind a weakening.
 */
export class HostConfig {
  readonly path: string;
  readonly #blocks: readonly Linter.Config[];
  readonly #presets: PackagePresets;
  readonly #preset: ESLint;
  readonly #withoutSettings = new Map<string, ESLint>();

  constructor(path: string, blocks: readonly Linter.Config[]) {
    this.path = path;
    this.#blocks = blocks;
    this.#presets = new PackagePresets(blocks);
    this.#preset = this.#instance(
      blocks.filter((block) => this.#presets.isPresetBlock(block)),
    );
  }

  #instance(blocks: Linter.Config[]): ESLint {
    return new ESLint({
      cwd: dirname(this.path),
      overrideConfigFile: true,
      baseConfig: blocks,
    });
  }

  /** The config that the package's own blocks of this file give `file`. */
  presetConfig(file: string): Promise<ESLint.CalculatedConfig | undefined> {
    return this.#preset.calculateConfigForFile(file);
  }

  /** Each preset of every file that a block of the host scopes. */
  scopes(): ScopedBlock[] {
    return this.#blocks.flatMap((block, index) => {
      const scope = this.#presets.scope(block);
      return scope === undefined
        ? []
        : [{ ...scope, block: label(this.#blocks, index) }];
    });
  }

  /**
   * The host block that gives `file` the weaker value: the last block that
   * sets it whose removal changes `file`'s config. `undefined` when no single
   * block does, as when two blocks set the same value.
   */
  async blockBehind(
    file: string,
    weakening: Weakening,
    host: ESLint.CalculatedConfig,
  ): Promise<HostBlock | undefined> {
    const setting = changedSetting(weakening);
    const indexes = this.#blocks
      .map((block, index) => ({ block, index }))
      .filter(
        ({ block }) =>
          !this.#presets.isPresetBlock(block) && setting.isSetBy(block),
      )
      .map(({ index }) => index)
      .toReversed();
    for (const index of indexes) {
      const config = await this.#without(index, setting).calculateConfigForFile(
        file,
      );
      if (!isDeepStrictEqual(setting.valueIn(config), setting.valueIn(host)))
        return {
          label: label(this.#blocks, index),
          generated:
            this.#blocks[index]?.name?.startsWith('generated/') === true,
        };
    }
    return undefined;
  }

  #without(index: number, setting: Setting): ESLint {
    const key = `${index}\0${setting.key}`;
    const known = this.#withoutSettings.get(key);
    if (known !== undefined) return known;
    const instance = this.#instance(
      this.#blocks.map((block, at) =>
        at === index ? setting.removedFrom(block) : block,
      ),
    );
    this.#withoutSettings.set(key, instance);
    return instance;
  }
}

/** The config file at `path`, imported as ESLint imports it. */
export async function loadHostConfig(path: string): Promise<HostConfig> {
  const module: unknown = await import(pathToFileURL(path).href);
  const exported: unknown = isRecord(module) ? await module['default'] : [];
  return new HostConfig(path, [exported].flat(Infinity).filter(isConfig));
}
