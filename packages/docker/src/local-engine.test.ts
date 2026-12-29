import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  localEngineSocket,
  skipWithoutLocalEngine,
} from './testing/local-engine.ts';
import { ENTRY, lastJson, runScenario } from './testing/scenario.ts';

const engineSocket = await localEngineSocket(process.env);

describe('the local engine of this machine on its Unix socket', () => {
  test(
    '20 requests in sequence on one kept connection give no MaxListenersExceededWarning',
    { skip: skipWithoutLocalEngine(engineSocket) },
    async (t) => {
      // Arrange
      const scenario = `
import { Docker } from ${JSON.stringify(ENTRY)};
const warnings = [];
process.on('warning', (warning) => warnings.push(warning.name + ': ' + warning.message));
const docker = await Docker.connect({ clock: globalThis, host: ${JSON.stringify(`unix://${String(engineSocket)}`)} });
for (let request = 0; request < 20; request++) await docker.info();
await docker[Symbol.asyncDispose]();
console.log(JSON.stringify({ warnings }));
`;

      // Act
      const result = await runScenario(scenario, {}, t.signal);

      // Assert
      assert.deepEqual(lastJson(result), { warnings: [] }, result.stderr);
    },
  );
});
