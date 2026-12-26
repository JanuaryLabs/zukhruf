import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { lintManifest } from '../testing/lint-manifest.ts';

const RANGE = 'package-json/restrict-dependency-ranges';
const OVERRIDE = 'manifest/no-opentelemetry-api-override';

// Each test starts processes of its own over a workspace of its own, so the
// tests run at the same time.
describe('the version of @opentelemetry/api', () => {
  test('an exact pin in dependencies, devDependencies or optionalDependencies is reported', async () => {
    // Act
    const findings = await lintManifest(`{
      "name": "@fx/greet",
      "private": true,
      "dependencies": { "@opentelemetry/api": "1.9.1" },
      "devDependencies": { "@opentelemetry/api": "1.9.1" },
      "optionalDependencies": { "@opentelemetry/api": "1.9.1" }
    }`);

    // Assert
    assert.deepEqual(
      findings.filter(({ ruleId }) => ruleId === RANGE).map(({ line }) => line),
      [4, 5, 6],
    );
  });

  test('a caret range is not reported', async () => {
    // Act
    const findings = await lintManifest({
      private: true,
      devDependencies: { '@opentelemetry/api': '^1.9.1' },
    });

    // Assert
    assert.deepEqual(findings, []);
  });

  test('a peer range is not reported', async () => {
    // Act
    const findings = await lintManifest({
      private: true,
      peerDependencies: { '@opentelemetry/api': '>=1.9.0 <2' },
    });

    // Assert
    assert.deepEqual(findings, []);
  });

  test('an exact pin of another OpenTelemetry package is not reported', async () => {
    // Act
    const findings = await lintManifest({
      private: true,
      devDependencies: {
        '@opentelemetry/api-logs': '0.210.0',
        '@opentelemetry/sdk-node': '0.210.0',
      },
    });

    // Assert
    assert.deepEqual(findings, []);
  });

  test('an override in the root manifest is reported, at the top and below another package', async () => {
    // Act
    const findings = await lintManifest(
      {},
      {
        file: 'package.json',
        root: {
          private: true,
          overrides: {
            '@opentelemetry/api': '1.9.1',
            '@opentelemetry/sdk-node': { '@opentelemetry/api': '1.9.1' },
          },
        },
      },
    );

    // Assert
    assert.deepEqual(
      findings.map(({ ruleId }) => ruleId),
      [OVERRIDE, OVERRIDE],
    );
    assert.match(
      findings[0]?.message ?? '',
      /Remove the entry and give the dependency a caret range, such as \^1\.9\.1\.$/,
    );
  });

  test('an override of another package is not reported', async () => {
    // Act
    const findings = await lintManifest(
      {},
      {
        file: 'package.json',
        root: {
          private: true,
          overrides: {
            '@opentelemetry/api-logs': '0.210.0',
            react: { scheduler: '0.27.0' },
          },
        },
      },
    );

    // Assert
    assert.deepEqual(findings, []);
  });
});
