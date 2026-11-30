import {
  type Dataset,
  type HubOptions,
  loadDataset,
} from '../dependencies/datasets.ts';
import type {
  CrossEncoderProtocol,
  EncoderProtocol,
  SearchProtocol,
} from '../models/models-protocols.ts';
import type { HFSubset } from '../types/result.ts';
import type { TaskMetadata } from './task-metadata.ts';

// mteb/abstasks/abstask.py. Python declares the metadata of a task on its
// class; a subclass here gives it to the constructor, because the field
// initializers of a subclass run only after the constructor of AbsTask.
// Fast loading, descriptive statistics, the push to the Hub and the
// subsampling of labels are not ported, and neither is the evaluation:
// a promptfoo run of @zukhruf/mteb/promptfoo scores a task (ADR 0004).

// The models that a task evaluates.
export type MTEBModels =
  EncoderProtocol | CrossEncoderProtocol | SearchProtocol;

// get_abstask_prompt finds the task class of a task name among the imported
// task classes. This port cannot list classes, so each task records its
// prompt when it is constructed.
const taskNameToPrompt = new Map<string, string>();

// The prompt of the abstract task class of a task, or an empty string.
export function getAbstaskPrompt(taskName: string): string {
  return taskNameToPrompt.get(taskName) ?? '';
}

type Data<SplitData> =
  | { readonly kind: 'unloaded' }
  | {
      readonly kind: 'loaded';
      readonly dataset: Map<HFSubset, Map<string, SplitData>>;
    };

// One task: its metadata and its data by subset and split.
export abstract class AbsTask<SplitData = unknown> {
  readonly metadata: TaskMetadata;
  // Where loadData downloads the dataset of the metadata from.
  protected readonly hub: HubOptions;
  // The data by subset and split, after loadData.
  #data: Data<SplitData> = { kind: 'unloaded' };
  hfSubsets: HFSubset[];
  // The splits that filterEvalSplits chose; none means the metadata's.
  #evalSplits: readonly string[] = [];

  constructor(options: {
    readonly metadata: TaskMetadata;
    readonly hub?: HubOptions;
  }) {
    this.metadata = options.metadata;
    this.hub = options.hub ?? {};
    this.hfSubsets = [...this.metadata.hfSubsets];
    taskNameToPrompt.set(this.metadata.name, this.abstaskPrompt);
  }

  // MTEB's dataset: the data by subset and split, or null before loadData.
  get dataset(): Map<HFSubset, Map<string, SplitData>> | null {
    return this.#data.kind === 'loaded' ? this.#data.dataset : null;
  }

  // MTEB's data_loaded: whether the task holds its data.
  get dataLoaded(): boolean {
    return this.#data.kind === 'loaded';
  }

  // The instruction of the task type, for models that take instructions.
  get abstaskPrompt(): string {
    return '';
  }

  // load_data: loads the split data of each subset, then runs
  // datasetTransform.
  async loadData(): Promise<void> {
    if (this.dataLoaded) return;
    this.#data = { kind: 'loaded', dataset: await this.loadSplits() };
    this.datasetTransform();
  }

  // The split data of each subset. A task whose split data is a Dataset
  // returns loadDatasets(); AbsTaskRetrieval reads its own files.
  protected abstract loadSplits(): Promise<
    Map<HFSubset, Map<string, SplitData>>
  >;

  // load_dataset of the metadata (abstask.py:409-420): every split of the
  // config of each subset of a multilingual task, or of the config that the
  // metadata names.
  protected async loadDatasets(): Promise<Map<HFSubset, Map<string, Dataset>>> {
    const { path, revision, name, split } = this.metadata.dataset;
    if (split !== undefined)
      throw new Error(
        `${this.metadata.name}: this port does not load one split of a dataset (dataset.split).`,
      );
    const load = async (config: string | null) =>
      new Map(await loadDataset({ ...this.hub, path, revision, name: config }));
    const dataset = new Map<HFSubset, Map<string, Dataset>>();
    if (this.metadata.isMultilingual)
      for (const subset of this.hfSubsets)
        dataset.set(subset, await load(subset));
    else dataset.set('default', await load(name ?? null));
    return dataset;
  }

  // A hook that a task overrides to change its data after loadData.
  datasetTransform(): void {}

  // The 3-letter languages of the task's subsets.
  get languages(): string[] {
    if (this.hfSubsets.length > 0) {
      const languages = new Set<string>();
      for (const subset of this.hfSubsets)
        for (const langscript of this.metadata.hfSubsetsToLangscripts.get(
          subset,
        ) ?? [])
          languages.add(langscript.split('-')[0] ?? '');
      return [...languages].sort();
    }
    return [...this.metadata.languages];
  }

  filterEvalSplits(evalSplits: readonly string[] | null): this {
    this.#evalSplits = evalSplits ?? [];
    return this;
  }

  get evalSplits(): readonly string[] {
    if (this.#evalSplits.length > 0) return this.#evalSplits;
    return this.metadata.evalSplits;
  }

  get modalities(): readonly string[] {
    return this.metadata.modalities;
  }

  get supersededBy(): string | null {
    return this.metadata.supersededBy ?? null;
  }
}
