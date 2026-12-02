import assert from 'node:assert/strict';

/** The strings of an array cell, as a store reads a JSON array, a Postgres array or a SQL Server json array. */
export const strings = (value: unknown): readonly string[] => {
  assert.ok(Array.isArray(value));
  const elements: readonly unknown[] = value;
  assert.ok(elements.every((element) => typeof element === 'string'));
  return elements;
};
