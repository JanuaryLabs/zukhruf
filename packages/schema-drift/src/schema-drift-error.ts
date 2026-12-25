import type { DriftedObject, RemovedTable } from './drift.ts';

/**
 * check found an object that is missing or stale, or apply with rows 'keep'
 * found a table with rows that the declaration no longer names as a table
 * (ADR 0016).
 * The next step: apply the declaration, or move the rows.
 */
export class SchemaDriftError extends Error {
  override readonly name = 'SchemaDriftError';
  readonly objects: readonly (DriftedObject | RemovedTable)[];

  constructor(objects: readonly DriftedObject[] | readonly RemovedTable[]) {
    super(
      [
        'The database does not store the declaration as declared:',
        ...objects.map((object) =>
          object.drift === 'removed'
            ? `  ${object.name} (${object.kind}) is removed and has ${object.rows} rows.`
            : `  ${object.name} (${object.kind}) is ${object.drift}.`,
        ),
        objects.some(({ drift }) => drift === 'removed')
          ? "Move the rows, or apply with rows: 'replace'."
          : 'Apply the declaration.',
      ].join('\n'),
    );
    this.objects = objects;
  }
}
