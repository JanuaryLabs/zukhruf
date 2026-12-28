import { isDeepStrictEqual } from 'node:util';

import type { Tree } from '@nx/devkit';
import {
  CST,
  type Document,
  type Node,
  Pair,
  YAMLMap,
  isAlias,
  isMap,
  isNode,
  isScalar,
  isSeq,
  parseAllDocuments,
  parseDocument,
  stringify,
  visit,
} from 'yaml';

export const composePath = 'compose.yml';

type Definition = Record<string, unknown>;

/** The keys of a service and of its parts, without `profiles`. */
export interface ServiceKeys {
  /** The profile that the service shares with others. Without it, the profile is the name of the service. */
  profile?: string;
  definition: Definition;
  /** The services that `definition` extends, by name. */
  parts?: Record<string, { comment: string; definition: Definition }>;
}

export interface ComposeService extends ServiceKeys {
  name: string;
  generator: string;
  /** What a person must know before an edit of the service. */
  comment?: string;
  /** The named volumes that the service mounts. */
  volumes?: string[];
  /** The text of each named config that the service mounts. */
  configs?: Record<string, string>;
}

/** Docker Compose also reads these names at the root, and it reads one file only. */
const otherNames = [
  'compose.yaml',
  'docker-compose.yml',
  'docker-compose.yaml',
];

/** Keeps the text of each value: read as a number, `0440` is printed again as `440`. */
const asWritten = { schema: 'failsafe' } as const;

/** The compose file of the workspace cannot get a service, and nothing was written. */
export class ComposeFileError extends Error {}

/** Keeps all that a person wrote: a service of that name stays, and the services of the file are returned (ADR 0043 decision 7). */
export function addComposeService(
  tree: Tree,
  service: ComposeService,
): { existing?: Record<string, unknown> } {
  const { name, generator, comment, parts = {} } = service;
  const { volumes = [], configs = {} } = service;
  const resources: Record<string, Definition> = {
    volumes: Object.fromEntries(volumes.map((volume) => [volume, {}])),
    configs: Object.fromEntries(
      Object.entries(configs).map(([config, content]) => [config, { content }]),
    ),
  };
  refuseOtherNames(tree, generator);
  const text = tree.read(composePath, 'utf-8') ?? '';
  const files = readDocuments(text);
  const existing = readServices(text).find((services) =>
    Object.hasOwn(services, name),
  );
  if (existing !== undefined) return { existing };

  const document = parseDocument(text, asWritten);
  const nodes = serviceNodes(name, service);
  const taken = [...nodes].find(
    ([part, node]) =>
      document.hasIn(['services', part]) &&
      !isDeepStrictEqual(serviceValues(document, part), node.toJS(document)),
  );
  const noMap = Object.entries(resources).find(
    ([key, entries]) =>
      Object.keys(entries).length > 0 && !isMapOrEmpty(document.get(key, true)),
  );
  const claimed = volumes.find((volume) =>
    files.some((file) => isOwnVolume(file, volume)),
  );
  const cause =
    whyNotEditable(document, text) ??
    (taken === undefined
      ? undefined
      : `it has a service ${taken[0]} that ${generator} did not write`) ??
    (noMap === undefined ? undefined : `its ${noMap[0]} are no map`) ??
    (claimed === undefined
      ? undefined
      : `it has a volume ${claimed} that ${generator} did not write`);
  if (cause !== undefined) {
    throw new ComposeFileError(
      `${composePath} cannot get the service ${name}, because ${cause}. Add the service by hand${claimed === undefined ? '' : ', with a volume of another name'}.`,
    );
  }

  const services = document.get('services', true);
  if (!isMap(services)) {
    const empty = new YAMLMap(document.schema);
    if (isScalar(services)) empty.commentBefore = services.comment ?? null;
    document.set('services', empty);
  }
  const comments = {
    [name]: [
      `@zukhruf/nx:${generator} adds this service when it is missing, and keeps the one that is here.`,
      ...(comment === undefined ? [] : [comment]),
    ].join('\n '),
    ...Object.fromEntries(
      Object.entries(parts).map(([part, keys]) => [part, keys.comment]),
    ),
  };
  for (const [added, words] of Object.entries(comments)) {
    const node = nodes.get(added);
    if (node === undefined) throw new Error(`${added} has no node.`);
    if (document.hasIn(['services', added])) continue;
    const pair = servicePair(document, added, words, node);
    pair.key.spaceBefore = isMap(services) || added !== name;
    document.addIn(['services'], pair);
  }
  for (const [key, entries] of Object.entries(resources))
    addResources(document, key, entries);
  writeDocument(tree, document);
  return {};
}

/** Whether a person gave the volume keys of its own, or mounts it in another service: two servers on one volume lose its data. */
function isOwnVolume(file: Definition, volume: string): boolean {
  const own = asRecord(asRecord(file['volumes'])?.[volume]) ?? {};
  const mounts = Object.values(asRecord(file['services']) ?? {}).flatMap(
    (service) => asRecord(service)?.['volumes'] ?? [],
  );
  return (
    Object.keys(own).length > 0 ||
    mounts.some((mount) =>
      typeof mount === 'string'
        ? mount.startsWith(`${volume}:`)
        : asRecord(mount)?.['source'] === volume,
    )
  );
}

/** Adds the entries that a root key, such as `volumes`, does not have. */
function addResources(
  document: Document,
  key: string,
  entries: Definition,
): void {
  if (Object.keys(entries).length === 0) return;
  if (!isMap(document.get(key, true))) {
    const node = document.createNode(key);
    node.spaceBefore = true;
    document.delete(key);
    document.add(document.createPair(node, new YAMLMap(document.schema)));
  }
  for (const { key: name, value } of valueNode(entries).items) {
    if (!document.hasIn([key, name])) document.setIn([key, name], value);
  }
}

/**
 * Adds keys to services that are there, by name, and keeps each value that they
 * have. Returns false, and writes nothing, when a service is missing or a key
 * has no place in it, such as a variable in an `environment` that is a list or
 * that an anchor, on it or above it, shares with another service.
 */
export function addToComposeServices(
  tree: Tree,
  additions: Record<string, Definition>,
): boolean {
  const text = tree.read(composePath, 'utf-8') ?? '';
  const before = readServices(text);
  const document = parseDocument(text, asWritten);
  if (whyNotEditable(document, text) !== undefined) return false;
  const isAdded = Object.entries(additions).every(([name, keys]) =>
    addToService(document, name, keys),
  );
  if (!isAdded) return false;
  if (!isDeepStrictEqual(readServices(document.toString()), before))
    writeDocument(tree, document);
  return true;
}

/**
 * Adds variables to a service as `addToComposeServices` does, but where
 * node-app writes them: above those that the service has, or after its `build`
 * when it has none. A comment above its first variable stays above that one.
 */
export function addFirstVariables(
  tree: Tree,
  name: string,
  variables: Record<string, string>,
): boolean {
  const text = tree.read(composePath, 'utf-8') ?? '';
  const document = parseDocument(text, asWritten);
  if (whyNotEditable(document, text) !== undefined) return false;
  const service = document.getIn(['services', name], true);
  if (!isMap(service)) return false;
  const own = service.items.find(({ key }) => String(key) === 'environment');
  const count = isMap(own?.value) ? own.value.items.length : 0;
  if (!addToService(document, name, { environment: variables })) return false;
  if (own === undefined) {
    const build = service.items.findIndex(({ key }) => String(key) === 'build');
    if (build !== -1)
      service.items.splice(build + 1, 0, ...service.items.splice(-1));
  } else if (isMap(own.value)) {
    if (own.value.items.length === count) return true;
    giveCommentToFirstKey(own.key, own.value, text);
    own.value.items.unshift(...own.value.items.splice(count));
  }
  writeDocument(tree, document);
  return true;
}

/** yaml gives a comment above the first key of a block to its map, below a comment beside the key of the map, which stays there. */
function giveCommentToFirstKey(key: unknown, map: YAMLMap, text: string): void {
  const first = map.items[0]?.key;
  if (
    map.flow === true ||
    map.commentBefore == null ||
    !isNode(first) ||
    !isNode(key) ||
    !key.range ||
    !map.range
  )
    return;
  // Not \s: a newline before the # is a comment on its own line.
  const isBeside = /^.*[ \t]#/.test(text.slice(key.range[1], map.range[0]));
  const lines = map.commentBefore.split('\n');
  const kept = isBeside ? 1 : 0;
  if (lines.length === kept) return;
  // An empty line of a comment is a blank line of the file.
  const isAfterBlank = isBeside && lines[1] === '';
  first.commentBefore = lines.slice(isAfterBlank ? 2 : kept).join('\n');
  first.spaceBefore = isAfterBlank || map.spaceBefore === true;
  map.commentBefore = lines.slice(0, kept).join('\n');
  map.spaceBefore = false;
}

/** Adds a line to the volumes of a service. Returns false, and writes nothing, when the service has no list of its own. */
export function addServiceVolume(
  tree: Tree,
  name: string,
  volume: string,
): boolean {
  const text = tree.read(composePath, 'utf-8') ?? '';
  const document = parseDocument(text, asWritten);
  if (whyNotEditable(document, text) !== undefined) return false;
  const service = document.getIn(['services', name], true);
  const volumes = document.getIn(['services', name, 'volumes'], true);
  if (
    !isMap(service) ||
    !isSeq(volumes) ||
    // Its aliases would get the line too.
    service.anchor !== undefined ||
    volumes.anchor !== undefined
  )
    return false;
  volumes.add(document.createNode(volume));
  writeDocument(tree, document);
  return true;
}

/** Adds the networks that the root of the file does not have. Returns false, and writes nothing, when the file has no place for them. */
export function addComposeNetworks(
  tree: Tree,
  networks: Record<string, Definition>,
): boolean {
  const text = tree.read(composePath, 'utf-8') ?? '';
  const document = parseDocument(text, asWritten);
  if (
    whyNotEditable(document, text) !== undefined ||
    !isMapOrEmpty(document.get('networks', true))
  )
    return false;
  const isMissing = (name: string) => !document.hasIn(['networks', name]);
  if (!Object.keys(networks).some(isMissing)) return true;
  addResources(document, 'networks', networks);
  writeDocument(tree, document);
  return true;
}

/** Gives a value of a service, at `path` from its name, the text `after` when it has the text `before` and no anchor, on it or above it, shares it with another service. The rest of the file stays as it is. */
export function replaceComposeValue(
  tree: Tree,
  path: string[],
  before: string,
  after: string,
): void {
  const text = tree.read(composePath, 'utf-8') ?? '';
  const document = parseDocument(text, {
    ...asWritten,
    keepSourceTokens: true,
  });
  if (document.errors.length > 0) return;
  const node = document.getIn(['services', ...path], true);
  if (!isScalar(node) || node.value !== before) return;
  const isShared = path.some((_, index) => {
    const own = document.getIn(['services', ...path.slice(0, index + 1)], true);
    return isNode(own) && !isAlias(own) && own.anchor !== undefined;
  });
  if (isShared) return;
  const token = node.srcToken;
  if (token === undefined)
    throw new Error(`${path.join('.')} has no source token.`);
  const start = token.offset;
  const end = start + CST.stringify(token).length;
  CST.setScalarValue(token, after, { afterKey: true });
  tree.write(
    composePath,
    text.slice(0, start) + CST.stringify(token) + text.slice(end),
  );
}

function addToService(
  document: Document,
  name: string,
  keys: Definition,
): boolean {
  const services = document.get('services', true);
  const service = document.getIn(['services', name], true);
  return (
    isMap(services) &&
    isMap(service) &&
    addMissing(service, valueNode(keys), services.anchor !== undefined)
  );
}

function addMissing(
  own: YAMLMap,
  next: YAMLMap,
  isParentShared: boolean,
): boolean {
  const isShared = isParentShared || own.anchor !== undefined;
  return next.items.every((item) => {
    const current = own.get(item.key, true);
    if (current === undefined) {
      // The aliases would get the key too, and a merge key can hold it already.
      if (isShared || own.has('<<')) return false;
      own.items.push(item);
      return true;
    }
    if (!isMap(item.value)) return true;
    return isMap(current) && addMissing(current, item.value, isShared);
  });
}

/** The services of compose.yml, with those that an alias or a merge key brings. */
export function readComposeServices(tree: Tree): Record<string, unknown> {
  const text = tree.read(composePath, 'utf-8') ?? '';
  return Object.fromEntries(readServices(text).flatMap(Object.entries));
}

/** The root keys of compose.yml, such as `name` and `volumes`. */
export function readComposeRoot(tree: Tree): Record<string, unknown> {
  const text = tree.read(composePath, 'utf-8') ?? '';
  return Object.fromEntries(readDocuments(text).flatMap(Object.entries));
}

/** The service and its parts as entries of `services`, for a person to paste. */
export function composeEntries(
  name: string,
  { profile = name, definition, parts = {} }: ServiceKeys,
): Record<string, Definition> {
  return {
    [name]: { profiles: [profile], ...definition },
    ...Object.fromEntries(
      Object.entries(parts).map(([part, { definition: keys }]) => [
        part,
        { profiles: [part], ...keys },
      ]),
    ),
  };
}

/**
 * Moves a service that a generator wrote as `before`, with its parts, to what
 * `service` says, and keeps its comments and each key that does not change.
 * Returns whether it is now so: false for a service that is missing, that a
 * person changed, or whose changed keys hold an anchor or lose a comment.
 */
export function moveComposeService(
  tree: Tree,
  service: Omit<ComposeService, 'generator'>,
  before: ServiceKeys,
): boolean {
  const { name, parts = {} } = service;
  const text = tree.read(composePath, 'utf-8') ?? '';
  // Stops at a file that is not valid YAML.
  readServices(text);
  const document = parseDocument(text, asWritten);
  if (whyNotEditable(document, text) !== undefined) return false;
  const services = document.get('services', true);
  if (!isMap(services)) return false;

  const written = serviceNodes(name, before);
  const nodes = serviceNodes(name, service);
  const isAs = (wanted: Map<string, YAMLMap>, part: string) =>
    isDeepStrictEqual(
      serviceValues(document, part),
      wanted.get(part)?.toJS(document),
    );
  if (nodes.keys().every((part) => isAs(nodes, part))) return true;
  if (!nodes.keys().every((part) => isAs(written, part))) return false;

  const own = services.get(name, true);
  if (!isMap(own)) return false;
  let position = services.items.findIndex(({ value }) => value === own);
  for (const [part, { comment, definition }] of Object.entries(parts)) {
    if (services.has(part)) continue;
    // The keys that the service gives up take their comments with them.
    const moved = new YAMLMap(document.schema);
    moved.items = own.items.filter(
      ({ key }) =>
        !Object.hasOwn(service.definition, String(key)) &&
        Object.hasOwn(definition, String(key)),
    );
    own.items = own.items.filter((item) => !moved.items.includes(item));
    const pair = servicePair(document, part, comment, moved);
    pair.key.spaceBefore = true;
    position += 1;
    services.items.splice(position, 0, pair);
  }
  for (const [part, node] of nodes) {
    const current = services.get(part, true);
    if (!isMap(current) || !merge(document, current, node)) return false;
  }
  writeDocument(tree, document);
  return true;
}

/** Gives a node the value of `next`, leaf by leaf. Returns false when a comment would go, or when an anchor would change the value of its aliases. */
function merge(document: Document, own: Node, next: Node): boolean {
  if (isDeepStrictEqual(own.toJS(document), next.toJS(document))) return true;
  if (isScalar(own) && isScalar(next) && own.anchor === undefined) {
    own.value = next.value;
    if (next.type !== undefined) own.type = next.type;
    return true;
  }
  if (isSeq(own) && isSeq(next) && own.anchor === undefined) {
    return (
      own.items.length === next.items.length &&
      own.items.every((item, index) => {
        const other = next.items[index];
        return isNode(item) && isNode(other) && merge(document, item, other);
      })
    );
  }
  if (!isMap(own) || !isMap(next) || own.anchor !== undefined) return false;
  const gone = own.items.filter(({ key }) => !next.has(key));
  if (gone.some(holdsText)) return false;
  own.items = own.items.filter((item) => !gone.includes(item));
  return next.items.every((item, index) => {
    const current = own.get(item.key, true);
    if (isSeq(current) && isMap(item.value)) {
      if (holdsText(new Pair(item.key, current))) return false;
      own.set(item.key, item.value);
      return true;
    }
    if (isNode(current) && isNode(item.value)) {
      return merge(document, current, item.value);
    }
    own.items.splice(index, 0, item);
    return true;
  });
}

/** Whether a key or its value holds a comment or an anchor. */
function holdsText({ key, value }: Pair): boolean {
  return [key, value].filter(isNode).some((node) => {
    let found = false;
    visit(node, (_, item) => {
      if (!isNode(item)) return;
      found ||=
        Boolean(item.comment) ||
        Boolean(item.commentBefore) ||
        (!isAlias(item) && item.anchor !== undefined);
    });
    return found;
  });
}

/** The service and its parts as nodes of the file, each with its own profile. */
function serviceNodes(name: string, keys: ServiceKeys): Map<string, YAMLMap> {
  return new Map(
    Object.entries(composeEntries(name, keys)).map(([part, entry]) => [
      part,
      valueNode(entry),
    ]),
  );
}

function valueNode(keys: Definition): YAMLMap {
  // Printed with the types of YAML first, so a string such as '3000' gets its quotes.
  return parseDocument<YAMLMap, false>(
    stringify(keys, { lineWidth: 0 }),
    asWritten,
  ).contents;
}

function serviceValues(document: Document, name: string): unknown {
  const node = document.getIn(['services', name], true);
  return isNode(node) ? node.toJS(document) : undefined;
}

function servicePair(
  document: Document,
  name: string,
  comment: string,
  node: YAMLMap,
) {
  const key = document.createNode(name);
  key.commentBefore = ` ${comment}`;
  return document.createPair(key, node);
}

function writeDocument(tree: Tree, document: Document): void {
  tree.write(
    composePath,
    document.toString({ lineWidth: 0, flowCollectionPadding: false }),
  );
}

function refuseOtherNames(tree: Tree, generator: string): void {
  const other = otherNames.find((path) => tree.exists(path));
  if (other === undefined) return;
  const [place, remedy] = tree.exists(composePath)
    ? [
        `there beside ${composePath}`,
        `Move what you need of it into ${composePath} and delete it`,
      ]
    : ['there', `Rename it to ${composePath}`];
  throw new ComposeFileError(
    `Docker Compose reads one file of the root, and ${other} is ${place}. ${remedy}, then run @zukhruf/nx:${generator} again.`,
  );
}

/** The services of each YAML document, with those that an alias or a merge key brings. */
function readServices(text: string): Record<string, unknown>[] {
  return readDocuments(text)
    .map((stack) => asRecord(stack['services']))
    .filter((services) => services !== undefined);
}

function readDocuments(text: string): Record<string, unknown>[] {
  try {
    const [error] = parseAllDocuments(text, asWritten).flatMap(
      (document) => document.errors,
    );
    if (error !== undefined) throw error;
    return parseAllDocuments(text, { ...asWritten, merge: true })
      .map((document) => asRecord(document.toJS({ maxAliasCount: -1 })))
      .filter((stack) => stack !== undefined);
  } catch (error) {
    throw new ComposeFileError(
      `${composePath} is not valid YAML: ${Error.isError(error) ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

function whyNotEditable(document: Document, text: string): string | undefined {
  const count = parseAllDocuments(text, asWritten).length;
  if (count > 1) return `it has ${count} YAML documents`;
  if (document.contents === null) return undefined;
  if (!isMap(document.contents)) return 'it is no map';
  const services = document.get('services', true);
  if (services === undefined) {
    return readServices(text).length > 0
      ? 'its services come from a merge key'
      : undefined;
  }
  if (isAlias(services)) return 'its services are an alias';
  if (isMapOrEmpty(services)) return undefined;
  return 'its services are no map';
}

function isMapOrEmpty(node: unknown): boolean {
  return node === undefined || isMap(node) || isNull(node);
}

function isNull(node: unknown): boolean {
  return (
    isScalar(node) &&
    node.type === 'PLAIN' &&
    /^(?:~|null|Null|NULL)?$/.test(String(node.value))
  );
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? { ...value }
    : undefined;
}
