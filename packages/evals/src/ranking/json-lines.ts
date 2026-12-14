import type { QueryFormat } from './query-format.ts';

/**
 * The names of the field that holds the id of a row, in the order a reader
 * tries them: BEIR's `_id`, or also MTEB v2's `id`.
 */
export type IdFields = readonly ['_id'] | readonly ['_id', 'id'];

// The rows of a JSON Lines text, each a JSON object, as BEIR reads them with
// json.loads, line by line.
export class JsonLines implements Iterable<Row> {
  readonly #name: string;
  readonly #text: string;

  constructor(name: string, text: string) {
    this.#name = name;
    this.#text = text;
  }

  *[Symbol.iterator](): Iterator<Row> {
    const lines = this.#text.split('\n');
    // A newline ends the last line and starts no line of its own.
    if (lines.at(-1) === '') lines.pop();
    for (const [index, line] of lines.entries()) {
      const where = `Line ${index + 1} of ${this.#name}`;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw new SyntaxError(`${where} is not JSON: ${JSON.stringify(line)}`, {
          cause: error,
        });
      }
      if (typeof value !== 'object' || value === null || Array.isArray(value))
        throw new TypeError(
          `${where} is a JSON object, not ${JSON.stringify(value)}`,
        );
      yield new Row(where, index + 1, value);
    }
  }
}

export class Row {
  readonly #where: string;
  readonly #value: object;
  /** The number of the line, from 1. */
  readonly line: number;

  constructor(where: string, line: number, value: object) {
    this.#where = where;
    this.line = line;
    this.#value = value;
  }

  field(name: string): unknown {
    const own: unknown = Object.getOwnPropertyDescriptor(
      this.#value,
      name,
    )?.value;
    return own;
  }

  // A number id is its string, as BEIR's Hugging Face loader
  // (beir/datasets/data_loader_hf.py:119, :142) and mteb's beir.ts:35 cast
  // it; BEIR's generic loader keeps the number, which no qrels line matches.
  id(names: readonly string[]): string {
    const name = names.find((each) => this.field(each) !== undefined);
    const value = name === undefined ? undefined : this.field(name);
    if (typeof value !== 'string' && typeof value !== 'number')
      throw this.typeError(names.join(' or '), 'a string or a number', value);
    return String(value);
  }

  newId(seen: ReadonlyMap<string, unknown>, names: IdFields): string {
    const id = this.id(names);
    if (seen.has(id))
      throw new RangeError(
        `${this.#where} holds the ${names.join(' or ')} "${id}" a second time`,
      );
    return id;
  }

  /**
   * The query of the row, which `format` parses from its fields with the id
   * fields `ids` left out; the error of a row that does not parse names its
   * line.
   */
  query<Q>(format: QueryFormat<Q>, ids: IdFields): Q {
    const fields = Object.fromEntries(
      Object.entries(this.#value).filter(
        ([name]) => !ids.some((id) => id === name),
      ),
    );
    try {
      return format.parse(fields);
    } catch (error) {
      throw new TypeError(
        `${this.#where}: ${Error.isError(error) ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }

  title(): string | undefined {
    const value = this.field('title');
    if (value !== undefined && typeof value !== 'string')
      throw this.typeError('title', 'a string or missing', value);
    return value;
  }

  text(): string {
    const value = this.field('text');
    if (typeof value !== 'string')
      throw this.typeError('text', 'a string', value);
    return value;
  }

  typeError(name: string, expected: string, value: unknown): TypeError {
    return new TypeError(
      `${this.#where}: ${name} is ${expected}, not ${JSON.stringify(value)}`,
    );
  }
}
