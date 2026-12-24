import type { Tree } from '@nx/devkit';
import {
  type Alias,
  type Pair,
  type ParsedNode,
  type YAMLMap,
  isAlias,
  isMap,
  isScalar,
  parseDocument,
  visit,
} from 'yaml';

const workflows = '.github/workflows';
const affectedRange = 'JanuaryLabs/zukhruf/.github/actions/affected-range@';
const input = 'tested-tags';
const namesInput = /\btested-tags\b/;

/** Matches a comment that names an input the action still has, also one that is commented out. */
const namesOtherInput = /\b(?:workflow-id|last-successful-event)\b/;

/** What npm-release wrote in the comment of the concurrency group until #8378. */
const generatedComment = "so no tag moves that base (tested-tags: '')";

type Node = ParsedNode | null;
type Inputs = YAMLMap<ParsedNode, Node>;

/**
 * #10192: affected-range has no input tested-tags since #8378, so each step
 * that gives it one shows "Unexpected input(s)" in every run. An empty value
 * asked for the base that the action always takes now, so it goes. A value
 * asked for a tag as the base, which the action no longer does, so the repo
 * decides. A step at a ref other than main stays: an older action has the
 * input there, and takes a release tag as the base without it. The edits are
 * cuts in the text at the positions that yaml gives, so each file keeps its
 * comments and its format.
 */
export default function deleteTestedTagsFromAffectedRange(tree: Tree): {
  nextSteps: string[];
} {
  const nextSteps: string[] = [];
  for (const file of tree.children(workflows)) {
    if (!/\.ya?ml$/.test(file)) continue;
    const path = `${workflows}/${file}`;
    const before = tree.read(path, 'utf-8');
    if (!before?.includes(input)) continue;
    if (parseDocument(before).errors.length > 0) {
      if (before.includes(affectedRange)) {
        nextSteps.push(
          `delete-tested-tags-from-affected-range: ${path} is not valid YAML, so nothing changed there. Delete ${input} from each step that uses affected-range@main, which no longer has that input (#10192).`,
        );
      }
      continue;
    }

    const edited = testedTags(before)
      .filter(isRemovable)
      // The last step first, so the positions of the others stay right.
      .reduceRight(withoutInput, before);
    const kept = testedTags(edited);
    // The comment is still right while a step keeps the input.
    tree.write(
      path,
      kept.length > 0
        ? edited
        : edited.replaceAll(generatedComment, 'so no tag moves that base'),
    );
    nextSteps.push(...kept.map((found) => nextStep(path, edited, found)));
  }
  return { nextSteps };
}

interface TestedTags {
  /** What the step pins the action to. */
  ref: string;
  step: Inputs;
  with: Pair<ParsedNode, Node>;
  inputs: Inputs;
  pair: Pair<ParsedNode, Node>;
  /** The alias through which the step reads its uses, its with or the input. */
  alias: Alias.Parsed | undefined;
}

/** The input tested-tags of each affected-range step, in the order of the text. */
function testedTags(text: string): TestedTags[] {
  const found: TestedTags[] = [];
  const document = parseDocument(text);
  const resolved = (node: Node | undefined) =>
    isAlias(node) ? node.resolve(document) : node;
  visit(document, {
    Map(_, step) {
      if (!isMap<ParsedNode, Node>(step)) return;
      const action = findPair(step, 'uses')?.value;
      const uses = resolved(action);
      const call = isScalar(uses) ? String(uses.value) : '';
      if (!call.startsWith(affectedRange)) return;
      const given = findPair(step, 'with');
      const inputs = resolved(given?.value);
      if (!given || !isMap<ParsedNode, Node>(inputs)) return;
      const pair = findPair(inputs, input);
      if (!pair) return;
      found.push({
        ref: call.slice(affectedRange.length),
        step,
        with: given,
        inputs,
        pair,
        alias: [action, given.value, pair.value].find((node) => isAlias(node)),
      });
    },
  });
  return found;
}

function findPair(map: Inputs, name: string) {
  return map.items.find(({ key }) => isScalar(key) && key.value === name);
}

/** Whether main runs the step, the value is empty, and no alias reads or gives it. */
function isRemovable({ ref, alias, inputs, pair }: TestedTags): boolean {
  const anchored =
    inputs.anchor !== undefined || pair.value?.anchor !== undefined;
  return (
    ref === 'main' && alias === undefined && isEmpty(pair.value) && !anchored
  );
}

function isEmpty(value: Node): boolean {
  return (
    value === null ||
    (isScalar(value) && (value.value === '' || value.value === null))
  );
}

/** What the repo does by hand about an input that stays. */
function nextStep(
  path: string,
  text: string,
  { ref, alias, pair }: TestedTags,
): string {
  const lineAt = ([offset]: ParsedNode['range']) =>
    text.slice(0, offset).split('\n').length;
  const place = `delete-tested-tags-from-affected-range: ${path}:${lineAt((alias ?? pair.key).range)}`;
  const base =
    'the base is the commit of the last successful run of the workflow, never a tag';
  if (ref !== 'main') {
    return `${place} gives affected-range@${ref} the input ${input}, and an older action still has it, so the line stays. Delete ${input} when the step moves to @main, which no longer has it (#10192).`;
  }
  if (alias) {
    return `${place} is in an affected-range step that reads the alias *${alias.source}, so nothing changed for that step: another step can read the same lines. Its input ${input}, on line ${lineAt(pair.key.range)}, is one that the action no longer has: ${base}. When that base is right for the step, write out what the alias stands for, without ${input} (#10192).`;
  }
  if (!isEmpty(pair.value)) {
    return `${place} gives affected-range the input ${input} with a value, so the base was a release tag. The action no longer has that input: ${base}. The line stays. Decide whether that base is right for the step, then delete the line (#10192).`;
  }
  return `${place} gives affected-range the input ${input}, which it no longer has. Its value is empty, but an alias elsewhere can need the anchor on it or on its with, so the line stays. Move the anchor first, then delete the line (#10192).`;
}

/**
 * The text without the input, and without `with` when it has no other input.
 * The comment paragraph directly above the input goes too, because it explains
 * the input, and so does a paragraph above `with` that names the input. A
 * paragraph that names another input of the action stays. Of two blank lines
 * that meet where `with` was, one goes. The lowest cut comes first, so the
 * positions above it stay right.
 */
function withoutInput(text: string, found: TestedTags): string {
  const { step, with: given, inputs, pair } = found;
  const alone = inputs.items.length === 1;
  if (step.flow) {
    return alone
      ? withoutFlowPair(text, step, given)
      : withoutFlowPair(text, inputs, pair);
  }

  const withStart = given.key.range[0];
  const withLine = lineStart(text, withStart);
  let edited: string;
  if (inputs.flow) {
    edited = alone
      ? cut(text, withLine, nextLine(text, pairEnd(text, given)))
      : withoutFlowPair(text, inputs, pair);
  } else {
    const inputLine = lineStart(text, pair.key.range[0]);
    edited = withoutParagraphs(
      cut(text, inputLine, nextLine(text, pairEnd(text, pair))),
      inputLine,
      (_, isLast) => isLast,
    );
    if (alone) edited = cut(edited, withLine, nextLine(edited, withStart));
  }

  // The first key of a step stands behind its dash, which the next key takes,
  // and a comment above that line explains the step.
  const dash = text.slice(withLine, withStart);
  if (dash.trim() !== '') {
    return alone
      ? edited.slice(0, withLine) + dash + edited.slice(withLine).trimStart()
      : edited;
  }
  const cleaned = withoutParagraphs(edited, withLine, (paragraph) =>
    namesInput.test(paragraph),
  );
  if (!alone) return cleaned;
  const below = text.length - nextLine(text, pairEnd(text, given));
  return withoutDoubleBlank(cleaned, cleaned.length - below);
}

/** The text without the blank line above `line`, when `line` is blank too or the text ends there. */
function withoutDoubleBlank(text: string, line: number): string {
  const above = lineStart(text, line - 1);
  return text.slice(above, nextLine(text, line)).trim() === ''
    ? cut(text, above, line)
    : text;
}

/** The text without a pair of a map in braces: without its lines when nothing else is on them, else without the pair alone. */
function withoutFlowPair(
  text: string,
  map: Inputs,
  pair: Pair<ParsedNode, Node>,
): string {
  const start = pair.key.range[0];
  const line = lineStart(text, start);
  const end = pairEnd(text, pair);
  const comma = /^(?:\s|#[^\n]*\n)*,/.exec(text.slice(end))?.[0] ?? '';
  const commaEnd = end + comma.length;
  if (commaEnd > nextLine(text, end)) {
    return withoutPairAboveComma(text, start, end, commaEnd);
  }
  const lineEnd = nextLine(text, commaEnd);
  if (
    text.slice(line, start).trim() === '' &&
    /^\s*(?:#.*)?$/.test(text.slice(commaEnd, lineEnd).trimEnd())
  ) {
    return cut(text, line, lineEnd);
  }

  const index = map.items.indexOf(pair);
  const previous = map.items[index - 1];
  if (previous && pairEnd(text, previous) > line) {
    return cut(text, pairEnd(text, previous), end);
  }
  const next = map.items[index + 1];
  return next && next.key.range[0] < lineEnd
    ? cut(text, start, next.key.range[0])
    : cut(text, start, commaEnd);
}

/**
 * The text without a pair whose comma stands on a line below it. A comment
 * between the two explains the key behind the comma, so it stays.
 */
function withoutPairAboveComma(
  text: string,
  start: number,
  end: number,
  commaEnd: number,
): string {
  const line = lineStart(text, start);
  const before = text.slice(line, start).trim();
  // The comma in front of the pair goes with its line, so the one below stays.
  if (before === ',') return cut(text, line, nextLine(text, end));

  const behindComma = text.slice(commaEnd);
  const kept = text.slice(0, commaEnd - 1) + behindComma.trimStart();
  return before === ''
    ? cut(kept, line, nextLine(kept, end))
    : cut(kept, start, end);
}

/**
 * The text without each paragraph that `goes` picks from the comment directly
 * above `line`, except one that names another input of the action. A bare `#`
 * separates two paragraphs.
 */
function withoutParagraphs(
  text: string,
  line: number,
  goes: (paragraph: string, isLast: boolean) => boolean,
): string {
  // A line that starts with # inside the value above is no comment.
  let valueEnd = 0;
  visit(parseDocument(text), {
    Scalar(_, { range }) {
      if (range && range[1] <= line) valueEnd = range[1];
    },
  });
  const lines = text.slice(nextLine(text, valueEnd - 1), line).split(/(?<=\n)/);
  const comment = lines
    .slice(lines.findLastIndex((above) => !/^\s*#/.test(above)) + 1)
    .join('');

  // The bare lines are captured, so they stand between the paragraphs.
  const parts = comment.split(
    /(?<=\n)((?:[ \t]*#[ \t]*\r?\n)+)(?=[ \t]*#[ \t]*\S)/,
  );
  const kept = parts
    .map((paragraph, index) => ({ paragraph, separator: parts[index - 1] }))
    .filter(
      ({ paragraph }, index) =>
        index % 2 === 0 &&
        (namesOtherInput.test(paragraph) ||
          !goes(paragraph, index === parts.length - 1)),
    )
    .flatMap(({ paragraph, separator }) => [separator, paragraph])
    // The first paragraph that stays has nothing above to be separate from.
    .slice(1);
  return (
    text.slice(0, line - comment.length) + kept.join('') + text.slice(line)
  );
}

function cut(text: string, start: number, end: number): string {
  return text.slice(0, start) + text.slice(end);
}

function lineStart(text: string, offset: number): number {
  return text.lastIndexOf('\n', offset - 1) + 1;
}

function nextLine(text: string, offset: number): number {
  const lineEnd = text.indexOf('\n', offset);
  return lineEnd === -1 ? text.length : lineEnd + 1;
}

/** Where the text of the pair ends. The range of an empty block scalar also holds the blank lines below it. */
function pairEnd(text: string, { key, value }: Pair<ParsedNode, Node>): number {
  const [start, end] = (value ?? key).range;
  return start + text.slice(start, end).trimEnd().length;
}
