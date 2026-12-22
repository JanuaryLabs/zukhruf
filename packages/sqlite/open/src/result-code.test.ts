import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import {
  SQLITE_BUSY,
  SQLITE_CONSTRAINT,
  SQLITE_CONSTRAINT_CHECK,
  SQLITE_CONSTRAINT_DATATYPE,
  SQLITE_CONSTRAINT_FOREIGNKEY,
  SQLITE_CONSTRAINT_NOTNULL,
  SQLITE_CONSTRAINT_TRIGGER,
  SQLITE_CONSTRAINT_UNIQUE,
  SQLITE_ERROR,
  SQLITE_MISMATCH,
  sqliteResultCode,
} from './index.ts';

function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  assert.fail('expected the statement to throw');
}

test('a NOT NULL violation reads as the constraint code with its NOT NULL variant', () => {
  // Arrange
  using database = new DatabaseSync(':memory:');
  database.exec('CREATE TABLE item (name TEXT NOT NULL)');

  // Act
  const error = thrownBy(() =>
    database.exec('INSERT INTO item DEFAULT VALUES'),
  );

  // Assert
  assert.deepStrictEqual(sqliteResultCode(error), {
    code: SQLITE_CONSTRAINT,
    extendedCode: SQLITE_CONSTRAINT_NOTNULL,
  });
});

test('a UNIQUE index violation reads as the constraint code with its UNIQUE variant', () => {
  // Arrange
  using database = new DatabaseSync(':memory:');
  database.exec('CREATE TABLE item (name TEXT UNIQUE)');
  database.exec("INSERT INTO item VALUES ('a')");

  // Act
  const error = thrownBy(() => database.exec("INSERT INTO item VALUES ('a')"));

  // Assert
  assert.deepStrictEqual(sqliteResultCode(error), {
    code: SQLITE_CONSTRAINT,
    extendedCode: SQLITE_CONSTRAINT_UNIQUE,
  });
});

test('a CHECK constraint violation reads as the constraint code with its CHECK variant', () => {
  // Arrange
  using database = new DatabaseSync(':memory:');
  database.exec('CREATE TABLE item (size INTEGER CHECK (size > 0))');

  // Act
  const error = thrownBy(() => database.exec('INSERT INTO item VALUES (0)'));

  // Assert
  assert.deepStrictEqual(sqliteResultCode(error), {
    code: SQLITE_CONSTRAINT,
    extendedCode: SQLITE_CONSTRAINT_CHECK,
  });
});

test('a STRICT table refusing a value of the wrong type reads as the constraint code with its DATATYPE variant', () => {
  // Arrange
  using database = new DatabaseSync(':memory:');
  database.exec('CREATE TABLE item (size INTEGER) STRICT');

  // Act
  const error = thrownBy(() =>
    database.exec("INSERT INTO item VALUES ('large')"),
  );

  // Assert
  assert.deepStrictEqual(sqliteResultCode(error), {
    code: SQLITE_CONSTRAINT,
    extendedCode: SQLITE_CONSTRAINT_DATATYPE,
  });
});

test('a value that is no integer in an INTEGER PRIMARY KEY reads as the mismatch code', () => {
  // Arrange
  using database = new DatabaseSync(':memory:');
  database.exec('CREATE TABLE item (id INTEGER PRIMARY KEY) STRICT');

  // Act
  const error = thrownBy(() => database.exec('INSERT INTO item VALUES (1.5)'));

  // Assert
  assert.deepStrictEqual(sqliteResultCode(error), {
    code: SQLITE_MISMATCH,
    extendedCode: SQLITE_MISMATCH,
  });
});

test('a foreign key violation reads as the constraint code with its FOREIGNKEY variant', () => {
  // Arrange
  using database = new DatabaseSync(':memory:');
  database.exec('PRAGMA foreign_keys = ON');
  database.exec('CREATE TABLE parent (id INTEGER PRIMARY KEY)');
  database.exec('CREATE TABLE child (parent INTEGER REFERENCES parent (id))');

  // Act
  const error = thrownBy(() => database.exec('INSERT INTO child VALUES (1)'));

  // Assert
  assert.deepStrictEqual(sqliteResultCode(error), {
    code: SQLITE_CONSTRAINT,
    extendedCode: SQLITE_CONSTRAINT_FOREIGNKEY,
  });
});

test('a delete that an ON DELETE RESTRICT key refuses reads as the constraint code with its TRIGGER variant', () => {
  // Arrange
  using database = new DatabaseSync(':memory:');
  database.exec('PRAGMA foreign_keys = ON');
  database.exec('CREATE TABLE parent (id INTEGER PRIMARY KEY)');
  database.exec(
    'CREATE TABLE child (parent INTEGER REFERENCES parent (id) ON DELETE RESTRICT)',
  );
  database.exec('INSERT INTO parent VALUES (1)');
  database.exec('INSERT INTO child VALUES (1)');

  // Act
  const error = thrownBy(() => database.exec('DELETE FROM parent'));

  // Assert
  assert.deepStrictEqual(sqliteResultCode(error), {
    code: SQLITE_CONSTRAINT,
    extendedCode: SQLITE_CONSTRAINT_TRIGGER,
  });
});

test('a syntax error reads as SQLITE_ERROR in both parts', () => {
  // Arrange
  using database = new DatabaseSync(':memory:');

  // Act
  const error = thrownBy(() => database.exec('SELEC 1'));

  // Assert
  assert.deepStrictEqual(sqliteResultCode(error), {
    code: SQLITE_ERROR,
    extendedCode: SQLITE_ERROR,
  });
});

test('a write that another connection holds the lock for reads as SQLITE_BUSY', () => {
  // Arrange
  const folder = mkdtempSync(join(tmpdir(), 'result-code-'));
  try {
    const path = join(folder, 'busy.db');
    using holder = new DatabaseSync(path);
    using waiter = new DatabaseSync(path, { timeout: 0 });
    holder.exec('BEGIN IMMEDIATE');

    // Act
    const error = thrownBy(() => waiter.exec('BEGIN IMMEDIATE'));

    // Assert
    assert.deepStrictEqual(sqliteResultCode(error), {
      code: SQLITE_BUSY,
      extendedCode: SQLITE_BUSY,
    });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('an error that node:sqlite did not throw has no result code', () => {
  // Arrange
  const values = [
    new Error('not from SQLite'),
    { errcode: SQLITE_BUSY },
    'text',
  ];

  // Act
  const codes = values.map((value) => sqliteResultCode(value));

  // Assert
  assert.deepStrictEqual(codes, [undefined, undefined, undefined]);
});
