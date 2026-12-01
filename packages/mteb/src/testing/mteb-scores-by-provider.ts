import { PromptfooFolder } from '@zukhruf/testing/promptfoo';

import { AbsTaskRetrieval, TaskMetadata } from '../index.ts';
import { MtebScores } from '../promptfoo/mteb-scores.ts';

// The URLs of this package's modules, which promptfoo's files import.
const MTEB = new URL('../index.ts', import.meta.url).href;
const PROMPTFOO = new URL('../promptfoo/index.ts', import.meta.url).href;

// One promptfoo run of a retrieval task in which each model is a
// RetrievalProvider, and the MtebScores of each, by the model's label.
// metadata is the task's TaskMetadata options; each model is a TypeScript
// expression of an MTEBModels, in a module that imports @zukhruf/mteb as
// `mteb` and the module `models` gives as `models`. datasetTransform and
// loadSplits are the bodies of the task's methods, with the task as `this`;
// without loadSplits, the task reads the folder of its dataset path. kValues
// are the task's k values, MTEB's by default.
export async function mtebScoresByProvider(
  options: {
    readonly metadata: ConstructorParameters<typeof TaskMetadata>[0];
    readonly datasetTransform?: string;
    readonly loadSplits?: string;
    readonly models: Readonly<Record<string, string>>;
    readonly modelsModule?: string;
    readonly kValues?: readonly number[];
  },
  { signal }: { readonly signal: AbortSignal },
): Promise<Map<string, Readonly<Record<string, number>>>> {
  const models = Object.entries(options.models);
  const labels = models.map(([label]) => label);
  const task = `import * as mteb from '${MTEB}';

export class Task extends mteb.AbsTaskRetrieval {
${options.kValues === undefined ? '' : `  override kValues = ${JSON.stringify(options.kValues)};\n\n`}  constructor() {
    super({ metadata: new mteb.TaskMetadata(${JSON.stringify(options.metadata)}) });
  }

  datasetTransform() {
    ${options.datasetTransform ?? ''}
  }
${
  options.loadSplits === undefined
    ? ''
    : `
  async loadSplits() {
    ${options.loadSplits}
  }
`
}}
`;
  const provider = (expression: string) => `import * as mteb from '${MTEB}';
import { RetrievalProvider } from '${PROMPTFOO}';
import * as models from './models.ts';
import { Task } from './task.ts';

export default RetrievalProvider.of({ task: new Task(), model: () => ${expression} });
`;
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: {
      'package.json': '{"type":"module"}',
      'task.ts': task,
      'models.ts': options.modelsModule ?? 'export {};\n',
      ...Object.fromEntries(
        models.map(([, expression], index) => [
          `provider-${index}.ts`,
          provider(expression),
        ]),
      ),
      'tests.ts': `import { retrievalTests } from '${PROMPTFOO}';
import { Task } from './task.ts';

export default () => retrievalTests(new Task());
`,
      'promptfooconfig.ts': `import { retrievalScoreNames, scorers } from '${PROMPTFOO}';

export default {
  prompts: ['{{query}}'],
  providers: ${JSON.stringify(labels.map((label, index) => ({ id: `file://provider-${index}.ts`, label })))},
  defaultTest: { assert: scorers.assert(...retrievalScoreNames) },
  tests: 'file://tests.ts',
};
`,
    },
  });
  const summary = await folder.eval([], { signal });
  const metadataTask = new (class extends AbsTaskRetrieval {})({
    metadata: new TaskMetadata(options.metadata),
  });
  if (options.kValues !== undefined) metadataTask.kValues = options.kValues;
  return new Map(
    labels.map((label) => [
      label,
      MtebScores.from(
        summary.results.filter((result) => result.provider.label === label),
        metadataTask,
      ),
    ]),
  );
}
