import test from '../../test.json' with { type: 'json' };

// A test file of `node:test`: the plugin finds the project roots by it, and
// `run.ts` narrows the run by it.
export const testFile = new RegExp(test.testFile);
