import assert from 'node:assert/strict';

import mssql from 'mssql';
import { RequestError } from 'tedious';

import { test } from '@zukhruf/parameterized-test';

import { SqlServerConnectionClosedError, mapDriverError } from './index.ts';

const closed = 'Connection closed before request completed.';

void test.each(
  [
    {
      driver: "tedious's RequestError with ECLOSE",
      thrown: new RequestError(closed, 'ECLOSE'),
    },
    {
      driver: "mssql's RequestError around tedious's ECLOSE",
      thrown: new mssql.RequestError(
        new RequestError(closed, 'ECLOSE'),
        'EREQUEST',
      ),
    },
    {
      driver: "tedious's RequestError with ECONNRESET",
      thrown: new RequestError('socket hang up', 'ECONNRESET'),
    },
  ],
  ({ driver, thrown }) =>
    test(`mapDriverError gives SqlServerConnectionClosedError of ${driver}, with that error as its cause`, () => {
      // Act
      const mapped = mapDriverError(thrown);

      // Assert
      assert.ok(mapped instanceof SqlServerConnectionClosedError);
      assert.equal(mapped.message, thrown.message);
      assert.equal(mapped.cause, thrown);
    }),
);
