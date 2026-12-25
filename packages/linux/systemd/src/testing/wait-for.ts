/**
 * Text to put before a module that runs in a machine: it cannot import
 * `waitFor()` of `@zukhruf/testing/async`, and this gives it the same contract.
 * `waitFor(check)` calls `check` until it ends without an error, and resolves
 * with its value. After a minute, also when a check never ends, it rejects with
 * the text of the check. Its `cause` is the last error of the check, or the text
 * "The check did not end." when no call of the check ended.
 * `waitForState(unit, expected)` waits until `state()` of a handle has all that
 * `expected` has, and resolves with the state.
 */
export const WAIT_FOR = `
  const waitFor = async (check) => {
    const { setTimeout: delay } = process.getBuiltinModule('node:timers/promises');
    const signal = AbortSignal.timeout(60_000);
    const limit = new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    let last = 'The check did not end.';
    for (;;) {
      try {
        return await Promise.race([Promise.try(check), limit]);
      } catch (error) {
        if (error !== signal.reason) last = error;
        if (signal.aborted) throw new Error('Waited a minute for ' + check, { cause: last });
      }
      await delay(50);
    }
  };
  const waitForState = (unit, expected) => waitFor(async () => {
    const state = await unit.state();
    process.getBuiltinModule('node:assert/strict').partialDeepStrictEqual(state, expected);
    return state;
  });
`;
