import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { LeaseLostError } from './index.ts';

describe('LeaseLostError', () => {
  test('is an Error named LeaseLostError whose message quotes the subject', () => {
    // Arrange
    const subject = 'orders "eu"';

    // Act
    const error = new LeaseLostError(subject);

    // Assert
    assert.ok(Error.isError(error));
    assert.equal(error.name, 'LeaseLostError');
    assert.equal(error.subject, subject);
    assert.equal(
      error.message,
      'Lost the lease on "orders \\"eu\\"": another holder may have it now.',
    );
  });

  test('the message quotes a subject of 128 characters whole, with no mark', () => {
    // Arrange
    const subject = 'k'.repeat(128);

    // Act
    const error = new LeaseLostError(subject);

    // Assert
    assert.equal(
      error.message,
      `Lost the lease on "${subject}": another holder may have it now.`,
    );
  });

  test('the message keeps the first 128 characters of a subject of 129 and marks the cut, and the subject property holds all of it', () => {
    // Arrange
    const subject = `${'k'.repeat(128)}z`;

    // Act
    const error = new LeaseLostError(subject);

    // Assert
    assert.equal(
      error.message,
      `Lost the lease on "${'k'.repeat(128)}"...: another holder may have it now.`,
    );
    assert.equal(error.subject, subject);
  });

  test('a flat subject of 256 MiB (the test takes 512 MiB of memory) gives the error, and the process goes on', () => {
    // Arrange: 'a'.repeat(n) is not flat, and does not meet the V8 abort (#10889).
    const subject = Buffer.alloc(256 * 1024 * 1024, 97).toString('latin1');

    // Act
    const error = new LeaseLostError(subject);

    // Assert
    assert.equal(
      error.message,
      `Lost the lease on "${'a'.repeat(128)}"...: another holder may have it now.`,
    );
    assert.equal(error.subject.length, subject.length);
  });
});
