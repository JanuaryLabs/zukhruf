import type { JsonData } from '@zukhruf/python';

import type { Comparer } from '../../scoring/comparer.ts';
import type { Case } from '../scoring/case.ts';
import type { Agreement } from './alignment.ts';
import { ComparisonSpec } from './comparison-spec.ts';
import { Comparison } from './comparison.ts';
import { Field, type FieldStep } from './field.ts';
import { type Item, ItemPairs, type Pair } from './item-pairs.ts';
import { actualData } from './json-value.ts';
import type { Leaf, LeafPair, PairedCategory } from './leaf-pair.ts';
import { Path, type Step } from './path.ts';

// What the walk of one actual value and one expected value finds.
type Found = {
  readonly category: (
    actual: Leaf,
    expected: Leaf,
    field: Field,
  ) => PairedCategory;
  readonly leaves: LeafPair[];
  readonly actualPaths: Path[];
  readonly arrays: ItemPairs[];
};

// Walks an actual value and the expected value of its case side by side, as
// the spec says, and gives their Comparison. Objects line up by key, and the
// items of an array pair by the alignment of its field. Every other value is
// a leaf, null too unless the spec reads null as missing; the comparator and
// the nearness of its field give the pair its MUC-5 scoring category.
// A value at the root is no leaf, so an actual value that is not an object or
// an array has no leaves. Where the two sides differ in kind, each side is
// walked alone. An excluded field adds no leaf pair and no item pairs, but its
// actual values still have their fields. An actual text is read as
// json.loads reads it; an actual JsonValue stays as it is.
export class TreeWalk implements Comparer<Case, Comparison> {
  readonly #spec: ComparisonSpec;

  constructor(spec = new ComparisonSpec()) {
    this.#spec = spec;
  }

  compare(actual: unknown, testCase: Case): Comparison {
    const data = actualData(actual);
    const found = TreeWalk.#nothingFound(this.#category);
    this.#walk(
      data,
      testCase.expected,
      new Path([]),
      new Path([]),
      new Field([]),
      found,
    );
    return new Comparison(
      testCase,
      data,
      found.leaves,
      found.actualPaths,
      found.arrays,
    );
  }

  // The expected side goes first at each step, so the expected leaves come in
  // the order of the expected value, as evaluate.py reads them.
  #walk(
    actual: JsonData | undefined,
    expected: JsonData | undefined,
    actualPath: Path,
    expectedPath: Path,
    field: Field,
    found: Found,
  ): void {
    if (this.#spec.excludes(field)) {
      TreeWalk.#actualPaths(actual, actualPath, found);
      return;
    }
    const root = field.steps.length === 0;
    if (actual !== undefined && !root) found.actualPaths.push(actualPath);
    if (actual instanceof Map && expected instanceof Map)
      this.#object(actual, expected, actualPath, expectedPath, field, found);
    else if (Array.isArray(actual) && Array.isArray(expected))
      this.#array(actual, expected, actualPath, expectedPath, field, found);
    else this.#apart(actual, expected, actualPath, expectedPath, field, found);
    if (root) return;
    const expectedLeaf = this.#leaf(expected, expectedPath);
    const actualLeaf = this.#leaf(actual, actualPath);
    if (expectedLeaf !== undefined && actualLeaf !== undefined)
      found.leaves.push({
        category: found.category(actualLeaf, expectedLeaf, field),
        expected: expectedLeaf,
        actual: actualLeaf,
      });
    else if (expectedLeaf !== undefined)
      found.leaves.push({ category: 'missed', expected: expectedLeaf });
    else if (actualLeaf !== undefined)
      found.leaves.push({ category: 'spurious', actual: actualLeaf });
  }

  // Correct when the comparator of the field agrees; else partial when the
  // nearness of the field agrees, MUC-5's near match; else incorrect.
  readonly #category = (
    actual: Leaf,
    expected: Leaf,
    field: Field,
  ): PairedCategory => {
    if (this.#agreement(actual, expected, field) === 'correct')
      return 'correct';
    return this.#spec.nearOf(field).agrees(actual.value, expected.value)
      ? 'partial'
      : 'incorrect';
  };

  // The alignment scores a candidate pair of items by its correct leaves only,
  // so its walk does not ask the nearness: a partial leaf counts as incorrect
  // there, and those pairs never leave #agreeingLeaves.
  readonly #agreement = (
    actual: Leaf,
    expected: Leaf,
    field: Field,
  ): PairedCategory =>
    this.#spec.comparatorOf(field).agrees(actual.value, expected.value)
      ? 'correct'
      : 'incorrect';

  #object(
    actual: Map<string, JsonData>,
    expected: Map<string, JsonData>,
    actualPath: Path,
    expectedPath: Path,
    field: Field,
    found: Found,
  ): void {
    for (const [key, value] of expected)
      this.#walk(
        actual.get(key),
        value,
        actualPath.child(key),
        expectedPath.child(key),
        field.child(key),
        found,
      );
    for (const [key, value] of actual)
      if (!expected.has(key))
        this.#walk(
          value,
          undefined,
          actualPath.child(key),
          expectedPath.child(key),
          field.child(key),
          found,
        );
  }

  // The expected items in their order, each with the actual item that the
  // alignment pairs with it, then the actual items without a pair.
  #array(
    actual: readonly JsonData[],
    expected: readonly JsonData[],
    actualPath: Path,
    expectedPath: Path,
    field: Field,
    found: Found,
  ): void {
    const item = field.child(Field.item);
    const agreement: Agreement = {
      count: (actualItem, expectedItem) =>
        this.#agreeingLeaves(actualItem, expectedItem, item),
    };
    const expectedOf = new Map(
      this.#spec.alignmentOf(field).pairs(actual, expected, agreement),
    );
    const actualItems = TreeWalk.#items(actual, actualPath);
    const expectedItems = TreeWalk.#items(expected, expectedPath);
    const actualOf = new Map<number, Item>();
    for (const [index, actualItem] of actualItems.entries()) {
      const expectedIndex = expectedOf.get(index);
      if (expectedIndex !== undefined) actualOf.set(expectedIndex, actualItem);
    }
    // The alignment pairs the items in their slots, so a null by position
    // does not move the pairs after it; then a pair with a null side keeps
    // its other side as an unpaired item.
    const pairs = expectedItems.flatMap((expectedItem, index): Pair[] => {
      const actualItem = actualOf.get(index);
      return actualItem !== undefined &&
        this.#isItem(actualItem) &&
        this.#isItem(expectedItem)
        ? [{ actual: actualItem, expected: expectedItem }]
        : [];
    });
    const paired = new Set(
      pairs.flatMap((pair) => [pair.actual, pair.expected]),
    );
    const unpaired = (items: readonly Item[]) =>
      items.filter((one) => this.#isItem(one) && !paired.has(one));
    found.arrays.push(
      new ItemPairs(
        field,
        pairs,
        unpaired(actualItems),
        unpaired(expectedItems),
      ),
    );
    for (const [index, value] of expected.entries()) {
      const actualItem = actualOf.get(index);
      this.#walk(
        actualItem?.value,
        value,
        actualItem?.path ?? actualPath.child(index),
        expectedPath.child(index),
        item,
        found,
      );
    }
    for (const [index, value] of actual.entries())
      if (!expectedOf.has(index))
        this.#walk(
          value,
          undefined,
          actualPath.child(index),
          expectedPath.child(index),
          item,
          found,
        );
  }

  // Two values of different kinds: each side is walked alone. An array on
  // one side has its items, and the other side has none.
  #apart(
    actual: JsonData | undefined,
    expected: JsonData | undefined,
    actualPath: Path,
    expectedPath: Path,
    field: Field,
    found: Found,
  ): void {
    if (Array.isArray(actual) || Array.isArray(expected))
      found.arrays.push(
        new ItemPairs(
          field,
          [],
          this.#presentItems(actual, actualPath),
          this.#presentItems(expected, expectedPath),
        ),
      );
    for (const [step, fieldStep, value] of TreeWalk.#children(expected))
      this.#walk(
        undefined,
        value,
        actualPath.child(step),
        expectedPath.child(step),
        field.child(fieldStep),
        found,
      );
    for (const [step, fieldStep, value] of TreeWalk.#children(actual))
      this.#walk(
        value,
        undefined,
        actualPath.child(step),
        expectedPath.child(step),
        field.child(fieldStep),
        found,
      );
  }

  // The leaf pairs of an actual item and an expected item that agree, by the
  // rules of the spec under the field of the items.
  #agreeingLeaves(actual: JsonData, expected: JsonData, item: Field): number {
    const found = TreeWalk.#nothingFound(this.#agreement);
    this.#walk(actual, expected, new Path([]), new Path([]), item, found);
    return found.leaves.filter((pair) => pair.category === 'correct').length;
  }

  // The paths of an actual value and of each value under it.
  static #actualPaths(
    actual: JsonData | undefined,
    path: Path,
    found: Found,
  ): void {
    if (actual === undefined) return;
    if (path.steps.length > 0) found.actualPaths.push(path);
    for (const [step, , value] of TreeWalk.#children(actual))
      TreeWalk.#actualPaths(value, path.child(step), found);
  }

  static *#children(
    value: JsonData | undefined,
  ): Generator<readonly [Step, FieldStep, JsonData]> {
    if (value instanceof Map)
      for (const [key, child] of value) yield [key, key, child];
    else if (Array.isArray(value))
      for (const [index, child] of value.entries())
        yield [index, Field.item, child];
  }

  // The items of a value that is an array, else none.
  static #items(
    value: JsonData | readonly JsonData[] | undefined,
    path: Path,
  ): Item[] {
    if (!Array.isArray(value)) return [];
    return value.map((item: JsonData, index) => ({
      path: path.child(index),
      value: item,
    }));
  }

  // Under the null rule, a null item of an array is no item, as Stickler
  // leaves an absent element out of a list.
  #isItem({ value }: Item): boolean {
    return value !== null || !this.#spec.nullIsMissing;
  }

  #presentItems(value: JsonData | undefined, path: Path): Item[] {
    return TreeWalk.#items(value, path).filter((one) => this.#isItem(one));
  }

  #leaf(value: JsonData | undefined, path: Path): Leaf | undefined {
    if (value === undefined || value instanceof Map || Array.isArray(value))
      return undefined;
    if (value === null && this.#spec.nullIsMissing) return undefined;
    return { path, value };
  }

  static #nothingFound(category: Found['category']): Found {
    return { category, leaves: [], actualPaths: [], arrays: [] };
  }
}
