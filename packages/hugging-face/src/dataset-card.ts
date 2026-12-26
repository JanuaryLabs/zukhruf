import { inspect } from 'node:util';

import {
  Document,
  type Node,
  type Tags,
  isNode,
  isSeq,
  parseDocument,
  visit,
} from 'yaml';

import { quote } from '@zukhruf/errors';

import { type DataFilesPatterns, DatasetConfig } from './dataset-config.ts';
import { DatasetFiles } from './dataset-files.ts';
import { RefusedCardError } from './errors.ts';

// REGEX_YAML_BLOCK (huggingface_hub/repocard.py:34). Its \s is Python's: a
// byte-order mark, which \s of JavaScript holds, is no space.
const FRONT_MATTER =
  /^\p{White_Space}*---(?:\r\n|\r|\n)([\s\S]*?)(?:\r\n|\r|\n)---[ \t]*(?:\r\n|\n|$)/u;

// _split_re (datasets/naming.py:29): no dash. Its \w is Python's: a letter or a number of any script.
export const SPLIT_NAME = /^[\p{L}\p{N}_]+(?:\.[\p{L}\p{N}_]+)*$/u;

// INVALID_WINDOWS_CHARACTERS_IN_PATH, which datasets/builder.py:125-133 refuses in the name of a config.
const REFUSED_IN_CONFIG_NAME = /[<>:/\\|?*]/;

// The scalars that PyYAML reads as no text (yaml/resolver.py). Under YAML 1.1
// `yaml` reads more of them so, such as y, e5 and 08.
const PYYAML_SCALARS: ReadonlyMap<string, RegExp> = new Map([
  [
    'tag:yaml.org,2002:bool',
    /^(?:yes|Yes|YES|no|No|NO|true|True|TRUE|false|False|FALSE|on|On|ON|off|Off|OFF)$/,
  ],
  [
    'tag:yaml.org,2002:int',
    /^(?:[-+]?0b[01_]+|[-+]?0[0-7_]+|[-+]?(?:0|[1-9][\d_]*)|[-+]?0x[\da-fA-F_]+|[-+]?[1-9][\d_]*(?::[0-5]?\d)+)$/,
  ],
  [
    'tag:yaml.org,2002:float',
    /^(?:[-+]?\d[\d_]*\.[\d_]*(?:[eE][-+]\d+)?|\.\d[\d_]*(?:[eE][-+]\d+)?|[-+]?\d[\d_]*(?::[0-5]?\d)+\.[\d_]*|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/,
  ],
  [
    'tag:yaml.org,2002:timestamp',
    /^(?:\d{4}-\d\d-\d\d|\d{4}-\d\d?-\d\d?(?:[Tt]|[ \t]+)\d\d?:\d\d:\d\d(?:\.\d*)?(?:[ \t]*(?:Z|[-+]\d\d?(?::\d\d)?))?)$/,
  ],
]);

/**
 * The tags of YAML 1.1 as PyYAML reads them. A scalar that nobody changed is
 * written as its author wrote it: `yaml` writes 1.0e-5 as 1e-5, a text in PyYAML.
 */
const pyYamlTags = (tags: Tags): Tags =>
  tags.map((tag) => {
    if (typeof tag === 'string' || tag.collection !== undefined) return tag;
    const { test, stringify } = tag;
    const pyYaml = PYYAML_SCALARS.get(tag.tag);
    if (test === undefined || stringify === undefined || pyYaml === undefined)
      return tag;
    return {
      ...tag,
      test: new RegExp(`(?=${pyYaml.source})${test.source}`),
      stringify: (scalar, ...context) =>
        scalar.source ?? stringify(scalar, ...context),
    };
  });

const YAML = { version: '1.1', customTags: pyYamlTags } as const;

type Mapping = Readonly<Record<string, unknown>>;

type Texts = readonly [string, ...string[]];

/** The front matter of a card: the document that is written, and what it says. */
interface Front {
  readonly document: Document;
  readonly data: Mapping;
}

interface Configs {
  readonly configs: readonly DatasetConfig[];
  readonly defaultConfig: DatasetConfig | undefined;
}

/** README.md of a dataset repository: YAML front matter, then text. Immutable. */
export class DatasetCard {
  readonly #name: string;
  readonly #front: Front;
  readonly #body: string;

  /** In the order of the card. A name that is no text, or that datasets refuses, is a RefusedCardError. */
  readonly configs: readonly DatasetConfig[];
  /** The only config, the one named `default`, or the one with `default: true`. */
  readonly defaultConfig: DatasetConfig | undefined;

  private constructor(
    name: string,
    front: Front,
    body: string,
    { configs, defaultConfig }: Configs,
  ) {
    this.#name = name;
    this.#front = front;
    this.#body = body;
    this.configs = configs;
    this.defaultConfig = defaultConfig;
  }

  /** Text with no front matter is a card with no config that keeps the whole text. A missing README.md is parse(name, ''). Throws RefusedCardError. */
  static parse(name: string, text: string): DatasetCard {
    const [block = '', yaml = ''] = FRONT_MATTER.exec(text) ?? [];
    const front = parseFront(name, yaml);
    const body = text.slice(block.length);
    return new DatasetCard(name, front, body, readConfigs(name, front.data));
  }

  /** The card with each top-level key of this YAML in place of its own, as datasets applies `.huggingface.yaml`. Throws RefusedCardError. */
  replacedBy(name: string, yaml: string): DatasetCard {
    const replacement = parseFront(name, yaml);
    const values = editable(replacement);
    const document = editable(this.#front);
    for (const [key, value] of Object.entries(replacement.data))
      document.set(key, values.get(key, true) ?? document.createNode(value));
    const front = readFront(name, document);
    // This card has no refused config, so one that the new card has is of the YAML.
    const configs = readConfigs(name, front.data);
    return new DatasetCard(this.#name, front, this.#body, configs);
  }

  config(name: string): DatasetConfig | undefined {
    return this.configs.find((config) => config.name === name);
  }

  /** As push_to_hub merges a config: the configs of the new card are sorted by name. A RangeError when parse would refuse the new card. */
  withSplit(config: string, split: string, path: string): DatasetCard {
    const splits = new Map(this.config(config)?.patterns);
    return this.withSplits(config, splits.set(split, [path]));
  }

  /** As push_to_hub of a DatasetDict writes a config: with these splits and no other. The other keys of the config stay. A RangeError when parse would refuse the new card, as it refuses a config with no split here. */
  withSplits(config: string, splits: DataFilesPatterns): DatasetCard {
    const document = editable(this.#front);
    const dataFiles = Array.from(splits, ([name, paths]) => ({
      split: name,
      path: paths.length === 1 ? paths[0] : paths,
    }));
    const index = this.configs.findIndex(({ name }) => name === config);
    const added = { config_name: config, data_files: dataFiles };
    if (index !== -1)
      document.setIn(
        ['configs', index, 'data_files'],
        createNode(document, dataFiles),
      );
    else if (this.configs.length === 0)
      document.set('configs', createNode(document, [added]));
    else document.addIn(['configs'], createNode(document, added));
    const configs = document.get('configs');
    if (isSeq(configs))
      // datasets/utils/metadata.py:171. A new config is the last item, which this card has no name for.
      configs.items = configs.items
        .map((item, at) => ({ item, name: this.configs[at]?.name ?? config }))
        .sort((a, b) =>
          Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)),
        )
        .map(({ item }) => item);
    try {
      return DatasetCard.parse(this.#name, write(document, this.#body));
    } catch (error) {
      if (!(error instanceof RefusedCardError)) throw error;
      throw new RangeError(
        `parse would refuse the new card: ${error.message}`,
        { cause: error },
      );
    }
  }

  /** The files of each config among these paths, relative to the root, files only. Reads no disk. A TypeError for a path that is not relative. */
  resolve(paths: Iterable<string>): DatasetFiles {
    const files = [...new Set(paths)];
    const refused = files.find((path) => !isInside(path));
    if (refused !== undefined)
      throw new TypeError(
        `resolve got the path ${quote(refused)}: a path is relative to the root of the dataset, with no empty, "." or ".." part`,
      );
    return new DatasetFiles(this, files);
  }

  /** The text of the file. parse(name, card.toString()) equals the card. A card with no YAML key is its text alone, after an empty block only when that text would read as front matter. */
  toString(): string {
    const { document, data } = this.#front;
    if (Object.keys(data).length > 0) return write(document, this.#body);
    return FRONT_MATTER.test(this.#body)
      ? `---\n{}\n---\n${this.#body}`
      : this.#body;
  }
}

/** The YAML is in the list style of the Hub. */
function write(document: Document, body: string): string {
  return `---\n${document.toString({ indentSeq: false })}---\n${body}`;
}

function parseFront(name: string, yaml: string): Front {
  // \r alone ends a line in YAML, and `yaml` does not read it so.
  const document: Document = parseDocument(
    yaml.replaceAll(/\r\n?/g, '\n'),
    YAML,
  );
  const [error] = document.errors;
  if (error !== undefined) throw notYaml(name, error);
  return readFront(name, document);
}

function readFront(name: string, document: Document): Front {
  visit(document, {
    Alias: (_key, { source }, path) => {
      if (path.some((node) => isNode(node) && node.anchor === source))
        throw new RefusedCardError(
          `The YAML of ${name} has the alias *${source} inside its own anchor`,
        );
    },
  });
  let data: unknown;
  try {
    data = document.toJS();
  } catch (error) {
    // yaml throws a ReferenceError for an alias with no anchor before it, and for too many aliases.
    if (!(error instanceof ReferenceError)) throw error;
    throw notYaml(name, error);
  }
  if (data === null) return { document, data: {} };
  if (!isMapping(data))
    throw new RefusedCardError(
      `The YAML of ${name} is a mapping, not ${shown(data)}`,
    );
  return { document, data };
}

/**
 * A copy whose keys can be replaced one by one. An alias can point into a key
 * that is replaced, so each alias becomes the value that it stands for.
 */
function editable({ document, data }: Front): Document {
  if (Object.keys(data).length === 0) return new Document({}, YAML);
  const copy = document.clone();
  visit(copy, {
    Alias: (_key, alias) => {
      const value = alias.resolve(copy)?.clone();
      return isNode(value) ? value : undefined;
    },
  });
  visit(copy, {
    Value: (_key, node) => {
      delete node.anchor;
    },
  });
  return copy;
}

function createNode(document: Document, value: unknown): Node {
  const node = document.createNode(value);
  visit(node, {
    // `yaml` writes these with no quotes, and PyYAML refuses the YAML or reads another text.
    Scalar: (_key, scalar) => {
      if (
        typeof scalar.value === 'string' &&
        /^=$|[\t\u2028\u2029]/.test(scalar.value)
      )
        scalar.type = 'QUOTE_DOUBLE';
    },
  });
  return node;
}

function readConfigs(card: string, data: Mapping): Configs {
  const items: unknown = data['configs'] ?? [];
  if (!isList(items))
    throw new RefusedCardError(
      `The configs of ${card} are a list, not ${shown(items)}`,
    );
  const configs = new Map<string, DatasetConfig>();
  const defaults: DatasetConfig[] = [];
  for (const item of items) {
    const { config, isDefault } = readConfig(card, item);
    if (configs.has(config.name))
      throw new RefusedCardError(
        `${card} has the config ${quote(config.name)} twice`,
      );
    configs.set(config.name, config);
    if (isDefault || config.name === 'default' || items.length === 1)
      defaults.push(config);
  }
  const [defaultConfig, second] = defaults;
  if (defaultConfig !== undefined && second !== undefined)
    throw new RefusedCardError(
      `${card} has two default configs, ${quote(defaultConfig.name)} and ${quote(second.name)}`,
    );
  return { configs: [...configs.values()], defaultConfig };
}

function readConfig(
  card: string,
  item: unknown,
): { readonly config: DatasetConfig; readonly isDefault: boolean } {
  const name = isMapping(item) ? item['config_name'] : undefined;
  if (!isMapping(item) || typeof name !== 'string')
    throw new RefusedCardError(
      `Each config of ${card} has a config_name that is a text, not ${shown(item)}`,
    );
  const label = `The config ${quote(name)} of ${card}`;
  if (REFUSED_IN_CONFIG_NAME.test(name))
    throw new RefusedCardError(
      `${label} has one of < > : / \\ | ? * in its name, which Hugging Face datasets refuses`,
    );
  const isDefault = item['default'] ?? false;
  if (typeof isDefault !== 'boolean')
    throw new RefusedCardError(
      `${label} has a default that is true or false, not ${shown(isDefault)}`,
    );
  return {
    config: new DatasetConfig({
      name,
      dataDir: readDataDir(label, item['data_dir']),
      patterns: readPatterns(label, item['data_files']),
    }),
    isDefault,
  };
}

function readDataDir(label: string, dataDir: unknown): string | undefined {
  // An empty data_dir is as absent (datasets/load.py:330).
  if (dataDir === undefined || dataDir === null || dataDir === '')
    return undefined;
  if (typeof dataDir !== 'string')
    throw new RefusedCardError(
      `${label} has a data_dir that is a text, not ${shown(dataDir)}`,
    );
  return readPath(label, dataDir);
}

/** `sanitize_patterns` (datasets/data_files.py:123-161), after the check of datasets/utils/metadata.py:52-100. */
function readPatterns(
  label: string,
  files: unknown,
): DataFilesPatterns | undefined {
  if (files === undefined || files === null) return undefined;
  if (isPaths(files)) return new Map([['train', readPaths(label, files)]]);
  if (!isList(files) || files.length === 0) throw dataFilesError(label, files);
  const splits = new Map<string, Texts>();
  for (const file of files) {
    if (!isMapping(file) || Object.keys(file).length !== 2)
      throw dataFilesError(label, files);
    const { split, path } = file;
    if (!isPaths(path)) throw dataFilesError(label, files);
    if (typeof split !== 'string' || !SPLIT_NAME.test(split))
      throw new RefusedCardError(
        `${label} has the split ${shown(split)}: the name of a split has letters, digits, underscores and dots, and no dash`,
      );
    if (splits.has(split))
      throw new RefusedCardError(`${label} has the split "${split}" twice`);
    splits.set(split, readPaths(label, path));
  }
  return splits;
}

function readPaths(label: string, paths: string | Texts): Texts {
  const [first, ...rest] = typeof paths === 'string' ? [paths] : paths;
  return [readPath(label, first), ...rest.map((path) => readPath(label, path))];
}

/** The path with no slash at its end. A `FileSystem` opens no name with an empty, `.` or `..` part (#10865). */
function readPath(label: string, path: string): string {
  const relative = path.endsWith('/') ? path.slice(0, -1) : path;
  if (!isInside(relative))
    throw new RefusedCardError(
      `${label} names ${quote(path)}: a path is relative to the root of the dataset, with no empty, "." or ".." part`,
    );
  return relative;
}

function isInside(path: string): boolean {
  return path.split('/').every((part) => !['', '.', '..'].includes(part));
}

function dataFilesError(label: string, files: unknown): RefusedCardError {
  return new RefusedCardError(
    `${label} has data_files that are a path, a list of paths or a list of { split, path }, and no list is empty, not ${shown(files)}`,
  );
}

function notYaml(name: string, error: Error): RefusedCardError {
  return new RefusedCardError(
    `The YAML of ${name} cannot be read: ${error.message}`,
    { cause: error },
  );
}

/** One path, or a list of at least one. */
function isPaths(value: unknown): value is string | Texts {
  return (
    typeof value === 'string' ||
    (isList(value) &&
      value.length > 0 &&
      value.every((each) => typeof each === 'string'))
  );
}

function isList(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

/** A date, a !!set and a !!binary of YAML are objects too, and no mapping. */
function isMapping(value: unknown): value is Mapping {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function shown(value: unknown): string {
  return inspect(value, { breakLength: Infinity, maxStringLength: 128 });
}
