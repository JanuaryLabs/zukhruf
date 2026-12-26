import { valid } from 'semver';

export interface Pin {
  readonly operator: '' | '^' | '~';
  /** The version as npm reads it: with no `v` prefix and no build metadata. */
  readonly version: string;
}

/**
 * An exact, `^` or `~` pin of one version; undefined for a spec of another
 * form, such as a range, a tag or `workspace:*`. A pin moves to a new version
 * in its own style as `${pin.operator}${version}`. @zukhruf/git-hooks holds a
 * copy of this rule (docs/copied-code.md).
 */
export function parsePin(range: string): Pin | undefined {
  const spec = range.trim();
  const first = spec[0];
  const operator = first === '^' || first === '~' ? first : '';
  const version = valid(spec.slice(operator.length));
  return version === null ? undefined : { operator, version };
}
