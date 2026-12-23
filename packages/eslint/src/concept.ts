import type { ESLint, Linter } from 'eslint';

import type { Applies, Namespace } from './presets.ts';

/** A rule of any language that a plugin can hold: JavaScript, JSON, YAML or Markdown. */
export type RuleDefinition = NonNullable<ESLint.Plugin['rules']>[string];

/**
 * One concern the package lints (React Router links, Hono routes, …): its
 * rules and the config that turns them on. A consumer picks concerns by config
 * name (`extends: ['zukhruf/react-router']`).
 */
export interface Concept {
  /** The config's name; consumers extend `zukhruf/<name>`. */
  readonly name: string;
  /** Whether the config covers each file of its kind or the place a host gives it. */
  readonly applies: Applies;
  /** The concept's rules in the `zukhruf` plugin. */
  readonly rules: Readonly<Record<string, RuleDefinition>>;
  /**
   * Builds the config. Its first object registers `plugins` with no `files`, so
   * a repo can set a rule's options in any scope; each rule keeps its own scope.
   */
  config(plugins: Readonly<Record<string, ESLint.Plugin>>): Linter.Config[];
}

/** `severity` for every rule of `rules`, under the prefix of the plugin that holds them. */
export function enable(
  rules: Readonly<Record<string, RuleDefinition>>,
  severity: Linter.RuleSeverity = 'error',
  namespace: Namespace = 'zukhruf',
): Linter.RulesRecord {
  return Object.fromEntries(
    Object.keys(rules).map((name) => [`${namespace}/${name}`, severity]),
  );
}
