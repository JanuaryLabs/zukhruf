import type { Tree } from '@nx/devkit';
import {
  type Scalar,
  type YAMLMap,
  isMap,
  isScalar,
  isSeq,
  parseDocument,
  visit,
} from 'yaml';

import {
  checkAndTestName,
  checkAndTestPath,
} from '../../generators/dokploy/files.ts';

const workflows = '.github/workflows';
const ciPath = `${workflows}/ci.yml`;
const ciName = 'CI';

/** What setup-workspace@main does itself since #9896. */
const redundantEnv = { npm_config_include: 'dev', NX_PARALLEL: '100%' };

const setupWorkspace =
  /^JanuaryLabs\/zukhruf\/\.github\/actions\/setup-workspace@(.+)$/;

/** `ci.yml` on its own or under .github/workflows, not the end of another name such as compose.ci.yml. */
const ciFileName =
  /(?<=\.github\/workflows\/|(?<![\w./-]))ci\.yml(?!\.?[\w-])/g;

/**
 * #9902: the CI workflow says what it does. A ci.yml whose name is CI becomes
 * check-and-test.yml with the name Check and test, and each workflow_run
 * trigger and each `ci.yml` in the workflows and in .github/zizmor.yml
 * follows: a deploy that starts on the old name never starts again, with no
 * error. setup-workspace@main installs the devDependencies and sets
 * NX_PARALLEL itself, so the workflows that call it drop both variables. The
 * edits are on the text, so each file keeps its comments and its format.
 */
export default function nameCiWorkflowCheckAndTest(tree: Tree): {
  nextSteps: string[];
} {
  if (tree.exists(checkAndTestPath)) {
    return {
      nextSteps: tree.exists(ciPath)
        ? [
            `name-ci-workflow-check-and-test: ${checkAndTestPath} and ${ciPath} are both there, so nothing changed. Keep one of them, and make each workflow_run trigger name it (#9902).`,
          ]
        : [],
    };
  }

  const ci = tree.read(ciPath, 'utf-8');
  const renames = ci !== null && parseDocument(ci).get('name') === ciName;
  if (renames) {
    edit(tree, ciPath, renameWorkflow);
    tree.rename(ciPath, checkAndTestPath);
    edit(tree, '.github/zizmor.yml', renameFile);
  }
  for (const file of tree.children(workflows)) {
    if (!/\.ya?ml$/.test(file)) continue;
    const path = `${workflows}/${file}`;
    if (renames) {
      edit(tree, path, (text) => renameFile(renameTrigger(text)));
    }
    edit(tree, path, dropRedundantEnv);
  }
  edit(tree, '.gitignore', ignoreCpuReport);
  return { nextSteps: [] };
}

function edit(tree: Tree, path: string, change: (text: string) => string) {
  const before = tree.read(path, 'utf-8');
  if (before === null) return;
  const after = change(before);
  if (after !== before) tree.write(path, after);
}

function renameFile(text: string): string {
  return text.replaceAll(ciFileName, 'check-and-test.yml');
}

function renameWorkflow(text: string): string {
  return renameScalars(text, [parseDocument(text).get('name', true)]);
}

function renameTrigger(text: string): string {
  const named = parseDocument(text).getIn(
    ['on', 'workflow_run', 'workflows'],
    true,
  );
  return renameScalars(text, isSeq(named) ? named.items : [named]);
}

/** Gives each of `nodes` that is the name CI the new name, inside the quotes it has. */
function renameScalars(text: string, nodes: unknown[]): string {
  return nodes
    .filter((node): node is Scalar => isScalar(node) && node.value === ciName)
    .map((node) => offsetOf(node))
    .toSorted((a, b) => b - a)
    .reduce(
      (result, start) =>
        result.slice(0, start) +
        result.slice(start).replace(ciName, checkAndTestName),
      text,
    );
}

function dropRedundantEnv(text: string): string {
  const root = parseDocument(text).contents;
  if (!isMap(root)) return text;
  const jobs = root.get('jobs');
  const owners = [
    root,
    ...(isMap(jobs) ? jobs.items : []).map((job) => job.value),
  ];
  for (const owner of owners) {
    if (!isMap(owner) || !setsUpWorkspace(owner)) continue;
    const env = owner.items.find(({ key }) => nameOf(key) === 'env');
    if (env === undefined || !isMap(env.value) || env.value.flow) continue;
    const redundant = redundantKey(env.value);
    if (redundant === undefined) continue;
    // One removal moves the positions of the rest, so the text is read again.
    return dropRedundantEnv(
      withoutKey(text, lineOf(text, env.key), env.value, redundant),
    );
  }
  return text;
}

/** Whether `owner` calls setup-workspace, each time at main: an older ref sets neither variable. */
function setsUpWorkspace(owner: YAMLMap): boolean {
  const refs: (string | undefined)[] = [];
  visit(owner, {
    Pair(_, { key, value }) {
      if (nameOf(key) !== 'uses' || !isScalar(value)) return;
      const call = setupWorkspace.exec(String(value.value));
      if (call !== null) refs.push(call[1]);
    },
  });
  return refs.length > 0 && refs.every((ref) => ref === 'main');
}

function redundantKey(env: YAMLMap): string | undefined {
  return Object.entries(redundantEnv).find(
    ([name, value]) => env.get(name) === value,
  )?.[0];
}

/**
 * The text without the line of `name`, without the comment that explains only
 * it, and without `env:` when no other key is left. That comment is the
 * paragraph directly above the line, or a paragraph above `env:` that names
 * the key.
 */
function withoutKey(
  text: string,
  envLine: number,
  env: YAMLMap,
  name: string,
): string {
  const lines = text.split('\n');
  const names = env.items.map(({ key }) => nameOf(key));
  const index = names.indexOf(name);
  const keyLine = lineOf(text, env.items[index]?.key);
  const others = names.filter((other) => other !== name);

  const aboveEnv = paragraphsAbove(lines, envLine);
  const keptAboveEnv = aboveEnv.paragraphs.filter(
    (paragraph) => !mentions(paragraph, [name]) || mentions(paragraph, others),
  );
  const aboveKey = paragraphsAbove(lines, keyLine);
  const keptAboveKey = aboveKey.paragraphs.filter(
    (paragraph, position, { length }) =>
      position < length - 1 || mentions(paragraph, names.slice(index + 1)),
  );

  const before = [
    ...lines.slice(0, aboveEnv.start),
    ...joined(keptAboveEnv, lines[envLine]),
    ...(others.length > 0 ? [lines[envLine]] : []),
    ...lines.slice(envLine + 1, aboveKey.start),
    ...joined(keptAboveKey, lines[keyLine]),
  ];
  const after = lines.slice(keyLine + 1);
  if (others.length === 0 && before.at(-1) === '' && after[0] === '') {
    after.shift();
  }
  return [...before, ...after].join('\n');
}

/** The comment that ends right above `line`, split at each bare `#`. */
function paragraphsAbove(
  lines: string[],
  line: number,
): { start: number; paragraphs: string[] } {
  let start = line;
  while (/^\s*#/.test(lines[start - 1] ?? '')) start -= 1;
  const comment = lines.slice(start, line).join('\n');
  return {
    start,
    paragraphs: comment === '' ? [] : comment.split(/\n[ \t]*#[ \t]*\n/),
  };
}

/** The paragraphs with a bare `#` between them, at the indent of `line`. */
function joined(paragraphs: string[], line = ''): string[] {
  const indent = /^\s*/.exec(line)?.[0] ?? '';
  return paragraphs.length === 0 ? [] : [paragraphs.join(`\n${indent}#\n`)];
}

function mentions(paragraph: string, names: string[]): boolean {
  return names.some((name) => new RegExp(`\\b${name}\\b`).test(paragraph));
}

function nameOf(key: unknown): string {
  return String(isScalar(key) ? key.value : key);
}

function offsetOf(node: unknown): number {
  return (isScalar(node) ? node.range?.[0] : undefined) ?? 0;
}

function lineOf(text: string, node: unknown): number {
  return text.slice(0, offsetOf(node)).split('\n').length - 1;
}

function ignoreCpuReport(text: string): string {
  const lines = text.split('\n');
  const report = lines.indexOf('test-results.xml');
  if (report === -1 || lines.includes('test-cpu.jsonl')) return text;
  return lines.toSpliced(report + 1, 0, 'test-cpu.jsonl').join('\n');
}
