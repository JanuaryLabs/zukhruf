import type { Tree } from '@nx/devkit';
import {
  type Document,
  YAMLMap,
  isAlias,
  isMap,
  isScalar,
  parseAllDocuments,
  parseDocument,
  stringify,
} from 'yaml';

export const composePath = 'compose.yml';

export interface ComposeService {
  name: string;
  generator: string;
  /** The keys of the service, without `profiles`. */
  definition: Record<string, unknown>;
}

/** `${NAME:?…}` or `${NAME?…}`, also inside the default of another variable; `$${` is Compose's escape of a literal `${`. */
const requiredVariable = /(?<!\$)\$\{\w+:?\?[^}]*\}/;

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

/** Keeps all that a person wrote: a service of that name stays and is returned (ADR 0043 decision 7). */
export function addComposeService(
  tree: Tree,
  service: ComposeService,
): { existing?: unknown } {
  const { name, generator, definition } = service;
  refuseOtherNames(tree, generator);
  const text = tree.read(composePath, 'utf-8') ?? '';
  const existing = readServices(text).find((services) =>
    Object.hasOwn(services, name),
  );
  if (existing !== undefined) return { existing: existing[name] };

  const placeholder = requiredVariable.exec(JSON.stringify(definition))?.[0];
  if (placeholder !== undefined) {
    throw new Error(
      `The service ${name} has ${placeholder}. Compose refuses the whole ${composePath} when a required variable is missing, also when the profile of the service is off. Give the variable a default, or name it with no value under environment.`,
    );
  }

  const document = parseDocument(text, asWritten);
  const cause = whyNotEditable(document, text);
  if (cause !== undefined) {
    throw new ComposeFileError(
      `${composePath} cannot get the service ${name}, because ${cause}. Add the service by hand.`,
    );
  }

  // Printed with the types of YAML first, so a string such as '3000' gets its quotes.
  const added = parseDocument<YAMLMap>(
    stringify(
      { [name]: { profiles: [name], ...definition } },
      { lineWidth: 0 },
    ),
    asWritten,
  ).contents?.items[0];
  if (added === undefined) throw new Error(`The service ${name} is empty.`);
  const key = document.createNode(name);
  key.commentBefore = ` @zukhruf/nx:${generator} adds this service when it is missing, and keeps the one that is here.`;
  added.key = key;

  const services = document.get('services', true);
  if (isMap(services)) {
    key.spaceBefore = true;
  } else {
    const empty = new YAMLMap(document.schema);
    if (isScalar(services)) empty.commentBefore = services.comment ?? null;
    document.set('services', empty);
  }
  document.addIn(['services'], added);
  tree.write(
    composePath,
    document.toString({ lineWidth: 0, flowCollectionPadding: false }),
  );
  return {};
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
  try {
    const [error] = parseAllDocuments(text, asWritten).flatMap(
      (document) => document.errors,
    );
    if (error !== undefined) throw error;
    return parseAllDocuments(text, { ...asWritten, merge: true })
      .map((document) => asRecord(document.toJS({ maxAliasCount: -1 })))
      .map((stack) => asRecord(stack?.['services']))
      .filter((services) => services !== undefined);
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
  if (isMap(services) || isNull(services)) return undefined;
  return 'its services are no map';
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
