import {
  type Tree,
  formatFiles,
  readJson,
  visitNotIgnoredFiles,
} from '@nx/devkit';

import { parsePin } from '../pin.ts';
import { sourceFiles, updateJsonIfChanged } from '../workspace.ts';

const name = 'move-chaos-to-testrig';

const FROM = '@zukhruf/chaos';
const TO = '@testrig/chaos';
/** The first release of the package under its new name. */
const VERSION = '0.1.2';

/** The old name as a whole word: a subpath follows it, or the text around it. */
const NAMED = /@zukhruf\/chaos(?![\w-])/g;

const DOCUMENT = /\.(?:mdx?|jsonc?|ya?ml)$/;

/** The plan that `nx migrate` writes for its run, with the description of each migration. */
const PLAN = 'migrations.json';

const sections = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const;

type Manifest = Partial<
  Record<(typeof sections)[number], Record<string, string>>
>;

/**
 * #9618: @zukhruf/chaos is @testrig/chaos, from the testrig repo, with the
 * same exports. The rename is a copy of move-parameterized-test-to-testrig
 * (docs/copied-code.md), which gave the pre-push hook the scope @testrig.
 */
export default async function moveChaosToTestrig(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  for (const path of sourceFiles(tree)) {
    const before = tree.read(path, 'utf8') ?? '';
    const after = before.replaceAll(NAMED, TO);
    if (after !== before) tree.write(path, after);
  }
  const documents: string[] = [];
  visitNotIgnoredFiles(tree, '', (path) => {
    const file = path.slice(path.lastIndexOf('/') + 1);
    if (path === PLAN || file === 'package-lock.json') return;
    if (!DOCUMENT.test(file)) return;
    if (file === 'package.json') movePin(tree, path);
    if ((tree.read(path, 'utf8') ?? '').includes(FROM)) documents.push(path);
  });
  await formatFiles(tree);
  if (documents.length === 0) return { nextSteps: [] };
  return {
    nextSteps: [
      `${name}: these files still name ${FROM}, which is ${TO} now; change each one that does not record the past: ${documents.toSorted().join(', ')}`,
    ],
  };
}

/** In each section, the new name takes the place of the old one, in the order that npm writes. */
function movePin(tree: Tree, path: string): void {
  updateJsonIfChanged(
    tree,
    path,
    readJson<Manifest>(tree, path),
    (manifest) => {
      for (const section of sections) {
        const { [FROM]: range, ...rest } = manifest[section] ?? {};
        if (range === undefined) continue;
        const operator = parsePin(range)?.operator ?? '^';
        manifest[section] = Object.fromEntries(
          Object.entries({ [TO]: `${operator}${VERSION}`, ...rest }).toSorted(
            ([a], [b]) => a.localeCompare(b, 'en'),
          ),
        );
      }
    },
  );
}
