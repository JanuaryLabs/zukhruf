import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

import { SqliteVecLoadedError } from './sqlite-vec-loaded-error.ts';
import {
  BitVector,
  Int8Vector,
  Vector,
  bitVectorOver,
  elementArray,
  int8VectorOver,
  vectorOver,
} from './vector.ts';

export { SqliteVecLoadedError } from './sqlite-vec-loaded-error.ts';
export type { BitVector, Int8Vector, Vector } from './vector.ts';

/**
 * Registers `vec_distance_cosine` and `vec_distance_L2` of sqlite-vec 0.1.9 on
 * a database that does not load the extension, with its results (to float32
 * precision), its `NULL` and its error texts, so one SQL runs with or without
 * sqlite-vec. See docs/ported-from-sqlite-vec.md.
 */
export function install(database: DatabaseSync): void {
  if (hasSqliteVec(database)) throw new SqliteVecLoadedError();
  const options = { deterministic: true, useBigIntArguments: true };
  database.function('vec_distance_cosine', options, (a, b) => {
    const [x, y] = vectors(a, b);
    let dot = 0;
    let squaresX = 0;
    let squaresY = 0;
    for (let offset = 0; offset < x.byteLength; offset += 4) {
      const value = x.getFloat32(offset, true);
      const other = y.getFloat32(offset, true);
      dot += value * other;
      squaresX += value * value;
      squaresY += other * other;
    }
    // A zero vector gives NaN, which SQLite returns as NULL, as sqlite-vec does.
    return 1 - dot / (Math.sqrt(squaresX) * Math.sqrt(squaresY));
  });
  database.function('vec_distance_L2', options, (a, b) => {
    const [x, y] = vectors(a, b);
    let squares = 0;
    for (let offset = 0; offset < x.byteLength; offset += 4) {
      const difference =
        x.getFloat32(offset, true) - y.getFloat32(offset, true);
      squares += difference * difference;
    }
    return Math.sqrt(squares);
  });
}

function hasSqliteVec(database: DatabaseSync): boolean {
  try {
    database.prepare('SELECT vec_version()');
    return true;
  } catch (error) {
    if (
      Error.isError(error) &&
      error.message === 'no such function: vec_version'
    ) {
      return false;
    }
    throw error;
  }
}

function vectors(a: SQLInputValue, b: SQLInputValue): [DataView, DataView] {
  const x = vector(a, '1st');
  const y = vector(b, '2nd');
  if (x.byteLength !== y.byteLength) {
    throw new Error(
      `Vector dimension mistmatch. First vector has ${x.byteLength / 4} dimensions, while the second has ${y.byteLength / 4} dimensions.`,
    );
  }
  return [x, y];
}

/**
 * The float32 values, little-endian, as sqlite-vec reads them. A BLOB is read
 * where it is: SQLite calls a distance once for each row, and decoding both
 * BLOBs into arrays cost 0.5 s a query over 7,000 vectors of 1,024 values
 * (#8084).
 */
function vector(value: SQLInputValue, ordinal: '1st' | '2nd'): DataView {
  const reading = `Error reading ${ordinal} vector:`;
  if (value instanceof Uint8Array) {
    if (value.length === 0) {
      throw new Error(`${reading} zero-length vectors are not supported.`);
    }
    if (value.length % 4 !== 0) {
      throw new Error(
        `${reading} invalid float32 vector BLOB length. Must be divisible by 4, found ${value.length}`,
      );
    }
    return new DataView(value.buffer, value.byteOffset, value.byteLength);
  }
  if (typeof value === 'string') {
    const parsed = json(value);
    if (
      !Array.isArray(parsed) ||
      !parsed.every((item) => typeof item === 'number')
    ) {
      throw new Error(`${reading} the text is not a JSON array of numbers.`);
    }
    if (parsed.length === 0) {
      throw new Error(`${reading} zero-length vectors are not supported.`);
    }
    const view = new DataView(new ArrayBuffer(parsed.length * 4));
    parsed.forEach((item, index) => view.setFloat32(index * 4, item, true));
    return view;
  }
  const type =
    value === null ? 'NULL' : typeof value === 'bigint' ? 'INTEGER' : 'FLOAT';
  throw new Error(
    `${reading} Input must have type BLOB (compact format) or TEXT (JSON), found ${type}`,
  );
}

// sqlite-vec reads some malformed JSON (`[1,` as `[1]`); this port refuses it.
function json(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/**
 * The bytes that plain SQLite and sqlite-vec read: float32 values
 * little-endian, int8 values as bytes, and bits packed least significant bit
 * first, as sqlite-vec packs them.
 */
export function toSql(vector: Vector | Int8Vector | BitVector): Uint8Array {
  if (vector instanceof Vector) {
    const values = elementArray(vector);
    const bytes = new Uint8Array(values.length * 4);
    const view = new DataView(bytes.buffer);
    values.forEach((value, index) => view.setFloat32(index * 4, value, true));
    return bytes;
  }
  const values = elementArray(vector);
  return new Uint8Array(
    values.buffer,
    values.byteOffset,
    values.byteLength,
  ).slice();
}

/** Reads the bytes of `toSql` as a vector of the type. A BLOB whose length does not fit the type is a `RangeError`. A class that is not of this copy of the package is a `TypeError`. */
export function fromSql(type: typeof Vector, blob: Uint8Array): Vector;
export function fromSql(type: typeof Int8Vector, blob: Uint8Array): Int8Vector;
export function fromSql(type: typeof BitVector, blob: Uint8Array): BitVector;
export function fromSql(
  type: typeof Vector | typeof Int8Vector | typeof BitVector,
  blob: Uint8Array,
): Vector | Int8Vector | BitVector {
  if (blob.length === 0) {
    throw new RangeError('A vector BLOB has at least one byte');
  }
  if (type === Int8Vector) {
    return int8VectorOver(new Int8Array(blob.slice().buffer));
  }
  if (type === BitVector) {
    return bitVectorOver(blob.slice());
  }
  // A second installed copy of the package has classes of its own, and the
  // bytes do not say their element type, so another class is not read as float32.
  if (type !== Vector && !(type.prototype instanceof Vector)) {
    throw new TypeError(
      `fromSql takes Vector, Int8Vector or BitVector of this copy of @zukhruf/vectors, not another class named ${type.name}`,
    );
  }
  if (blob.length % 4 !== 0) {
    throw new RangeError(
      `A float32 vector BLOB has a multiple of 4 bytes, not ${blob.length}`,
    );
  }
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  return vectorOver(
    Float32Array.from({ length: blob.length / 4 }, (_, index) =>
      view.getFloat32(index * 4, true),
    ),
  );
}
