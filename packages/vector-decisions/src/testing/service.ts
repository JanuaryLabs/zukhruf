import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import type { MockEmbeddingModelV4 } from 'ai/test';

import type { DecisionService } from '../index.ts';
import { goldenService } from './venn-golden.ts';

// A service whose calibrations file is in `registryDirectory`: with no file
// there, each question divides by choice_temperature.
export async function service(
  registryDirectory: string,
  database: DatabaseSync,
  model: MockEmbeddingModelV4,
): Promise<DecisionService> {
  return goldenService({
    registryPath: join(registryDirectory, 'calibrations.json'),
    database,
    model,
  });
}
