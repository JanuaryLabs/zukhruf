import {
  type Tree,
  formatFiles,
  getProjects,
  joinPathFragments,
  readJson,
} from '@nx/devkit';
import { valid, validRange } from 'semver';

import { updateJsonIfChanged } from '../workspace.ts';

const name = 'open-opentelemetry-api-range';
const api = '@opentelemetry/api';

interface Manifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  overrides?: Record<string, unknown>;
}

/**
 * #9833: the OpenTelemetry API is one copy that the SDK and each traced library
 * meet in, and some of them, such as @ai-sdk/otel, pin it exactly. A host that
 * pins it too, or forces it with an override, stops npm from choosing a version
 * that they all take. In each package.json of the workspace an exact version
 * becomes the caret range of that version, and the root override goes. A range
 * stays. An override inside another package, or one that names no version, can
 * have a reason that no program sees, so it stays as a next step.
 */
export default async function openOpentelemetryApiRange(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const paths = new Set([
    'package.json',
    ...Array.from(getProjects(tree).values(), ({ root }) =>
      joinPathFragments(root, 'package.json'),
    ),
  ]);
  const nextSteps = [...paths]
    .filter((path) => tree.exists(path))
    .toSorted()
    .flatMap((path) => openRanges(tree, path));
  nextSteps.push(...openRootOverride(tree));
  await formatFiles(tree);
  return { nextSteps: nextSteps.map((step) => `${name}: ${step}`) };
}

function openRanges(tree: Tree, path: string): string[] {
  const moves: string[] = [];
  updateJsonIfChanged(tree, path, readJson<Manifest>(tree, path), (own) => {
    for (const section of ['dependencies', 'devDependencies'] as const) {
      const declared = own[section]?.[api];
      if (declared === undefined) continue;
      const version = valid(declared);
      if (version === null) continue;
      own[section] = { ...own[section], [api]: `^${version}` };
      moves.push(`${path} ${api} ${declared} -> ^${version}`);
    }
  });
  return moves;
}

/** npm reads only the overrides of the root package.json. */
function openRootOverride(tree: Tree): string[] {
  const steps: string[] = [];
  const manifest = readJson<Manifest>(tree, 'package.json');
  updateJsonIfChanged(tree, 'package.json', manifest, (own) => {
    const { [api]: version, ...others } = own.overrides ?? {};
    if (typeof version !== 'string' || validRange(version) === null) return;
    if (Object.keys(others).length === 0) delete own.overrides;
    else own.overrides = others;
    steps.push(`package.json overrides ${api} ${version} -> removed`);
  });
  const { overrides } = readJson<Manifest>(tree, 'package.json');
  const left = overridesOfApi(overrides, 'overrides');
  if (left.length > 0)
    steps.push(
      `package.json still overrides ${api} in ${left.join(' and ')}. Remove it by hand when npm install passes without it`,
    );
  return steps;
}

/** The place of each override that names the API, with a version in its key or not. */
function overridesOfApi(value: unknown, place: string): string[] {
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, entry]) => {
    const own = `${place}[${JSON.stringify(key)}]`;
    return key === api || key.startsWith(`${api}@`)
      ? [own]
      : overridesOfApi(entry, own);
  });
}
