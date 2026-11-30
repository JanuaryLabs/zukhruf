import type { Score } from '../report/index.ts';

export const higher = (name: string): Score => ({ name, higherIsBetter: true });
