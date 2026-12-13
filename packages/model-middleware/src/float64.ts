import { undecodable } from './key.ts';

/** The bytes of each number as a float64, little-endian: each number comes back exactly. */
export function encodeFloat64(numbers: readonly number[]): Uint8Array {
  const bytes = new Uint8Array(numbers.length * 8);
  const view = new DataView(bytes.buffer);
  numbers.forEach((value, index) => view.setFloat64(index * 8, value, true));
  return bytes;
}

/** The numbers of the stored value of a key. Throws when its length is not a whole number of float64s. */
export function decodeFloat64(key: string, bytes: Uint8Array): number[] {
  if (bytes.byteLength % 8 !== 0) throw undecodable(key);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Array.from({ length: bytes.byteLength / 8 }, (_, index) =>
    view.getFloat64(index * 8, true),
  );
}
