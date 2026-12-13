/** A stored vector as its BLOB of float32 values, little-endian, as `toSql` of `@zukhruf/vectors/sqlite` writes it. */
export function blob(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  throw new TypeError(
    `A stored vector is a BLOB of float32 values, not ${String(value)}`,
  );
}
