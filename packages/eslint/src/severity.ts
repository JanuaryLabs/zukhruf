import type { Config } from 'eslint/config';

/**
 * `config` with each of its warnings raised to an error, options kept: the
 * presets set their rules to error (docs/adr/0031), and some community configs
 * set theirs to warn.
 */
export function warningsAsErrors(config: Config): Config {
  if (config.rules === undefined) return config;
  const rules = Object.entries(config.rules).map(
    ([rule, entry]): [string, typeof entry] => {
      const [severity, ...options] = Array.isArray(entry) ? entry : [entry];
      return severity === 'warn' || severity === 1
        ? [rule, ['error', ...options]]
        : [rule, entry];
    },
  );
  return { ...config, rules: Object.fromEntries(rules) };
}
