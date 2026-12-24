import { nth } from '../nth.ts';
import {
  type Clause,
  type Configuration,
  type FactorNode,
  type Factors,
  type Scalar,
  type SearchSpace,
  compiledTree,
  whyRefused,
} from '../space.ts';
import {
  type Ban,
  type Branch,
  type Column,
  cover,
} from './covering-array-core.ts';

/** What `coveringArray` covers (ADR 0009). */
export type CoveringArrayOptions = {
  /** How many factors each covered combination holds: a whole number from 1 to the number of factors; 2 is pairwise. */
  readonly strength: number;
};

// One place a factor is declared, with the value of its parent column that owns it.
type Occurrence = { readonly node: FactorNode; readonly owner: Scalar };

// A compiled factor has at least one level, and a compiled range at least one step.
function nonEmpty<T>(items: readonly T[]): readonly [T, ...T[]] {
  const [first, ...rest] = items;
  if (first === undefined)
    throw new TypeError('A compiled factor or branch is never empty.');
  return [first, ...rest];
}

const domain = (node: FactorNode) =>
  nonEmpty(
    node.kind === 'levels'
      ? node.levels.map((level) => level.value)
      : Array.from({ length: Number(node.size) }, (_, step) =>
          node.valueAt(step),
        ),
  );

const owned = (node: FactorNode): Occurrence[] =>
  node.kind === 'levels'
    ? node.levels.flatMap((level) =>
        level.factors.map((child) => ({ node: child, owner: level.value })),
      )
    : [];

// Same-named factors under one parent column share a column only when its value alone says which
// factors exist below it: no value is in two of them while one of its levels owns factors.
function mergeable(occurrences: readonly Occurrence[]): boolean {
  const seen = new Set<Scalar>();
  const owning = new Set<Scalar>();
  for (const { node } of occurrences)
    for (const [index, value] of domain(node).entries()) {
      const owns =
        node.kind === 'levels' && nth(node.levels, index).factors.length > 0;
      if (seen.has(value) && (owns || owning.has(value))) return false;
      seen.add(value);
      if (owns) owning.add(value);
    }
  return true;
}

// The core's flat model: one column per factor, or per branch where a shared column would be ambiguous.
// Columns are named by position, since a factor name can be in several columns (ADR 0002).
function flatten(factors: readonly FactorNode[]) {
  const columns: Column[] = [];
  const names: string[] = [];
  const add = (name: string, column: Column, children: Occurrence[]) => {
    names.push(name);
    columns.push(column);
    place(column.name, children);
  };
  const place = (parent: string, group: readonly Occurrence[]) => {
    const byName = Map.groupBy(group, (occurrence) => occurrence.node.name);
    for (const [name, occurrences] of byName) {
      const shares = mergeable(occurrences)
        ? [occurrences]
        : occurrences.map((occurrence) => [occurrence]);
      for (const share of shares)
        add(
          name,
          {
            name: String(columns.length),
            parent,
            branches: nonEmpty(
              share.map(({ node, owner }): Branch => ({
                parentValues: [owner],
                values: domain(node),
              })),
            ),
          },
          share.flatMap(({ node }) => owned(node)),
        );
    }
  };
  for (const node of factors)
    add(
      node.name,
      { name: String(columns.length), values: domain(node) },
      owned(node),
    );
  return { columns, names };
}

/**
 * Configurations in which every combination of `strength` values that a legal configuration can hold
 * appears at least once (ADR 0009). The same space and strength give the same configurations.
 */
export function coveringArray<const F extends Factors>(
  space: SearchSpace<F>,
  options: CoveringArrayOptions,
): Configuration<F>[] {
  const { columns, names } = flatten(compiledTree(space).factors);
  const columnsOf = Map.groupBy(
    names.map((name, index) => ({ name, column: String(index) })),
    (entry) => entry.name,
  );
  // A name in several columns is in at most one of them per configuration, so a ban on it becomes one ban per column.
  const bans = space.bans.flatMap((ban): Ban[] => {
    const clauses: [string, Clause | undefined][] = Object.entries(ban.when);
    let whens: Record<string, Clause>[] = [{}];
    for (const [name, clause] of clauses) {
      if (clause === undefined) continue;
      whens = whens.flatMap((when) =>
        (columnsOf.get(name) ?? []).map(({ column }) => ({
          ...when,
          [column]: clause,
        })),
      );
    }
    return whens.map((when) => ({ when }));
  });
  return cover(columns, bans, options.strength).map((row) => {
    const values: Record<string, Scalar> = {};
    for (const [column, value] of Object.entries(row))
      values[nth(names, Number(column))] = value;
    if (space.contains(values)) return space.configuration(values);
    throw new Error(
      `covertable gave a row this space does not contain: ${String(whyRefused(space, values))}.`,
    );
  });
}
