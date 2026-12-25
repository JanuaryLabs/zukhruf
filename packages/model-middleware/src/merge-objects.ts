/**
 * The settings of a call over its defaults, rule for rule as `mergeObjects`
 * of ai 7.1.5 (`src/util/merge-objects.ts:14-84`; in the build,
 * `dist/default-stop-condition-YABckTKR.js:1011`), which merges for
 * `defaultSettingsMiddleware` and `defaultEmbeddingSettingsMiddleware`: a
 * value of the call wins, an undefined value of the call keeps the default,
 * two plain objects merge at every depth, an array, a `Date` or a `RegExp` is
 * replaced whole, and the keys `__proto__`, `constructor` and `prototype` of
 * the call are skipped. ai exports it only through `ai/internal`, an entry for
 * its own packages, so this package copies its rules (docs/adr/0013).
 */
export function mergeObjects<Params extends object>(
  settings: NoInfer<Partial<Params>>,
  params: Params,
): Params {
  // The shallow merge, which the rules below correct key by key.
  const result = { ...settings, ...params };
  correct(result, settings, params);
  return result;
}

/**
 * The call under the settings that override it: `mergeObjects` with its sides
 * swapped, so a setting wins over the call, a setting left out keeps the
 * call's value, and two plain objects, such as the provider options, merge at
 * every depth (docs/adr/0029).
 */
export function overrideObjects<Params extends object>(
  params: Params,
  settings: NoInfer<Partial<Params>>,
): Params {
  const result = { ...params, ...settings };
  correct(result, params, settings);
  return result;
}

/**
 * The settings of an override: at least one of them, as an override with none
 * has no effect (docs/adr/0029).
 */
export type OverrideSettings<Settings> = {
  [Key in keyof Settings]-?: Required<Pick<Settings, Key>> & Partial<Settings>;
}[keyof Settings];

function merge(base: object, overrides: object): object {
  const result = { ...base, ...overrides };
  correct(result, base, overrides);
  return result;
}

function correct(result: object, base: object, overrides: object): void {
  for (const [key, value] of Object.entries(overrides)) {
    const baseValue: unknown = Reflect.get(base, key);
    if (
      value === undefined ||
      key === '__proto__' ||
      key === 'constructor' ||
      key === 'prototype'
    ) {
      if (Object.hasOwn(base, key)) define(result, key, baseValue);
      else Reflect.deleteProperty(result, key);
    } else if (mergeable(value) && mergeable(baseValue))
      define(result, key, merge(baseValue, value));
  }
}

// An own property, as the spread makes one: never the setter of __proto__.
function define(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function mergeable(value: unknown): value is object {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    !(value instanceof Date) &&
    !(value instanceof RegExp)
  );
}
