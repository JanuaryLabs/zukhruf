import type { DriftedObject } from './drift.ts';

/**
 * check found an object that is missing or stale (ADR 0016). The next step:
 * apply the declaration.
 */
export class SchemaDriftError extends Error {
  override readonly name = 'SchemaDriftError';
  readonly objects: readonly DriftedObject[];

  constructor(objects: readonly DriftedObject[]) {
    super(
      [
        'The database does not store the declaration as declared:',
        ...objects.map(
          ({ name, kind, drift }) => `  ${name} (${kind}) is ${drift}.`,
        ),
        'Apply the declaration.',
      ].join('\n'),
    );
    this.objects = objects;
  }
}
