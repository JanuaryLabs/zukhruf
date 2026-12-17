import { type Document, isMap, parseDocument } from 'yaml';

import { isJsonObject } from '../json/is-json-object.ts';

// A split name of Hugging Face datasets (datasets/naming.py:29): no dash.
const SPLIT = /^\w+(\.\w+)*$/;

/**
 * The dtype of a `Value` of Hugging Face datasets (features.py:511-543), as
 * the `dtype` of a column in the card's `dataset_info` names it.
 */
export type Dtype =
  | 'null'
  | 'bool'
  | 'int8'
  | 'int16'
  | 'int32'
  | 'int64'
  | 'uint8'
  | 'uint16'
  | 'uint32'
  | 'uint64'
  | 'float16'
  | 'float32'
  | 'float64'
  | 'string'
  | 'large_string'
  | 'binary'
  | 'large_binary'
  | 'date32'
  | 'date64'
  | `timestamp[${'s' | 'ms' | 'us' | 'ns'}]`;

// Every Dtype; a Record keyed by the union makes the compiler refuse a
// missing one.
const DTYPES: Readonly<Record<Dtype, true>> = {
  null: true,
  bool: true,
  int8: true,
  int16: true,
  int32: true,
  int64: true,
  uint8: true,
  uint16: true,
  uint32: true,
  uint64: true,
  float16: true,
  float32: true,
  float64: true,
  string: true,
  large_string: true,
  binary: true,
  large_binary: true,
  date32: true,
  date64: true,
  'timestamp[s]': true,
  'timestamp[ms]': true,
  'timestamp[us]': true,
  'timestamp[ns]': true,
};

const isDtype = (value: string): value is Dtype => Object.hasOwn(DTYPES, value);

/**
 * The type of one column of a config: a `Value` of a dtype, a `List` of a
 * feature, or a struct of named features (datasets features.py).
 */
export type Feature =
  | { readonly dtype: Dtype }
  | { readonly list: Feature }
  | { readonly struct: Features };

/** The features of a config, or of a struct: each column by its name, in the card's order. */
export type Features = ReadonlyMap<string, Feature>;

/** The paths of each split of one config, as datasets' `sanitize_patterns` gives them (data_files.py:123-161). */
export type DataFiles = ReadonlyMap<string, readonly string[]>;

/**
 * The `README.md` of a Hugging Face dataset repository: the YAML front matter
 * between its first two `---` lines, whose `configs` name the data files of
 * each split of each config (datasets 5.2.0,
 * docs/source/repository_structure.mdx:40-91) and whose `dataset_info`
 * declares the features of each config (main 147c3fd0, info.py:403-459), and
 * the text after it.
 */
export class DatasetCard {
  readonly #name: string;
  readonly #front: Document;
  readonly #body: string;
  readonly #configs: readonly unknown[];
  readonly #infos: readonly Readonly<Record<string, unknown>>[];

  private constructor(
    name: string,
    front: Document,
    body: string,
    configs: readonly unknown[],
    infos: readonly Readonly<Record<string, unknown>>[],
  ) {
    this.#name = name;
    this.#front = front;
    this.#body = body;
    this.#configs = configs;
    this.#infos = infos;
  }

  /**
   * The card in the text of a `README.md`. The card of a repository with no
   * `README.md` yet is `parse(name, '---\n---\n')`: no config, no
   * `dataset_info` and no text.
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
      datasetInfos(name, data?.['dataset_info']),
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
   * The features of the config that its `dataset_info` entry declares, or
   * `undefined` when the card declares none for it. `dataset_info` is one
   * mapping (one config) or a list of mappings, and an entry with no
   * `config_name` is of the config `default`, as datasets'
   * `DatasetInfosDict.from_dataset_card_data` reads it (info.py:403-417).
   */
  features(config: string): Features | undefined {
    const info = this.#infos.find((each) => infoName(each) === config);
    const features = info?.['features'];
    if (features === undefined) return undefined;
    return new FeatureReader(
      `the config "${config}" of ${this.#name}`,
    ).features(features);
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
    return new DatasetCard(
      this.#name,
      this.#front,
      this.#body,
      configs,
      this.#infos,
    );
  }

  /**
   * The card with the features of the config in its `dataset_info` entry: a
   * new entry when the card has none for the config, or the entry's
   * `features` replaced and its other keys kept; every other config's entry
   * and every other key of the card stay. The card writes `dataset_info` as a
   * list of entries sorted by `config_name`, as datasets'
   * `DatasetInfosDict.to_dataset_card_data` writes several configs
   * (info.py:421-459), and each column in the YAML list of
   * `Features._to_yaml_list` (features.py:2090-2162).
   */
  withFeatures(config: string, features: Features): DatasetCard {
    const written = yamlFeatures(features);
    const index = this.#infos.findIndex((each) => infoName(each) === config);
    const infos = (
      index === -1
        ? [...this.#infos, { config_name: config, features: written }]
        : this.#infos.with(index, {
            ...this.#infos[index],
            config_name: config,
            features: written,
          })
    )
      // config_name in the first position (info.py:455-458).
      .map((info) => ({ config_name: infoName(info), ...info }))
      .toSorted((one, other) => {
        const [a, b] = [infoName(one), infoName(other)];
        return a < b ? -1 : Number(a > b);
      });
    const front = this.#front.clone();
    front.set('dataset_info', front.createNode(infos));
    return new DatasetCard(this.#name, front, this.#body, this.#configs, infos);
  }

  /**
   * The text of the card: the front matter in the list style of the Hub, then
   * the text after it. A card with no config writes no `configs`, and one
   * with no `dataset_info` entry writes no `dataset_info`, as datasets writes
   * each key only when it has an entry (utils/metadata.py:167, info.py:422).
   */
  toString(): string {
    const front = this.#front.clone();
    // Empty front matter is a document with no contents, not an empty map.
    front.contents ??= front.createNode({});
    if (this.#configs.length === 0) front.delete('configs');
    else front.set('configs', front.createNode(this.#configs));
    if (this.#infos.length === 0) front.delete('dataset_info');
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

// The entries of dataset_info: one mapping or a list of mappings, each of
// one config, no config twice (info.py:403-417).
function datasetInfos(
  name: string,
  info: unknown,
): readonly Readonly<Record<string, unknown>>[] {
  if (info === undefined) return [];
  const infos = Array.isArray(info) ? info : [info];
  const seen = new Set<string>();
  return infos.map((each: unknown) => {
    if (!isJsonObject(each))
      throw new TypeError(
        `The dataset_info of ${name} is a mapping or a list of mappings, not ${JSON.stringify(info)}`,
      );
    const config = each['config_name'] ?? 'default';
    if (typeof config !== 'string')
      throw new TypeError(
        `Each dataset_info entry of ${name} has a config_name that is a string, not ${JSON.stringify(config)}`,
      );
    if (seen.has(config))
      throw new RangeError(
        `The dataset_info of ${name} has the config "${config}" more than once`,
      );
    seen.add(config);
    return each;
  });
}

// An entry with no config_name is of the config `default` (info.py:408, :416).
function infoName(info: Readonly<Record<string, unknown>>): string {
  const name = info['config_name'];
  return typeof name === 'string' ? name : 'default';
}

// The YAML list of Features._to_yaml_list (features.py:2090-2162): a
// `{ name, dtype }` for a Value, `{ name, list: … }` for a List and
// `{ name, struct: [ … ] }` for a struct.
function yamlFeatures(features: Features): Record<string, unknown>[] {
  return [...features].map(([name, feature]) => ({
    name,
    ...yamlFeature(feature),
  }));
}

function yamlFeature(feature: Feature): Record<string, unknown> {
  if ('dtype' in feature) return { dtype: feature.dtype };
  if ('struct' in feature) return { struct: yamlFeatures(feature.struct) };
  // `simplify` writes the list of a Value as its dtype and the list of a
  // struct as the struct's list (features.py:2098-2113).
  const item = feature.list;
  if ('dtype' in item) return { list: item.dtype };
  if ('struct' in item) return { list: yamlFeatures(item.struct) };
  return { list: yamlFeature(item) };
}

// The reader of the YAML features of one config, as datasets'
// Features._from_yaml_list reads them (features.py:2165-2239), for the
// features that Feature types: a Value, a List and a struct.
class FeatureReader {
  readonly #where: string;

  constructor(where: string) {
    this.#where = where;
  }

  features(entries: unknown): Features {
    if (!Array.isArray(entries))
      throw new TypeError(
        `The features of ${this.#where} are a list of { name, … }, not ${JSON.stringify(entries)}`,
      );
    const features = new Map<string, Feature>();
    const list: readonly unknown[] = entries;
    for (const entry of list) {
      if (!isJsonObject(entry) || typeof entry['name'] !== 'string')
        throw new TypeError(
          `Each feature of ${this.#where} has a name, not ${JSON.stringify(entry)}`,
        );
      const { name, ...feature } = entry;
      if (features.has(name))
        throw new RangeError(
          `The features of ${this.#where} have the column "${name}" twice`,
        );
      features.set(name, this.#feature(name, feature));
    }
    return features;
  }

  // One feature: exactly one of dtype, list, the older sequence and struct.
  // large_list, which datasets reads as a LargeList (features.py:2202-2204),
  // is refused: Feature has no LargeList.
  #feature(column: string, feature: unknown): Feature {
    if (typeof feature === 'string') return this.#value(column, feature);
    if (Array.isArray(feature)) return { struct: this.features(feature) };
    const keys = isJsonObject(feature) ? Object.keys(feature) : [];
    const [key] = keys;
    if (!isJsonObject(feature) || keys.length !== 1 || key === undefined)
      throw this.#malformed(column, feature);
    const inner = feature[key];
    switch (key) {
      case 'dtype':
        if (typeof inner !== 'string') throw this.#malformed(column, feature);
        return this.#value(column, inner);
      case 'list':
        return { list: this.#feature(column, inner) };
      // The sequence of datasets before 4 reads as a List, and a sequence of
      // named columns as a struct of a List of each (features.py:2205-2214).
      case 'sequence':
        if (!Array.isArray(inner))
          return { list: this.#feature(column, inner) };
        return {
          struct: new Map(
            [...this.features(inner)].map(([name, each]) => [
              name,
              { list: each },
            ]),
          ),
        };
      case 'struct':
        if (!Array.isArray(inner)) throw this.#malformed(column, feature);
        return { struct: this.features(inner) };
      default:
        throw this.#malformed(column, feature);
    }
  }

  #value(column: string, dtype: string): Feature {
    if (!isDtype(dtype))
      throw new TypeError(
        `The column "${column}" of ${this.#where} has the dtype "${dtype}", which is none of the dtypes of a Value of Hugging Face datasets: ${Object.keys(DTYPES).join(', ')}`,
      );
    return { dtype };
  }

  #malformed(column: string, feature: unknown): TypeError {
    return new TypeError(
      `The column "${column}" of ${this.#where} is one of { dtype }, { list } or { struct }, not ${JSON.stringify(feature)}`,
    );
  }
}
