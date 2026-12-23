import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Linter } from 'eslint';

import zukhruf from './index.ts';
import modernNode from './modern-node.ts';
import island, { manifest } from './nx.ts';
import hermes from './react-native.ts';
import react from './react.ts';
import shadcnStrict from './shadcn-strict.ts';
import tailwind from './tailwind.ts';

function isWarning(entry: Linter.RuleEntry | undefined): boolean {
  const severity = Array.isArray(entry) ? entry[0] : entry;
  return severity === 'warn' || severity === 1;
}

test('the configs of the package set each rule to error, and only no-of-suffix and no-static-method to warn', () => {
  // Arrange
  const configs: Linter.Config[] = [
    ...[zukhruf, island, manifest, hermes, modernNode].flatMap((plugin) =>
      Object.values(plugin.configs).flat(),
    ),
    ...react,
    ...shadcnStrict,
    ...tailwind,
  ];

  // Act
  const warnings = configs
    .flatMap(({ rules }) => Object.entries(rules ?? {}))
    .filter(([, entry]) => isWarning(entry))
    .map(([rule]) => rule);

  // Assert
  assert.deepEqual(
    new Set(warnings),
    new Set(['zukhruf/no-of-suffix', 'zukhruf/no-static-method']),
  );
});
