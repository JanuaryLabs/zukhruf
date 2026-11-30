import type { WallClock } from '@zukhruf/async';

import type { FileOutput } from '../dependencies/codecarbon-output.ts';
import type { EmissionsTracker } from '../dependencies/codecarbon.ts';
import { NoEmissionsRowWarning } from './no-emissions-row-warning.ts';

// The arguments of codecarbon's EmissionsTracker that the extension takes,
// with codecarbon's defaults.
export type EmissionsTrackerExtensionOptions = {
  readonly clock: WallClock;
  // output_dir: the folder of the CSV, "." (the current folder).
  readonly outputDir?: string;
  // output_file: "emissions.csv".
  readonly outputFile?: string;
  // project_name: "codecarbon".
  readonly projectName?: string;
  // experiment_id.
  readonly experimentId?: string;
};

// What promptfoo gives the afterAll hook, as far as the extension reads it.
export type AfterAllHookContext = { readonly evalId: string };

type Tracking =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'tracking';
      readonly tracker: EmissionsTracker;
      readonly output: FileOutput;
    };

// A promptfoo extension that tracks the CO₂ emissions of an eval with
// codecarbon's EmissionsTracker and save_to_file=True: beforeAll starts a
// tracker, and afterAll stops it and appends the EmissionsData row of the
// run, whose run_id is the evalId of promptfoo, to codecarbon's CSV. As
// codecarbon's __init__, beforeAll fails on an output folder that does not
// exist. When another run holds codecarbon's lock, the tracker does nothing,
// so afterAll writes no row and emits a NoEmissionsRowWarning whose cause is
// the error that codecarbon logs. promptfoo loads the module of the default
// export once, so `file://<module>:beforeAll` and `file://<module>:afterAll`
// reach the same extension.
export class EmissionsTrackerExtension {
  readonly #options: EmissionsTrackerExtensionOptions;
  #tracking: Tracking = { kind: 'idle' };

  private constructor(options: EmissionsTrackerExtensionOptions) {
    this.#options = options;
  }

  static of(
    options: EmissionsTrackerExtensionOptions,
  ): EmissionsTrackerExtension {
    return new EmissionsTrackerExtension(options);
  }

  // promptfoo calls a hook of a `file://<module>:<hook>` entry only when the
  // hook is an own property of the export, so the hooks are fields.
  readonly beforeAll = async (): Promise<void> => {
    const {
      clock,
      outputDir = '.',
      outputFile = 'emissions.csv',
      projectName,
      experimentId,
    } = this.#options;
    // As evaluate's tracker, codecarbon and rapidfuzz-js load only when a
    // run tracks, so an importer of the subpath that never tracks does not
    // load them.
    const [{ FileOutput }, { EmissionsTracker }] = await Promise.all([
      import('../dependencies/codecarbon-output.ts'),
      import('../dependencies/codecarbon.ts'),
    ]);
    const output = new FileOutput(outputFile, outputDir);
    const tracker = await EmissionsTracker.create({
      clock,
      ...(projectName === undefined ? {} : { projectName }),
      ...(experimentId === undefined ? {} : { experimentId }),
    });
    tracker.start();
    this.#tracking = { kind: 'tracking', tracker, output };
  };

  readonly afterAll = async (context: AfterAllHookContext): Promise<void> => {
    const tracking = this.#tracking;
    if (tracking.kind !== 'tracking') return;
    this.#tracking = { kind: 'idle' };
    const { tracker, output } = tracking;
    tracker.runId = context.evalId;
    await tracker.stop();
    let row;
    try {
      row = tracker.finalEmissionsData;
    } catch (error) {
      // The AttributeError of a tracker that has no final emissions data:
      // codecarbon then persists nothing, and its cause is what it logged.
      if (!(error instanceof TypeError)) throw error;
      process.emitWarning(
        new NoEmissionsRowWarning(
          Error.isError(error.cause) ? error.cause : error,
          { file: output.saveFilePath },
        ),
      );
      return;
    }
    await output.out(row);
  };
}
