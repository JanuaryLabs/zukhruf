import { type Expression, make } from 'covertable';

import type { Scalar } from '../space.ts';

/** The values a conditional column may take while its parent holds one of `parentValues`. */
export type Branch = {
  readonly parentValues: readonly [Scalar, ...Scalar[]];
  readonly values: readonly [Scalar, ...Scalar[]];
};

/**
 * One factor of the flat model a covering array is built from (ADR 0009).
 * A conditional column exists only while its parent column holds a value one of its branches names;
 * a factor that one level owns is one branch, and same-named factors that two levels own (ADR 0002) are one branch each.
 */
export type Column =
  | { readonly name: string; readonly values: readonly [Scalar, ...Scalar[]] }
  | {
      readonly name: string;
      readonly parent: string;
      readonly branches: readonly [Branch, ...Branch[]];
    };

/** An AND of clauses on columns (ADR 0008); it never matches a row in which one of its columns is absent. */
export type Ban = {
  readonly when: Readonly<
    Record<
      string,
      | readonly Scalar[]
      | {
          readonly gt?: number;
          readonly gte?: number;
          readonly lt?: number;
          readonly lte?: number;
        }
    >
  >;
};

// The dummy level of a conditional column (PICT's "dummy value technique").
// An object, not a symbol: covertable evaluates every operand of an `and`, and `gt` on a symbol throws.
const absent = Object.freeze({});
type Cell = Scalar | typeof absent;
const present = (cell: unknown): cell is Scalar =>
  ['string', 'number', 'boolean'].includes(typeof cell);

type Clause = Ban['when'][string];
const isLevels = (clause: Clause): clause is readonly Scalar[] =>
  Array.isArray(clause);

/**
 * Rows in which every combination of `strength` values that a legal row can hold appears at least once (ADR 0009).
 * Parents, branches and bans hold while covertable builds the rows; each row leaves out the columns that are absent.
 */
export function cover(
  columns: readonly Column[],
  bans: readonly Ban[],
  strength: number,
  salt?: string | number,
): Record<string, Scalar>[] {
  if (!Number.isInteger(strength) || strength < 1 || strength > columns.length)
    throw new RangeError(
      `strength is a whole number from 1 to the number of columns (${columns.length}), not ${strength}.`,
    );
  // covertable reads a dot in a field reference as a path, so each column gets a key by position.
  const keys = new Map(
    columns.map((column, index) => [column.name, `c${index}`]),
  );
  const key = (name: string) => {
    const found = keys.get(name);
    if (found === undefined)
      throw new RangeError(`No column is named '${name}'.`);
    return found;
  };
  const conditional = new Set<string>();
  const factors: Record<string, Cell[]> = {};
  const constraints: Expression[] = [];
  for (const column of columns) {
    const left = key(column.name);
    if (!('parent' in column)) {
      factors[left] = [...column.values];
      continue;
    }
    conditional.add(column.name);
    const parent = key(column.parent);
    factors[left] = [
      ...new Set(column.branches.flatMap((branch) => branch.values)),
      absent,
    ];
    const owners = {
      operator: 'in',
      left: parent,
      values: column.branches.flatMap((branch) => branch.parentValues),
    } as const;
    constraints.push({
      operator: 'or',
      conditions: [
        {
          operator: 'and',
          conditions: [owners, { operator: 'ne', left, value: absent }],
        },
        {
          operator: 'and',
          conditions: [
            { operator: 'not', condition: owners },
            { operator: 'eq', left, value: absent },
          ],
        },
      ],
    });
    for (const branch of column.branches)
      constraints.push({
        operator: 'or',
        conditions: [
          {
            operator: 'not',
            condition: {
              operator: 'in',
              left: parent,
              values: [...branch.parentValues],
            },
          },
          { operator: 'in', left, values: [...branch.values] },
        ],
      });
  }
  for (const ban of bans) {
    const clauses: Expression[] = [];
    for (const [name, clause] of Object.entries(ban.when)) {
      const left = key(name);
      if (conditional.has(name))
        clauses.push({ operator: 'ne', left, value: absent });
      if (isLevels(clause)) {
        clauses.push({ operator: 'in', left, values: [...clause] });
        continue;
      }
      for (const operator of ['gt', 'gte', 'lt', 'lte'] as const) {
        const value = clause[operator];
        if (value !== undefined) clauses.push({ operator, left, value });
      }
    }
    constraints.push({
      operator: 'not',
      condition: { operator: 'and', conditions: clauses },
    });
  }
  // The types of covertable's rows do not resolve under this module resolution.
  const rows: readonly unknown[] = make(factors, {
    strength,
    constraints,
    ...(salt === undefined ? {} : { salt }),
  });
  return rows.map((row) => {
    if (!(row instanceof Object))
      throw new TypeError(
        `covertable gave the row ${String(row)}, not an object.`,
      );
    const cells = new Map<string, unknown>(Object.entries(row));
    const named: Record<string, Scalar> = {};
    for (const column of columns) {
      const value = cells.get(key(column.name));
      if (present(value)) named[column.name] = value;
    }
    return named;
  });
}
