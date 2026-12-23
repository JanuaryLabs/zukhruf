import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Linter } from 'eslint';

import packageManifest from '../../package.json' with { type: 'json' };
import hermes from '../hermes/plugin.ts';
import island from '../island/plugin.ts';
import manifest from '../manifest/plugin.ts';
import modernNode from '../modern-node/plugin.ts';
import zukhruf from '../plugin.ts';
import react from '../react.ts';
import shadcnStrict from '../react/strict.ts';
import tailwind from '../tailwind.ts';
import tests from '../test-files/plugin.ts';

// Rules whose options are one list a repo fills with its own entries. Flat
// config keeps one options array per key, so a package that set them would be
// replaced by the repo, or would replace the repo's entries.
const REPO_OWNED = [
  'no-restricted-syntax',
  'no-restricted-imports',
  '@typescript-eslint/no-restricted-imports',
];

const presetPlugins = [zukhruf, island, manifest, hermes, modernNode];
// `tests` has rules and no config: `zukhruf/tests` turns them on (ADR 0028).
const plugins = [...presetPlugins, tests];

function configsOf(plugin: { configs: Record<string, Linter.Config[]> }) {
  return Object.entries(plugin.configs).flatMap(([name, configs]) =>
    configs.map((config) => ({ name, config })),
  );
}

// A subpath config ships too: `@zukhruf/eslint/shadcn-strict` and
// `@zukhruf/eslint/tailwind` turn on rules of the plugin that no config of the
// plugin turns on, and `@zukhruf/eslint/react` turns on community rules.
const shipped = [
  ...presetPlugins.flatMap(configsOf),
  ...react.map((config) => ({ name: 'react', config })),
  ...shadcnStrict.map((config) => ({ name: 'shadcn-strict', config })),
  ...tailwind.map((config) => ({ name: 'tailwind', config })),
];

// ADR 0021: the check finds a preset's blocks in a host's config by a segment
// of the block's name, between `>`, that starts with the namespace of a plugin
// that has configs.
test('every shipped block has a name with a segment that the namespace of a plugin with configs starts', () => {
  const namespaces = presetPlugins.map(({ meta }) => meta.namespace);
  const offenders = shipped
    .filter(
      ({ config }) =>
        !String(config.name)
          .split('>')
          .some((segment) =>
            namespaces.some((namespace) =>
              segment.trim().startsWith(`${namespace}/`),
            ),
          ),
    )
    .map(({ name, config }) => `${name}: ${String(config.name)}`);
  assert.deepEqual(offenders, []);
});

// ADR 0021: the check finds the package's plugins in a host's config by their
// `meta.name`.
test('every plugin names the package or a subpath of it', () => {
  const offenders = plugins
    .map(({ meta }) => meta.name)
    .filter(
      (name) =>
        name !== packageManifest.name &&
        !name.startsWith(`${packageManifest.name}/`),
    );
  assert.deepEqual(offenders, []);
});

test('no shipped config sets a rule that a repo owns', () => {
  const offenders = shipped.flatMap(({ name, config }) =>
    Object.keys(config.rules ?? {})
      .filter((rule) => REPO_OWNED.includes(rule))
      .map((rule) => `${name}: ${rule}`),
  );
  assert.deepEqual(offenders, []);
});

test('every shipped glob starts with ** so it matches from any folder', () => {
  const offenders = shipped.flatMap(({ name, config }) =>
    [...(config.files ?? []).flat(), ...(config.ignores ?? [])]
      .filter((glob) => typeof glob !== 'string' || !glob.startsWith('**'))
      .map((glob) => `${name}: ${String(glob)}`),
  );
  assert.deepEqual(offenders, []);
});

test('each package rule is turned on by exactly one config', () => {
  const namespaces = plugins.map(({ meta }) => meta.namespace);
  const owners = new Map<string, Set<string>>();
  for (const { name, config } of shipped) {
    for (const rule of Object.keys(config.rules ?? {})) {
      if (!namespaces.some((key) => rule.startsWith(`${key}/`))) {
        continue;
      }
      owners.set(rule, (owners.get(rule) ?? new Set()).add(name));
    }
  }
  const declared = plugins.flatMap(({ meta, rules }) =>
    Object.keys(rules).map((rule) => `${meta.namespace}/${rule}`),
  );

  assert.deepEqual(
    declared.filter((rule) => owners.get(rule)?.size !== 1),
    [],
    'Every rule needs one config that turns it on, and only one',
  );
});
