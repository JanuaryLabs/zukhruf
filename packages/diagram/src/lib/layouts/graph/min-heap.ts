type Entry<T> = { item: T; priority: number };

/** A binary min-heap of items by priority. */
export class MinHeap<T> {
  readonly #data: Entry<T>[] = [];

  get size(): number {
    return this.#data.length;
  }

  push(item: T, priority: number): void {
    const entry = { item, priority };
    this.#data.push(entry);
    this.#bubbleUp(entry, this.#data.length - 1);
  }

  pop(): T | undefined {
    const top = this.#data[0];
    if (!top) return undefined;
    const last = this.#data.pop();
    if (last && this.#data.length > 0) this.#bubbleDown(last);
    return top.item;
  }

  /** Puts `entry` in its place on the way from `index` to the root. */
  #bubbleUp(entry: Entry<T>, index: number): void {
    let i = index;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      const parentEntry = this.#data[parent];
      if (!parentEntry || entry.priority >= parentEntry.priority) break;
      this.#data[i] = parentEntry;
      i = parent;
    }
    this.#data[i] = entry;
  }

  /** Puts `entry` in its place on the way down from the root. */
  #bubbleDown(entry: Entry<T>): void {
    let i = 0;
    for (;;) {
      let smallest = i;
      let smallestEntry = entry;
      for (const child of [2 * i + 1, 2 * i + 2]) {
        const candidate = this.#data[child];
        if (candidate && candidate.priority < smallestEntry.priority) {
          smallest = child;
          smallestEntry = candidate;
        }
      }
      if (smallest === i) break;
      this.#data[i] = smallestEntry;
      i = smallest;
    }
    this.#data[i] = entry;
  }
}
