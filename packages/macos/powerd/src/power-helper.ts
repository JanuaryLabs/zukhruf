import { Command, Coprocess, ProcessEndedError } from '@zukhruf/process';

import { HelperExitError } from './helper-exit-error.ts';
import { PowerMonitor } from './power-monitor.ts';
import { stateLine } from './power-state.ts';

/** The helper executable at a path. start() runs one helper for one monitor. */
export class PowerHelper {
  readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  /**
   * Starts the helper, with no shell and an empty environment, and resolves
   * when it has written the state. The signal ends the helper.
   */
  async start({
    signal,
  }: { readonly signal?: AbortSignal } = {}): Promise<PowerMonitor> {
    let started;
    try {
      started = await new Command(this.path, [], {
        env: {},
        clock: globalThis,
        name: 'zukhruf-power-events',
      }).start({
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
        ready: { line: /^\{"state":/ },
        ...(signal && { signal }),
      });
    } catch (error) {
      if (error instanceof ProcessEndedError)
        throw new HelperExitError(error.end, error.stderr, { cause: error });
      throw error;
    }
    const helper = new Coprocess(started);
    const { state } = stateLine.parse(await helper.receive());
    return new PowerMonitor(helper, state, signal);
  }
}
