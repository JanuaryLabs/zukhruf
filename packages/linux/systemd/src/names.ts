import { createMac } from 'node:crypto';
import { posix } from 'node:path';

/** Node.js has this since 26.9, and `@types/node` 26.6.12 does not have it yet. */
declare module 'node:crypto' {
  function createMac(
    algorithm: 'siphash',
    key: Uint8Array,
    options: { outputLength: number },
  ): { update(data: string): { final(encoding: 'hex'): string } };
}

/** Each unit type of systemd.unit(5). */
export const UNIT_TYPES = [
  'service',
  'socket',
  'device',
  'mount',
  'automount',
  'swap',
  'target',
  'path',
  'timer',
  'slice',
  'scope',
] as const;
export type UnitType = (typeof UNIT_TYPES)[number];
export type UnitName<T extends UnitType = UnitType> = `${string}.${T}`;
/** A unit file for many units: `worker@.service`. */
export type TemplateName<T extends UnitType = UnitType> = `${string}@.${T}`;

/** For a name that systemd printed: only its suffix is checked. */
export function isUnitName(value: unknown): value is UnitName {
  return typeof value === 'string' && typeOfName(value) !== undefined;
}

/** The type of a unit by the suffix of its name. undefined: the name has the suffix of no unit. */
export function typeOfName(name: string): UnitType | undefined {
  return UNIT_TYPES.find((type) => name.endsWith(`.${type}`));
}

/** systemd expands no `~` here. */
export type AbsolutePath = `/${string}`;

/** Whether a path, such as one from `path.join()`, is an `AbsolutePath`, after `path.isAbsolute` of `node:path`. */
export function isAbsolutePath(path: string): path is AbsolutePath {
  return posix.isAbsolute(path);
}

/** systemd.unit(5): the longest name of a unit, with its suffix. */
const UNIT_NAME_MAX = 255;
/** limits.h of Linux: the bytes of one component of a path. */
const NAME_MAX = 255;
/** limits.h of Linux: the bytes of a path, with the NUL byte at its end. */
const PATH_MAX = 4096;
/** `LONG_UNIT_NAME_HASH_KEY` in unit-name.c of systemd. */
const LONG_UNIT_NAME_HASH_KEY = Uint8Array.fromHex(
  'ecf237fb58324a32849f069b0d21eb9a',
);

/** `worker@.service` and `a/b` give `worker@a-b.service`, escaped as systemd-escape(1) does. */
export function instanceName<T extends UnitType>(
  template: TemplateName<T>,
  instance: string,
): UnitName<T> {
  if (!/^[\w:.\\-]+@\.[a-z]+$/.test(template))
    throw new RangeError(
      `${JSON.stringify(template)} is not the name of a template`,
    );
  if (instance === '')
    throw new RangeError(`An instance of ${template} needs a text`);
  const suffix = template.indexOf('@') + 1;
  const name = `${template.slice(0, suffix)}${escape(instance, JSON.stringify(instance))}${template.slice(suffix)}`;
  if (!isInstance(name, template))
    throw new RangeError(
      `${name} is longer than the ${UNIT_NAME_MAX} characters of a unit name`,
    );
  return name;
}

/** `/home/me/data` and `mount` give `home-me-data.mount`, the name that systemd gives the unit of the path. A name of more than 255 characters is cut and ends in a hash, as systemd does it. `systemd-escape --path` prints that one whole, and no unit can have it. */
export function pathUnitName<T extends UnitType>(
  path: AbsolutePath,
  type: T,
): UnitName<T> {
  return namedPathUnitName(path, type, 'The path');
}

/** As `pathUnitName`. `named` is what the message calls the path. */
export function namedPathUnitName<T extends UnitType>(
  path: AbsolutePath,
  type: T,
  named: string,
): UnitName<T> {
  const components = path
    .split('/')
    .filter((component) => component !== '' && component !== '.');
  // The parent of the root is the root, so a `..` counts only after a folder.
  const first = components.findIndex((component) => component !== '..');
  const names = first === -1 ? [] : components.slice(first);
  if (names.includes('..'))
    throw new RangeError(`${named} has a ".." after a folder`);
  if (names.some((name) => Buffer.byteLength(name) > NAME_MAX))
    throw new RangeError(
      `${named} has a component of more than ${NAME_MAX} bytes`,
    );
  const relative = names.join('/');
  if (Buffer.byteLength(`/${relative}\0`) > PATH_MAX)
    throw new RangeError(`${named} is longer than a path of Linux`);
  const prefix = relative === '' ? '-' : escape(relative, named);
  const name: UnitName<T> = `${prefix}.${type}`;
  if (name.length <= UNIT_NAME_MAX) return name;
  const hash = longNameHash(name);
  const kept = UNIT_NAME_MAX - `_${hash}.${type}`.length;
  return `${name.slice(0, kept)}_${hash}.${type}`;
}

/** As `unit_name_hash_long()` of systemd, which also hashes the NUL at the end of the name. */
function longNameHash(name: UnitName): string {
  return createMac('siphash', LONG_UNIT_NAME_HASH_KEY, { outputLength: 8 })
    .update(`${name}\0`)
    .final('hex');
}

function escape(text: string, named: string): string {
  checkArgument(text, named);
  return text
    .replaceAll(/^\.|[^\w:./]/gu, (character) =>
      Array.from(
        Buffer.from(character),
        (byte) => `\\x${byte.toString(16).padStart(2, '0')}`,
      ).join(''),
    )
    .replaceAll('/', '-');
}

/** `named` is what the message calls the text, which can be a secret. */
export function checkArgument(text: string, named: string): void {
  if (text.includes('\0') || !text.isWellFormed())
    throw new RangeError(
      `${named} has a NUL or half of a surrogate pair, which no argument of a program can hold`,
    );
}

function isInstance<T extends UnitType>(
  name: string,
  template: TemplateName<T>,
): name is UnitName<T> {
  return (
    name.length <= UNIT_NAME_MAX &&
    name.endsWith(template.slice(template.indexOf('@') + 1))
  );
}
