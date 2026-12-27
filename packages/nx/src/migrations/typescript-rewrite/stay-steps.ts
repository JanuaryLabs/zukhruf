import type { Unfollowed } from './export-rename.ts';

const and = new Intl.ListFormat('en-GB', { type: 'conjunction' });
const or = new Intl.ListFormat('en-GB', { type: 'disjunction' });

/** What a person reads about a place that stays: `<what>, so it stays; <step> by hand.` */
export interface StayStep {
  /** What the place does with the module. */
  readonly what: string;
  /** Where an old name can be read there, and the new name for it. */
  readonly step: string;
}

/**
 * The step to take by hand for each place that an ExportRename of the same
 * module and names leaves as it is.
 */
export class StaySteps {
  readonly #steps: Readonly<Record<Unfollowed['kind'], StayStep>>;

  constructor({
    module,
    names,
  }: {
    readonly module: string;
    /** Each old name to its new one. */
    readonly names: ReadonlyMap<string, string>;
  }) {
    const renames = and.format(
      Array.from(
        names,
        ([oldName, newName]) => `${newName} in place of ${oldName}`,
      ),
    );
    this.#steps = {
      'star-export': {
        what: `re-exports every name of '${module}', which no longer exports ${and.format(names.keys())}`,
        step: `where a module takes an old name from this file, take ${renames}`,
      },
      require: {
        what: `loads '${module}' with a require() that the rename cannot follow`,
        step: `where an old name is read from its value, read ${renames}`,
      },
      cast: {
        what: `reads '${module}' through a cast, which hides its names from the rename`,
        step: `where an old name is read through it, read ${renames}`,
      },
      'computed-read': {
        what: `reads '${module}' by a key that is no plain name`,
        step: `where the key is an old name, read ${renames}`,
      },
      'passed-on': {
        what: `exports or passes on the whole of '${module}'`,
        step: `where the code that takes it reads an old name, read ${renames}`,
      },
      'module-string': {
        what: `names '${module}' in a string`,
        step: `where the code around it has an old name, write ${renames}`,
      },
      'code-text': {
        what: `has a text or a comment that names '${module}' with ${or.format(names.keys())}`,
        step: `where it means an export of the module, write ${renames}`,
      },
      'module-declaration': {
        what: `has a declare module of '${module}', or an import or a re-export of it inside a block`,
        step: `where an old name is in it, write ${renames}`,
      },
      'types-reference': {
        what: `loads the types of '${module}' with a reference directive`,
        step: `where an old name is read through them, read ${renames}`,
      },
    };
  }

  for({ kind }: Unfollowed): StayStep {
    return this.#steps[kind];
  }
}
