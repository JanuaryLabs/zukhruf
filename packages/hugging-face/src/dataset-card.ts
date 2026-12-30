import assert from 'node:assert/strict';
import { inspect } from 'node:util';

import {
  Document,
  LineCounter,
  type Node,
  type Scalar,
  type Tags,
  isAlias,
  isMap,
  isNode,
  isScalar,
  isSeq,
  parseDocument,
  visit,
} from 'yaml';

import { quote } from '@zukhruf/errors';
import { isValidName } from '@zukhruf/fs';

import { type DataFilesPatterns, DatasetConfig } from './dataset-config.ts';
import { DatasetFiles } from './dataset-files.ts';
import { RefusedCardError } from './errors.ts';
import { isSplitName } from './split-name.ts';

// REGEX_YAML_BLOCK (huggingface_hub/repocard.py:34). Its \s is Python's: a
// byte-order mark, which \s of JavaScript holds, is no space.
const FRONT_MATTER =
  /^(\p{White_Space}*---(?:\r\n|\r|\n))([\s\S]*?)(?:\r\n|\r|\n)---[ \t]*(?:\r\n|\n|$)/u;

// \r alone ends a line in YAML, and `yaml` does not read it so.
const LINE_BREAK = /\r\n?|\n/g;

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

// The errors of `yaml` for a text that it parses and cannot read as a value. They
// have no class or code of their own, and no position.
const UNREADABLE =
  /^(?:Merge sources must be maps or map aliases|Excessive alias count|Ordered maps must not include duplicate keys|Anchor must not contain whitespace or control characters)/;

const YAML = { version: '1.1', customTags: pyYamlTags } as const;

type Mapping = Readonly<Record<string, unknown>>;

type Texts = readonly [string, ...string[]];

/** The front matter of a card: the document that is written, and what it says. */
interface Front {
  readonly document: Document;
  readonly data: Mapping;
}

/** README.md of a dataset repository: YAML front matter, then text. Immutable. */
export class DatasetCard {
  readonly #name: string;
  readonly #front: Front;
  readonly #body: string;

  /** The name of the file whose `configs` this card holds: that of `parse`, or that of `replacedBy` when its YAML has the key `configs`. A line about a problem is `${card.configsFile}: ${message}`. */
  readonly configsFile: string;
  /** In the order of the card. A name that is no text, or that datasets refuses, is a RefusedCardError. */
  readonly configs: readonly DatasetConfig[];

  private constructor(
    name: string,
    front: Front,
    body: string,
    configsFile: string,
    configs: readonly DatasetConfig[],
  ) {
    this.#name = name;
    this.#front = front;
    this.#body = body;
    this.configsFile = configsFile;
    this.configs = configs;
  }

  /** Text with no front matter is a card with no config that keeps the whole text. A missing README.md is parse(name, ''). Throws RefusedCardError. */
  static parse(name: string, text: string): DatasetCard {
    const [block = '', opening = '', yaml = ''] = FRONT_MATTER.exec(text) ?? [];
    const linesBefore = opening.split(LINE_BREAK).length - 1;
    const front = parseFront(name, yaml, linesBefore);
    const body = text.slice(block.length);
    return new DatasetCard(
      name,
      front,
      body,
      name,
      readConfigs(name, front.data),
    );
  }

  /** The card with each top-level key of this YAML in place of its own, as datasets applies `.huggingface.yaml`. Throws RefusedCardError. */
  replacedBy(name: string, yaml: string): DatasetCard {
    const replacement = parseFront(name, yaml, 0);
    const values = editable(replacement);
    const document = editable(this.#front);
    for (const [key, value] of Object.entries(replacement.data))
      document.set(key, values.get(key, true) ?? document.createNode(value));
    const data = { ...this.#front.data, ...replacement.data };
    const configsFile = Object.hasOwn(replacement.data, 'configs')
      ? name
      : this.configsFile;
    return new DatasetCard(
      this.#name,
      { document, data },
      this.#body,
      configsFile,
      readConfigs(configsFile, data),
    );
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

  /** The files of each config among these paths, relative to the root, files only. Reads no disk. A TypeError for a path that `isValidName` of `@zukhruf/fs` refuses. */
  resolve(paths: Iterable<string>): DatasetFiles {
    const files = [...new Set(paths)];
    const refused = files.find((path) => !isValidName(path));
    if (refused !== undefined)
      throw new TypeError(
        `resolve got the path ${quote(refused)}: a path is relative to the root of the dataset, with no empty, "." or ".." part and no lone surrogate`,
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

/** `linesBefore` is the number of lines that the file has before the YAML. */
function parseFront(name: string, yaml: string, linesBefore: number): Front {
  const lineCounter = new LineCounter();
  const document: Document = parseDocument(yaml.replaceAll(LINE_BREAK, '\n'), {
    ...YAML,
    prettyErrors: false,
    lineCounter,
  });
  const lineAt = (offset: number) =>
    linesBefore + lineCounter.linePos(offset).line;
  const [error] = document.errors;
  if (error !== undefined)
    throw notYaml(name, error, { line: lineAt(error.pos[0]) });
  const anchors = new Map<string, Node>();
  const targets = new Map<Node, Node>();
  visit(document, {
    Value: (_key, node) => {
      if (node.anchor !== undefined) anchors.set(node.anchor, node);
    },
    Alias: (_key, alias, path) => {
      const { source, range } = alias;
      assert.ok(range, 'yaml gives each node that it parsed a range');
      if (path.some((node) => isNode(node) && node.anchor === source))
        throw new RefusedCardError(
          name,
          `the alias ${quote(source)} is inside its own anchor`,
          { line: lineAt(range[0]) },
        );
      const target = anchors.get(source);
      // The words of yaml, whose own error has no position.
      if (target === undefined)
        throw new RefusedCardError(
          name,
          `the YAML cannot be read: Unresolved alias (the anchor must be set before the alias): ${quote(source)}`,
          { line: lineAt(range[0]) },
        );
      targets.set(alias, target);
    },
  });
  let data: unknown;
  try {
    data = document.toJS();
  } catch (error) {
    if (!Error.isError(error) || !UNREADABLE.test(error.message)) throw error;
    let at: { readonly line?: number } = {};
    // `yaml` decides what a wrong merge is, and this walk only finds its line.
    if (error.message.startsWith('Merge sources'))
      visit(document, {
        Pair: (_key, { key, value }, path) => {
          if (!isMergeKey(document, key) || isOrderedMap(path.at(-1))) return;
          if (isMergeSource(targets, value)) return;
          assert.ok(key.range, 'yaml gives each node that it parsed a range');
          at = { line: lineAt(key.range[0]) };
          return visit.BREAK;
        },
      });
    throw notYaml(name, error, at);
  }
  if (data === null) return { document, data: {} };
  if (!isMapping(data))
    throw new RefusedCardError(
      name,
      `the YAML is a mapping, not ${shown(data)}`,
    );
  return { document, data };
}

/** A key that `yaml` merges: with the tag !!merge, whose value is a symbol, or `<<` with no quotes, which YAML 1.2 reads as a key as any other. */
function isMergeKey(document: Document, key: unknown): key is Scalar {
  return (
    isScalar(key) &&
    (typeof key.value === 'symbol' ||
      (key.value === '<<' &&
        key.type === 'PLAIN' &&
        document.schema.tags.some(
          (tag) =>
            tag.tag === 'tag:yaml.org,2002:merge' && tag.default === 'key',
        )))
  );
}

/** In an !!omap, `<<` is a key as any other. */
function isOrderedMap(parent: unknown): boolean {
  return isSeq(parent) && parent.tag === 'tag:yaml.org,2002:omap';
}

/** A mapping or a list of mappings, each of them itself or by an alias. */
function isMergeSource(
  targets: ReadonlyMap<Node, Node>,
  value: unknown,
): boolean {
  const resolved = (node: unknown) =>
    isAlias(node) ? targets.get(node) : node;
  const source = resolved(value);
  return isSeq(source)
    ? source.items.every((item) => isMap(resolved(item)))
    : isMap(source);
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

function readConfigs(file: string, data: Mapping): readonly DatasetConfig[] {
  const items: unknown = data['configs'] ?? [];
  if (!isList(items))
    throw new RefusedCardError(
      file,
      `the configs are a list, not ${shown(items)}`,
    );
  const configs = new Map<string, DatasetConfig>();
  const defaults: DatasetConfig[] = [];
  for (const item of items) {
    const { config, isDefault } = readConfig(file, item);
    if (configs.has(config.name))
      throw new RefusedCardError(
        file,
        `the config ${quote(config.name)} is declared twice`,
      );
    configs.set(config.name, config);
    if (isDefault || config.name === 'default') defaults.push(config);
  }
  const [first, second] = defaults;
  if (first !== undefined && second !== undefined)
    throw new RefusedCardError(
      file,
      `two configs are the default, ${quote(first.name)} and ${quote(second.name)}`,
    );
  return [...configs.values()];
}

function readConfig(
  file: string,
  item: unknown,
): { readonly config: DatasetConfig; readonly isDefault: boolean } {
  const name = isMapping(item) ? item['config_name'] : undefined;
  if (!isMapping(item) || typeof name !== 'string')
    throw new RefusedCardError(
      file,
      `each config has a config_name that is a text, not ${shown(item)}`,
    );
  const refused = (problem: string) =>
    new RefusedCardError(file, `the config ${quote(name)} ${problem}`);
  if (REFUSED_IN_CONFIG_NAME.test(name))
    throw refused(
      `has one of < > : / \\ | ? * in its name, which Hugging Face datasets refuses`,
    );
  const isDefault = item['default'] ?? false;
  if (typeof isDefault !== 'boolean')
    throw refused(
      `has a default that is true or false, not ${shown(isDefault)}`,
    );
  return {
    config: new DatasetConfig({
      name,
      dataDir: readDataDir(refused, item['data_dir']),
      patterns: readPatterns(refused, item['data_files']),
    }),
    isDefault,
  };
}

/** The error of a config with this problem. */
type RefuseConfig = (problem: string) => RefusedCardError;

function readDataDir(
  refused: RefuseConfig,
  dataDir: unknown,
): string | undefined {
  // An empty data_dir is as absent (datasets/load.py:330).
  if (dataDir === undefined || dataDir === null || dataDir === '')
    return undefined;
  if (typeof dataDir !== 'string')
    throw refused(`has a data_dir that is a text, not ${shown(dataDir)}`);
  return readPath(refused, dataDir);
}

/** `sanitize_patterns` (datasets/data_files.py:123-161), after the check of datasets/utils/metadata.py:52-100. */
function readPatterns(
  refused: RefuseConfig,
  files: unknown,
): DataFilesPatterns | undefined {
  if (files === undefined || files === null) return undefined;
  if (isPaths(files)) return new Map([['train', readPaths(refused, files)]]);
  if (!isList(files) || files.length === 0)
    throw dataFilesError(refused, files);
  const splits = new Map<string, Texts>();
  for (const file of files) {
    if (!isMapping(file) || Object.keys(file).length !== 2)
      throw dataFilesError(refused, files);
    const { split, path } = file;
    if (!isPaths(path)) throw dataFilesError(refused, files);
    if (typeof split !== 'string' || !isSplitName(split))
      throw refused(
        `has the split ${typeof split === 'string' ? quote(split) : shown(split)}, which datasets does not take as the name of a split: a name is words of letters, digits and underscores, joined by dots`,
      );
    if (splits.has(split)) throw refused(`has the split ${quote(split)} twice`);
    splits.set(split, readPaths(refused, path));
  }
  return splits;
}

function readPaths(refused: RefuseConfig, paths: string | Texts): Texts {
  const [first, ...rest] = typeof paths === 'string' ? [paths] : paths;
  return [
    readPath(refused, first),
    ...rest.map((path) => readPath(refused, path)),
  ];
}

/** The path with no slash at its end. A `FileSystem` opens no name with an empty, `.` or `..` part (#10865). */
function readPath(refused: RefuseConfig, path: string): string {
  const relative = path.endsWith('/') ? path.slice(0, -1) : path;
  if (!isValidName(relative))
    throw refused(
      `names ${quote(path)}: a path is relative to the root of the dataset, with no empty, "." or ".." part and no lone surrogate`,
    );
  return relative;
}

function dataFilesError(
  refused: RefuseConfig,
  files: unknown,
): RefusedCardError {
  return refused(
    `has data_files that are a path, a list of paths or a list of { split, path }, and no list is empty, not ${shown(files)}`,
  );
}

/** On one line: a message of `yaml` can quote a line break of the card. */
function notYaml(
  file: string,
  error: Error,
  at: { readonly line?: number },
): RefusedCardError {
  const reason = error.message.replaceAll(LINE_BREAK, String.raw`\n`);
  return new RefusedCardError(file, `the YAML cannot be read: ${reason}`, {
    ...at,
    cause: error,
  });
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

/** On one line: with `compact: true` and an infinite `breakLength`, `inspect` breaks no list. */
function shown(value: unknown): string {
  return inspect(value, {
    breakLength: Infinity,
    compact: true,
    maxStringLength: 128,
  });
}
