import { isDeepStrictEqual } from 'node:util';

import type { ESLint } from 'eslint';

type RuleEntry = [number, ...unknown[]];

/**
 * One way the host's config of a file is weaker than the preset's
 * (docs/adr/0021, step 2). A raise is not one.
 */
export type Weakening =
  | {
      /** A lower severity: `off`, also when the host has no entry, or `warn` for an `error`. */
      readonly kind: 'severity';
      readonly rule: string;
      readonly host: number;
      readonly preset: number;
    }
  | {
      /** The same or a higher severity, with options that are not deep-equal. */
      readonly kind: 'options';
      readonly rule: string;
      readonly host: readonly unknown[];
      readonly preset: readonly unknown[];
    }
  | {
      /** The preset sets `noInlineConfig: true`, and the host does not. */
      readonly kind: 'noInlineConfig';
      readonly host: boolean | undefined;
    };

const SEVERITIES = ['off', 'warn', 'error'];

/** `off`, `warn` or `error` for a numeric severity. */
export function severityName(severity: number): string {
  return SEVERITIES[severity] ?? String(severity);
}

function ruleWeakening(
  rule: string,
  [presetSeverity, ...presetOptions]: RuleEntry,
  hostEntry: RuleEntry | undefined,
): Weakening[] {
  const [hostSeverity, ...hostOptions] = hostEntry ?? [0];
  if (hostSeverity < presetSeverity)
    return [
      { kind: 'severity', rule, host: hostSeverity, preset: presetSeverity },
    ];
  if (!isDeepStrictEqual(hostOptions, presetOptions))
    return [
      { kind: 'options', rule, host: hostOptions, preset: presetOptions },
    ];
  return [];
}

/** Each way `host`, a file's config, is weaker than `preset`, the preset's config of the same file. */
export function weakenings(
  host: ESLint.CalculatedConfig,
  preset: ESLint.CalculatedConfig,
): Weakening[] {
  const rules = Object.entries(preset.rules ?? {}).flatMap(([rule, entry]) =>
    entry[0] === 0 ? [] : ruleWeakening(rule, entry, host.rules?.[rule]),
  );
  const inline: Weakening[] =
    preset.linterOptions.noInlineConfig === true &&
    host.linterOptions.noInlineConfig !== true
      ? [{ kind: 'noInlineConfig', host: host.linterOptions.noInlineConfig }]
      : [];
  return [...rules, ...inline];
}

/** The text of `weakening` in a finding line. */
export function findingText(weakening: Weakening): string {
  switch (weakening.kind) {
    case 'severity':
      return `${weakening.rule} is ${severityName(weakening.host)} (preset: ${severityName(weakening.preset)})`;
    case 'options':
      return `${weakening.rule} has the options ${JSON.stringify(weakening.host)} (preset: ${JSON.stringify(weakening.preset)})`;
    case 'noInlineConfig':
      return `linterOptions.noInlineConfig is ${String(weakening.host)} (preset: true)`;
  }
}
