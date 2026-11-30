import assert from 'node:assert/strict';
import { availableParallelism } from 'node:os';
import { describe, test } from 'node:test';

import {
  type RuleUnderTest,
  reportedLines,
} from '../testing/reported-lines.ts';

const RULE: RuleUnderTest = {
  id: 'zukhruf/no-zod-to-json-schema',
  configs: ['zukhruf/base'],
  message: /returns \{\} .*Use z\.toJSONSchema\(schema\) of zod 4\./,
};

// Each test starts processes of its own over a workspace of its own, so the
// tests run at the same time, as many as this machine's processors.
describe(
  'no-zod-to-json-schema',
  { concurrency: availableParallelism() },
  () => {
    test('an import of zod-to-json-schema is reported in every form: static, type-only, a subpath, a re-export and a dynamic import', async () => {
      // Act
      const lines = await reportedLines(RULE, 'src/schema.ts', [
        `import { zodToJsonSchema } from 'zod-to-json-schema';`,
        `import type { JsonSchema7Type } from 'zod-to-json-schema';`,
        `import { parseDef } from 'zod-to-json-schema/dist/esm/parseDef.js';`,
        `export { zodToJsonSchema as toSchema } from 'zod-to-json-schema';`,
        `export const lazy = await import('zod-to-json-schema');`,
        `export type { JsonSchema7Type, parseDef, zodToJsonSchema };`,
      ]);

      // Assert
      assert.deepEqual(lines, [1, 2, 3, 4, 5]);
    });

    test('zod with its own z.toJSONSchema, and a package whose name only starts with zod-to-json-schema, are not reported', async () => {
      // Act
      const lines = await reportedLines(RULE, 'src/schema.ts', [
        `import { z } from 'zod';`,
        `import { toJSONSchema } from 'zod/v4';`,
        `import { convert } from 'zod-to-json-schema-adjacent';`,
        `export const schema = z.toJSONSchema(z.object({ name: z.string() }));`,
        `export { convert, toJSONSchema };`,
      ]);

      // Assert
      assert.deepEqual(lines, []);
    });
  },
);
