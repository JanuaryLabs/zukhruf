import { isDeepStrictEqual } from 'node:util';

import {
  ChangeType,
  type StringChange,
  type Tree,
  applyChangesToString,
} from '@nx/devkit';
import {
  type Document,
  type Pair,
  type ParsedNode,
  type YAMLMap,
  isAlias,
  isMap,
  isScalar,
  isSeq,
  parseDocument,
  stringify,
} from 'yaml';

import {
  nxCacheEnvironment as environment,
  nxCacheInputs as inputs,
  nxCacheEnvironmentComment,
} from '../../generators/dokploy/files.ts';

const ciYml = '.github/workflows/ci.yml';

const setupWorkspace = 'JanuaryLabs/zukhruf/.github/actions/setup-workspace@';

const byHand = `give each job that calls setup-workspace and runs Nx tasks the environment ${JSON.stringify(environment)}, and its setup-workspace step the inputs ${JSON.stringify(inputs)}`;

type Node = ParsedNode | null;
type ParsedMap = YAMLMap<ParsedNode, Node>;
type ParsedPair = Pair<ParsedNode, Node>;

interface CiFile {
  text: string;
  /** What the text means, with each edit made so far. */
  document: Document;
  /** How many spaces the file indents a level by. */
  indent: number;
}

/**
 * #6678: each job of ci.yml that sets up the workspace with zukhruf's
 * setup-workspace and runs Nx tasks reads and writes the shared Nx cache: the
 * job names the nx-cache environment on a push, and setup-workspace gets the
 * cache's URL and token. A job that names another environment, or whose
 * setup-workspace inputs are an alias of a map that lacks the cache inputs or
 * are no map, stays as it is, and a next step gives the fix. The lines go into
 * the text, so the file keeps its comments and its format: the writer of yaml
 * moves a comment under an empty value, such as wait-all:, one level in
 * (#6858). The file is written only when its new text parses to what the edits
 * mean.
 */
export default function addNxRemoteCache(tree: Tree): {
  nextSteps: string[];
} {
  const text = tree.read(ciYml, 'utf-8');
  if (!text?.includes(setupWorkspace)) return { nextSteps: [] };
  const document = parseDocument(text);
  if (document.errors.length > 0) {
    return {
      nextSteps: [
        nextStep(
          `the file is not valid YAML, so nothing changed. Make it valid, then ${byHand}`,
        ),
      ],
    };
  }
  const jobs = document.get('jobs');
  if (!isMap<ParsedNode, Node>(jobs)) return { nextSteps: [] };
  const nextSteps: string[] = [];
  const changes: (StringChange | undefined)[] = [];

  for (const { key, value: job } of jobs.items) {
    if (!isMap<ParsedNode, Node>(job)) continue;
    const name = String(isScalar(key) ? key.value : key);
    const steps: unknown = job.get('steps');
    if (!isSeq(steps)) continue;
    const setup = steps.items.find(
      (step): step is ParsedMap =>
        isMap(step) && stepText(step, 'uses').startsWith(setupWorkspace),
    );
    if (
      setup === undefined ||
      !steps.items.some(
        (step) => isMap(step) && runsNxTasks(stepText(step, 'run')),
      )
    ) {
      continue;
    }
    const file = { text, document, indent: columnAt(text, key.range[0]) };
    changes.push(...wire(file, name, job, setup, nextSteps));
  }
  if (changes.length === 0) return { nextSteps };

  const edited = changes.every((change) => change !== undefined)
    ? applyChangesToString(text, changes)
    : undefined;
  if (edited !== undefined && means(edited, document)) {
    tree.write(ciYml, edited);
  } else {
    nextSteps.push(
      nextStep(
        `the lines of the Nx cache do not fit into the text of the file, so nothing changed. By hand, ${byHand}`,
      ),
    );
  }
  return { nextSteps };
}

/** Whether the text is valid YAML with the values of the document. */
function means(text: string, document: Document): boolean {
  const written = parseDocument(text);
  if (written.errors.length > 0) return false;
  // The default limit of 100 guards a server against a stranger's file, and this file is the
  // repo's own. Anchors that nest double the comparison at each level, so a limit stays.
  const options = { maxAliasCount: 10_000 };
  try {
    return isDeepStrictEqual(written.toJS(options), document.toJS(options));
  } catch (error) {
    // An alias with no anchor is no parse error, and yaml throws when it reads it,
    // as it does above the limit.
    if (error instanceof ReferenceError) return false;
    throw error;
  }
}

/**
 * The changes that add the environment and the inputs the job lacks, undefined
 * for one that does not fit, or none and a next step when it cannot get them.
 */
function wire(
  file: CiFile,
  name: string,
  job: ParsedMap,
  setup: ParsedMap,
  nextSteps: string[],
): (StringChange | undefined)[] {
  const { document } = file;
  const named = job.get('environment', true);
  if (named !== undefined && !sameValue(document, named, environment)) {
    nextSteps.push(
      nextStep(
        `job ${name} names another environment, so it gets no Nx cache. Make it name environment ${JSON.stringify(environment)} when only main may write the cache, and give setup-workspace the inputs ${JSON.stringify(inputs)}`,
      ),
    );
    return [];
  }
  const given = setup.get('with', true);
  if (isAlias(given) && !hasInputs(given.resolve(document))) {
    nextSteps.push(
      nextStep(
        `the setup-workspace inputs of job ${name} are an alias, so it gets no Nx cache. Add ${JSON.stringify(inputs)} to the anchored map, and give the job the environment ${JSON.stringify(environment)}`,
      ),
    );
    return [];
  }
  if (
    given !== undefined &&
    !isAlias(given) &&
    !isMap<ParsedNode, Node>(given)
  ) {
    nextSteps.push(
      nextStep(
        `the with of the setup-workspace step of job ${name} holds no inputs, so the job gets no Nx cache. Give that with the inputs ${JSON.stringify(inputs)}, and the job the environment ${JSON.stringify(environment)}`,
      ),
    );
    return [];
  }

  const changes = named === undefined ? [addEnvironment(file, job)] : [];
  if (given === undefined) {
    changes.push(addKeys(file, setup, { with: inputs }));
  } else if (!isAlias(given)) {
    const lacking = Object.entries(inputs).filter(
      ([input]) => !given.has(input),
    );
    if (lacking.length > 0) {
      changes.push(addKeys(file, given, Object.fromEntries(lacking)));
    }
  }
  return changes;
}

function addEnvironment(
  file: CiFile,
  job: ParsedMap,
): StringChange | undefined {
  return addKeys(
    file,
    job,
    { environment },
    {
      comment: nxCacheEnvironmentComment,
      below: job.items.find(
        ({ key }) => isScalar(key) && key.value === 'runs-on',
      ),
    },
  );
}

/**
 * Adds keys to a map of the document, and returns the change that adds them to
 * the text: on their own lines below one of the map's pairs. A map in braces
 * gets them behind its opening brace, with no comment. Returns undefined when
 * the text does not tell which side of the lines a comment belongs on.
 */
function addKeys(
  { text, indent }: CiFile,
  map: ParsedMap,
  keys: Record<string, unknown>,
  {
    comment = [],
    below = map.items.at(-1),
  }: { comment?: string[]; below?: ParsedPair | undefined } = {},
): StringChange | undefined {
  for (const [key, value] of Object.entries(keys)) map.setIn([key], value);
  if (map.flow || below === undefined) {
    const pairs = Object.entries(keys)
      .map(([key, value]) => ` ${key}: ${JSON.stringify(value)},`)
      .join('');
    return {
      type: ChangeType.Insert,
      index: (map.range?.[0] ?? 0) + 1,
      text: pairs,
    };
  }
  const lines = [
    ...comment.map((line) => `# ${line}`),
    ...stringify(keys, { indent, lineWidth: 0 }).trimEnd().split('\n'),
  ];
  // The range of a map or a block scalar also holds the line breaks below it.
  const end = text.slice(0, (below.value ?? below.key).range[1]).trimEnd();
  const column = columnAt(text, below.key.range[0]);
  // A comment that is indented deeper than the key belongs to the pair.
  const lastLineEnd = new RegExp(
    String.raw`\n(?!(?:[ \t]*\r?\n)* {${column + 1},}#)`,
    'g',
  );
  lastLineEnd.lastIndex = end.length;
  const lineEnd = lastLineEnd.exec(text)?.index ?? -1;
  // Below a list at the column of its key, a comment at that column can end the
  // list or belong to the next key.
  if (
    lineEnd !== -1 &&
    isSeq<ParsedNode>(below.value) &&
    columnAt(text, below.value.range[0]) === column &&
    text.startsWith(`${' '.repeat(column)}#`, lineEnd + 1)
  ) {
    return undefined;
  }
  // The last line can end with no line break, so the one above it gives the kind.
  const lineFeed = lineEnd === -1 ? text.lastIndexOf('\n') : lineEnd;
  const lineBreak = text[lineFeed - 1] === '\r' ? '\r\n' : '\n';
  const margin = ' '.repeat(column);
  return {
    type: ChangeType.Insert,
    index: lineEnd === -1 ? text.length : lineEnd + 1 - lineBreak.length,
    text: lines.map((line) => `${lineBreak}${margin}${line}`).join(''),
  };
}

/** How many characters stand before the offset on its line. */
function columnAt(text: string, offset: number): number {
  return offset - (text.lastIndexOf('\n', offset - 1) + 1);
}

function hasInputs(node: unknown): boolean {
  return isMap(node) && Object.keys(inputs).every((input) => node.has(input));
}

function sameValue(
  document: Document,
  node: unknown,
  expected: unknown,
): boolean {
  const resolved = isAlias(node) ? node.resolve(document) : node;
  return (
    isMap(resolved) &&
    JSON.stringify(resolved.toJSON()) === JSON.stringify(expected)
  );
}

/** The text of a key of a step, or none when the step has no text there. */
function stepText(step: YAMLMap, key: string): string {
  const value = step.get(key);
  return typeof value === 'string' ? value : '';
}

/**
 * Whether a run script starts Nx tasks: nx affected, run-many or run with a
 * target, or nx run <project>:<target>. nx show, nx sync:check and a --graph
 * print and run no task.
 */
function runsNxTasks(script: string): boolean {
  return script
    .replaceAll(/\\\n/g, ' ')
    .split(/\n|&&|\|\||[;|]/)
    .some((command) => {
      const nx = /\bnx\s+(affected|run-many|run)\b(.*)/.exec(command);
      if (nx === null) return false;
      const [, verb, rest = ''] = nx;
      if (/\s--graph\b/.test(rest)) return false;
      return (
        /\s(?:-t|--targets?)[\s=]/.test(rest) ||
        (verb === 'run' && /^\s+[^\s-]\S*:\S+/.test(rest))
      );
    });
}

function nextStep(step: string): string {
  return `add-nx-remote-cache: ${ciYml}: ${step} (#6678).`;
}
