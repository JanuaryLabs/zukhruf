import { type Tree, formatFiles } from '@nx/devkit';
import {
  type Document,
  type YAMLMap,
  isAlias,
  isMap,
  isScalar,
  isSeq,
  parseDocument,
} from 'yaml';

import {
  nxCacheEnvironment as environment,
  nxCacheInputs as inputs,
  nxCacheEnvironmentComment,
} from '../../generators/dokploy/files.ts';

const ciYml = '.github/workflows/ci.yml';

const setupWorkspace =
  /^JanuaryLabs\/zukhruf\/\.github\/actions\/setup-workspace@/;

const environmentComment = nxCacheEnvironmentComment
  .map((line) => ` ${line}`)
  .join('\n');

/**
 * #6678: each job of ci.yml that sets up the workspace with zukhruf's
 * setup-workspace and runs Nx tasks reads and writes the shared Nx cache: the
 * job names the nx-cache environment on a push, and setup-workspace gets the
 * cache's URL and token. A job that names another environment, or whose
 * setup-workspace inputs are an alias of a map that lacks the cache inputs,
 * stays as it is, and a next step gives the fix.
 */
export default async function addNxRemoteCache(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const text = tree.read(ciYml, 'utf-8');
  if (text === null) return { nextSteps: [] };
  const document = parseDocument(text);
  const jobs = document.get('jobs');
  if (!isMap(jobs)) return { nextSteps: [] };
  const nextSteps: string[] = [];

  let changed = false;
  for (const { key, value: job } of jobs.items) {
    if (!isMap(job)) continue;
    const name = String(isScalar(key) ? key.value : key);
    const steps = job.get('steps');
    if (!isSeq(steps)) continue;
    const setup = steps.items.find(
      (step): step is YAMLMap =>
        isMap(step) && setupWorkspace.test(stepText(step, 'uses')),
    );
    if (
      setup === undefined ||
      !steps.items.some(
        (step) => isMap(step) && runsNxTasks(stepText(step, 'run')),
      )
    ) {
      continue;
    }
    changed = wire(document, name, job, setup, nextSteps) || changed;
  }

  if (!changed) return { nextSteps };
  tree.write(ciYml, document.toString({ lineWidth: 0 }));
  await formatFiles(tree);
  return { nextSteps };
}

/**
 * Adds the environment and the inputs the job lacks, or a next step when it
 * cannot. Returns whether it changed the job.
 */
function wire(
  document: Document,
  name: string,
  job: YAMLMap,
  setup: YAMLMap,
  nextSteps: string[],
): boolean {
  const named = job.get('environment', true);
  if (named !== undefined && !sameValue(document, named, environment)) {
    nextSteps.push(
      nextStep(
        `job ${name} names another environment, so it gets no Nx cache. Make it name environment ${JSON.stringify(environment)} when only main may write the cache, and give setup-workspace the inputs ${JSON.stringify(inputs)}`,
      ),
    );
    return false;
  }
  const given = setup.get('with', true);
  if (isAlias(given)) {
    if (hasInputs(given.resolve(document))) {
      return addEnvironment(document, job, named);
    }
    nextSteps.push(
      nextStep(
        `the setup-workspace inputs of job ${name} are an alias, so it gets no Nx cache. Add ${JSON.stringify(inputs)} to the anchored map`,
      ),
    );
    return false;
  }
  let changed = addEnvironment(document, job, named);
  if (given === undefined) {
    setup.set('with', document.createNode(inputs));
    return true;
  }
  if (!isMap(given)) return changed;
  for (const [input, value] of Object.entries(inputs)) {
    if (given.has(input)) continue;
    given.set(input, value);
    changed = true;
  }
  return changed;
}

function addEnvironment(
  document: Document,
  job: YAMLMap,
  named: unknown,
): boolean {
  if (named !== undefined) return false;
  const pair = document.createPair('environment', environment);
  if (isScalar(pair.key)) pair.key.commentBefore = environmentComment;
  const runsOn = job.items.findIndex(
    ({ key }) => isScalar(key) && key.value === 'runs-on',
  );
  job.items.splice(runsOn + 1, 0, pair);
  return true;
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
