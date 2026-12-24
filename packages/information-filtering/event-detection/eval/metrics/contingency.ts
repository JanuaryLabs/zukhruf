import { at, lookUp } from '../present.ts';

// A partition gives each mention its entity: the report id and its event.
// The key (the answer key) and the response (the detector) can hold other
// mentions, as in the reference scorer.
export type Partition = ReadonlyMap<string, string>;

// The overlap of the key and the response, from which each metric is
// computed. A cell is one key entity and one response entity that share
// mentions.
export class Contingency {
  // The size of each key entity, and of each response entity.
  readonly keySizes: readonly number[];
  readonly responseSizes: readonly number[];
  readonly cells: readonly {
    readonly key: number;
    readonly response: number;
    readonly count: number;
  }[];

  constructor(key: Partition, response: Partition) {
    const keyEntities = new Entities(key);
    const responseEntities = new Entities(response);
    this.keySizes = keyEntities.sizes;
    this.responseSizes = responseEntities.sizes;
    const counts = new Map<
      string,
      { key: number; response: number; count: number }
    >();
    for (const [mention, entity] of key) {
      const other = response.get(mention);
      if (other === undefined) continue;
      const keyEntity = keyEntities.number(entity);
      const responseEntity = responseEntities.number(other);
      const id = `${keyEntity} ${responseEntity}`;
      const cell = counts.get(id);
      if (cell === undefined)
        counts.set(id, { key: keyEntity, response: responseEntity, count: 1 });
      else cell.count++;
    }
    this.cells = [...counts.values()];
  }

  // The number of mentions of each key entity that the response also has,
  // and of each response entity that the key also has.
  get keyShared(): number[] {
    return sum(this.cells, this.keySizes.length, (cell) => cell.key);
  }

  get responseShared(): number[] {
    return sum(this.cells, this.responseSizes.length, (cell) => cell.response);
  }
}

// The entities of a partition, numbered in the order of their first
// mention, each with its size.
class Entities {
  readonly sizes: number[] = [];
  readonly #numbers = new Map<string, number>();

  constructor(partition: Partition) {
    for (const entity of partition.values()) {
      const number = this.#numbers.getOrInsert(entity, this.sizes.length);
      if (number === this.sizes.length) this.sizes.push(0);
      this.sizes[number] = at(this.sizes, number) + 1;
    }
  }

  number(entity: string): number {
    return lookUp(this.#numbers, entity);
  }
}

function sum(
  cells: Contingency['cells'],
  length: number,
  of: (cell: Contingency['cells'][number]) => number,
): number[] {
  const totals = new Array<number>(length).fill(0);
  for (const cell of cells) {
    const index = of(cell);
    totals[index] = at(totals, index) + cell.count;
  }
  return totals;
}
