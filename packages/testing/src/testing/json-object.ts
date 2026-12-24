/** An object of JSON text that another process wrote. Each reader throws when its field has another type. */
export class JsonObject {
  readonly #value: object;

  constructor(value: unknown) {
    if (typeof value !== 'object' || value === null)
      throw new Error(`Not a JSON object: ${JSON.stringify(value)}`);
    this.#value = value;
  }

  static parse(text: string): JsonObject {
    return new JsonObject(JSON.parse(text));
  }

  value(key: string): unknown {
    return Reflect.get(this.#value, key);
  }

  text(key: string): string {
    const value = this.value(key);
    if (typeof value !== 'string') throw this.#other(key, 'a string');
    return value;
  }

  number(key: string): number {
    const value = this.value(key);
    if (typeof value !== 'number') throw this.#other(key, 'a number');
    return value;
  }

  texts(key: string): string[] {
    const value = this.value(key);
    if (
      !Array.isArray(value) ||
      !value.every((each) => typeof each === 'string')
    )
      throw this.#other(key, 'an array of strings');
    return value;
  }

  /** The object itself, when each of its fields is a string. */
  record(): Record<string, string> {
    return Object.fromEntries(
      Object.keys(this.#value).map((key) => [key, this.text(key)]),
    );
  }

  object(key: string): JsonObject {
    return new JsonObject(this.value(key));
  }

  objects(key: string): JsonObject[] {
    const value = this.value(key);
    if (!Array.isArray(value)) throw this.#other(key, 'an array');
    return value.map((each: unknown) => new JsonObject(each));
  }

  #other(key: string, wanted: string): Error {
    return new Error(
      `${key} is not ${wanted}: ${JSON.stringify(this.value(key))}`,
    );
  }
}
