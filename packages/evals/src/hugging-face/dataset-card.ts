import { type Document, isMap, parseDocument } from 'yaml';

import { isJsonObject } from '../json/is-json-object.ts';

// A split name of Hugging Face datasets (datasets/naming.py:29): no dash.
const SPLIT = /^\w+(?:\.\w+)*$/;

/** The paths of each split of one config, as datasets' `sanitize_patterns` gives them (data_files.py:123-161). */
export type DataFiles = ReadonlyMap<string, readonly string[]>;

/**
 * The `README.md` of a Hugging Face dataset repository: the YAML front matter
 * between its first two `---` lines, whose `configs` name the data files of
 * each split of each config (datasets 5.2.0,
 * docs/source/repository_structure.mdx:40-91), and the text after it. The
 * types of a config's columns are the parquet schema of its files, which
 * datasets reads when the card declares no `dataset_info` (ranking ADR 0023).
 */
export class DatasetCard {
  readonly #name: string;
  readonly #front: Document;
  readonly #body: string;
  readonly #configs: readonly unknown[];

  private constructor(
    name: string,
    front: Document,
    body: string,
    configs: readonly unknown[],
  ) {
    this.#name = name;
    this.#front = front;
    this.#body = body;
    this.#configs = configs;
  }

  /**
   * The card in the text of a `README.md`. The card of a repository with no
   * `README.md` yet is `parse(name, '---\n---\n')`: no config and no text.
   */
  static parse(name: string, text: string): DatasetCard {
    const lines = text.split('\n');
    const end = lines.findIndex(
      (line, index) => index > 0 && line.trimEnd() === '---',
    );
    if (lines[0]?.trimEnd() !== '---' || end === -1)
      throw new SyntaxError(
        `${name} has no YAML front matter between two --- lines, so it names no configs`,
      );
    const front = parseDocument(lines.slice(1, end).join('\n'));
    const [error] = front.errors;
    if (error !== undefined)
      throw new SyntaxError(
        `The front matter of ${name} is not YAML: ${error.message}`,
        { cause: error },
      );
    const data: unknown = front.toJS();
    if (data !== null && !isJsonObject(data))
      throw new TypeError(
        `The front matter of ${name} is a YAML mapping, not ${JSON.stringify(data)}`,
      );
    const configs = data?.['configs'] ?? [];
    if (!Array.isArray(configs))
      throw new TypeError(
        `The configs of ${name} are a list, not ${JSON.stringify(configs)}`,
      );
    return new DatasetCard(
      name,
      front,
      lines.slice(end + 1).join('\n'),
      configs,
    );
  }

  /** The names of the configs, in their order. */
  names(): string[] {
    return this.#configs.map((config) => this.#configName(config));
  }

  /** The paths of each split of the config, or `undefined` when the card has no config of the name. */
  dataFiles(config: string): DataFiles | undefined {
    const item = this.#item(config);
    if (item === undefined) return undefined;
    const files = item['data_files'];
    if (files === undefined)
      throw new RangeError(
        `The config "${config}" of ${this.#name} names no data_files: datasets then finds the files of each split by its own search of the repository (get_data_patterns), which @zukhruf/evals does not port`,
      );
    // One path or a list of paths is the train split (data_files.py:27).
    if (typeof files === 'string') return new Map([['train', [files]]]);
    if (!Array.isArray(files)) throw this.#filesError(config, files);
    if (files.every((file) => typeof file === 'string'))
      return new Map([['train', files]]);
    const splits = new Map<string, readonly string[]>();
    for (const file of files) {
      if (!isJsonObject(file) || Object.keys(file).length !== 2)
        throw this.#filesError(config, files);
      const { split, path } = file;
      if (typeof split !== 'string' || !SPLIT.test(split))
        throw new TypeError(
          `The config "${config}" of ${this.#name} has the split ${JSON.stringify(split)}, which is not a split name of Hugging Face datasets (^\\w+(\\.\\w+)*$)`,
        );
      if (splits.has(split))
        throw new RangeError(
          `The config "${config}" of ${this.#name} has the split "${split}" twice`,
        );
      if (typeof path === 'string') splits.set(split, [path]);
      else if (
        Array.isArray(path) &&
        path.every((each) => typeof each === 'string')
      )
        splits.set(split, path);
      else throw this.#filesError(config, files);
    }
    return splits;
  }

  /**
   * The card with the path of the split in the config: a new config when the
   * card has none of the name, or the entry of the split replaced, the other
   * splits and the other keys of the config kept, as `push_to_hub` merges a
   * config into the card (datasets utils/metadata.py:166-177).
   */
  withSplit(config: string, split: string, path: string): DatasetCard {
    const entry = { split, path };
    const index = this.#configs.findIndex(
      (item) => this.#configName(item) === config,
    );
    const item = this.#item(config);
    const configs =
      index === -1 || item === undefined
        ? [...this.#configs, { config_name: config, data_files: [entry] }]
        : this.#configs.with(index, {
            ...item,
            data_files: this.#entries(config, split, entry),
          });
    return new DatasetCard(this.#name, this.#front, this.#body, configs);
  }

  /**
   * The text of the card: the front matter in the list style of the Hub, then
   * the text after it. A card with no config writes no `configs`, as
   * datasets writes the key only when it has an entry (utils/metadata.py:167).
   */
  toString(): string {
    const front = this.#front.clone();
    // Empty front matter is a document with no contents, not an empty map.
    front.contents ??= front.createNode({});
    if (this.#configs.length === 0) front.delete('configs');
    else front.set('configs', front.createNode(this.#configs));
    const yaml =
      isMap(front.contents) && front.contents.items.length === 0
        ? ''
        : front.toString({ indentSeq: false });
    return `---\n${yaml}---\n${this.#body}`;
  }

  #entries(
    config: string,
    split: string,
    entry: { readonly split: string; readonly path: string },
  ): { readonly split: string; readonly path: string | readonly string[] }[] {
    const entries = [...(this.dataFiles(config) ?? [])].map(
      ([name, paths]) => ({
        split: name,
        path: paths.length === 1 && paths[0] !== undefined ? paths[0] : paths,
      }),
    );
    const at = entries.findIndex((each) => each.split === split);
    return at === -1 ? [...entries, entry] : entries.with(at, entry);
  }

  #item(config: string): Readonly<Record<string, unknown>> | undefined {
    const items = this.#configs.filter(
      (item) => this.#configName(item) === config,
    );
    if (items.length > 1)
      throw new RangeError(
        `${this.#name} has the config "${config}" ${items.length} times`,
      );
    const [item] = items;
    return isJsonObject(item) ? item : undefined;
  }

  #configName(config: unknown): string {
    // datasets/utils/metadata.py:148-152.
    if (!isJsonObject(config) || typeof config['config_name'] !== 'string')
      throw new TypeError(
        `Each config of ${this.#name} has a config_name, not ${JSON.stringify(config)}`,
      );
    return config['config_name'];
  }

  #filesError(config: string, files: unknown): TypeError {
    return new TypeError(
      `The data_files of the config "${config}" of ${this.#name} are a path, a list of paths or a list of { split, path }, not ${JSON.stringify(files)}`,
    );
  }
}
