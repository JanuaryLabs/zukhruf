import { ArguAna, SCIDOCS } from '../../src/index.ts';

// The task of the run: MTEB_TASK=SCIDOCS, or ArguAna.
export function task(): ArguAna | SCIDOCS {
  const name = process.env['MTEB_TASK'] ?? 'ArguAna';
  if (name === 'ArguAna') return new ArguAna();
  if (name === 'SCIDOCS') return new SCIDOCS();
  throw new RangeError(`MTEB_TASK is ArguAna or SCIDOCS, not ${name}`);
}
