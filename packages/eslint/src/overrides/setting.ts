import type { ESLint, Linter } from 'eslint';

import type { Weakening } from './weakenings.ts';

/** What a weakening changes in a block of a config. */
export interface Setting {
  /** Tells this setting from each other one of the same blocks. */
  readonly key: string;
  isSetBy(block: Linter.Config): boolean;
  /** `block` without this setting, so the blocks before it decide the value. */
  removedFrom(block: Linter.Config): Linter.Config;
  valueIn(config: ESLint.CalculatedConfig | undefined): unknown;
}

class RuleEntry implements Setting {
  readonly key: string;
  readonly #rule: string;

  constructor(rule: string) {
    this.key = `rules.${rule}`;
    this.#rule = rule;
  }

  isSetBy(block: Linter.Config): boolean {
    return block.rules?.[this.#rule] !== undefined;
  }

  removedFrom(block: Linter.Config): Linter.Config {
    const { [this.#rule]: _removed, ...rules } = block.rules ?? {};
    return { ...block, rules };
  }

  valueIn(config: ESLint.CalculatedConfig | undefined): unknown {
    return config?.rules?.[this.#rule];
  }
}

class NoInlineConfig implements Setting {
  readonly key = 'linterOptions.noInlineConfig';

  isSetBy(block: Linter.Config): boolean {
    return block.linterOptions?.noInlineConfig !== undefined;
  }

  removedFrom(block: Linter.Config): Linter.Config {
    const { noInlineConfig: _removed, ...linterOptions } =
      block.linterOptions ?? {};
    return { ...block, linterOptions };
  }

  valueIn(config: ESLint.CalculatedConfig | undefined): unknown {
    return config?.linterOptions.noInlineConfig;
  }
}

/** The setting that `weakening` changes. */
export function changedSetting(weakening: Weakening): Setting {
  return weakening.kind === 'noInlineConfig'
    ? new NoInlineConfig()
    : new RuleEntry(weakening.rule);
}
