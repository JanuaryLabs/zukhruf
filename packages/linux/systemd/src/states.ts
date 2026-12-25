import type { ActiveState } from './directives.generated.ts';
import { type AbsolutePath, isAbsolutePath } from './names.ts';
import { isWord } from './table.ts';
import type { UnitFileState } from './unit-files.ts';

/** A unit that the manager has no usable definition of. */
export type NotLoaded = {
  /** The unit can still be active, when its file went away, was masked or broke after the start and the manager reloaded. */
  readonly activeState: ActiveState;
} & (
  | { readonly loadState: 'not-found' }
  | { readonly loadState: 'masked' }
  | {
      readonly loadState: 'bad-setting' | 'error';
      readonly loadError: string;
    }
);

export interface Loaded {
  readonly loadState: 'loaded';
  readonly activeState: ActiveState;
  /** The word of systemd for the unit type, such as `waiting`, `running` or `auto-restart`. */
  readonly subState: string;
  /** The state of the file when the manager first read it after its last reload: `UnitFiles.state()` gives the one of now. It can be newer than what the manager loaded: `masked`, and `bad` for one that is gone or that systemd cannot read. 'static': the file has no [Install] section. undefined: the unit has no file, such as a slice that systemd made. */
  readonly unitFileState: UnitFileState | 'bad' | undefined;
}

/** The properties that `notLoaded()` and `loaded()` read. */
export const STATE_PROPERTIES = [
  'LoadState',
  'LoadError',
  'ActiveState',
  'SubState',
  'UnitFileState',
] as const;

type StateFacts = Readonly<Record<(typeof STATE_PROPERTIES)[number], string>>;

export const ACTIVE_STATES = {
  active: true,
  reloading: true,
  inactive: true,
  failed: true,
  activating: true,
  deactivating: true,
  maintenance: true,
  refreshing: true,
} as const satisfies Record<ActiveState, true>;

/** The words of `is-enabled`. */
export const UNIT_FILE_STATES = {
  enabled: true,
  'enabled-runtime': true,
  linked: true,
  'linked-runtime': true,
  alias: true,
  masked: true,
  'masked-runtime': true,
  static: true,
  indirect: true,
  disabled: true,
  generated: true,
  transient: true,
} as const satisfies Record<UnitFileState, true>;

/** undefined: the unit is loaded. */
export function notLoaded({
  LoadState,
  LoadError,
  ActiveState,
}: StateFacts): NotLoaded | undefined {
  const activeState = knownWord(ACTIVE_STATES, 'ActiveState', ActiveState);
  switch (LoadState) {
    case 'loaded':
      return undefined;
    case 'not-found':
    case 'masked':
      return { loadState: LoadState, activeState };
    case 'bad-setting':
    case 'error':
      return { loadState: LoadState, activeState, loadError: LoadError };
    default:
      throw unknownWord('LoadState', LoadState);
  }
}

export function loaded(facts: StateFacts): Loaded {
  return {
    loadState: 'loaded',
    activeState: knownWord(ACTIVE_STATES, 'ActiveState', facts.ActiveState),
    subState: facts.SubState,
    unitFileState: unitFileState(facts.UnitFileState),
  };
}

function unitFileState(word: string): Loaded['unitFileState'] {
  if (word === '') return undefined;
  if (word === 'bad') return word;
  return knownWord(UNIT_FILE_STATES, 'UnitFileState', word);
}

/** The value of a property that has a fixed list of words. */
export function knownWord<W extends string>(
  words: Readonly<Record<W, true>>,
  property: string,
  value: string,
): W {
  if (!isWord(words, value)) throw unknownWord(property, value);
  return value;
}

/** The value of a property that is a path of the machine of the manager. */
export function knownPath(property: string, value: string): AbsolutePath {
  if (!isAbsolutePath(value)) throw unknownWord(property, value);
  return value;
}

/** Whether the property has a value that systemctl did not print: it writes this word for a text with a newline. A `LoadError` keeps the word, because it is a text for a person and no name of anything. */
export function isUnprinted(value: string): boolean {
  return value === '[unprintable]';
}

/** `knownPath()` for a path that can have a newline. undefined: systemctl did not print it. */
export function printedPath(
  property: string,
  value: string,
): AbsolutePath | undefined {
  return isUnprinted(value) ? undefined : knownPath(property, value);
}

/** The error for a value that the types of this package do not have. A host prints the message, so the value is not in it. */
export function unknownWord(property: string, value: string): Error {
  return new Error(
    `systemctl gave ${value === '' ? 'no value' : 'an unknown value'} for ${property}`,
  );
}
