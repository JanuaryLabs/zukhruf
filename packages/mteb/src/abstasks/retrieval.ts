import type {
  CorpusDatasetType,
  QueryDatasetType,
  RelevantDocumentsType,
  TopRankedDocumentsType,
} from '../types/encoder-io.ts';
import { AbsTask } from './abstask.ts';
import { RetrievalDatasetLoader } from './retrieval-dataset-loaders.ts';

// mteb/abstasks/retrieval.py. The conversion of the v1 dataset format, the
// HuggingFace loader and the descriptive statistics are not ported.

// The data of one split of a retrieval task.
export type RetrievalSplitData = {
  readonly corpus: CorpusDatasetType;
  queries: QueryDatasetType;
  relevantDocs: RelevantDocumentsType;
  readonly topRanked: TopRankedDocumentsType | null;
};

// A retrieval task: each query ranks the documents of a corpus, and the
// relevant documents of each query score the ranking. A task with topRanked
// reranks the candidates of each query.
export abstract class AbsTaskRetrieval extends AbsTask<RetrievalSplitData> {
  // Drop each retrieved document whose id is the id of its query.
  ignoreIdenticalIds = false;
  kValues: readonly number[] = [1, 3, 5, 10, 20, 100, 1000];
  skipFirstResult = false;

  // Each eval split of each subset, from the HuggingFace Hub at the revision
  // of the metadata, or from the folder that the dataset path names.
  protected override async loadSplits(): Promise<
    Map<string, Map<string, RetrievalSplitData>>
  > {
    const dataset = new Map<string, Map<string, RetrievalSplitData>>();
    const subsets = this.metadata.isMultilingual ? this.hfSubsets : ['default'];
    for (const subset of subsets)
      for (const split of this.evalSplits) {
        const data = await new RetrievalDatasetLoader({
          ...this.hub,
          hfRepo: this.metadata.dataset.path,
          revision: this.metadata.dataset.revision,
          split,
          config: subset,
        }).load();
        const splits = dataset.get(subset) ?? new Map();
        splits.set(split, data);
        dataset.set(subset, splits);
      }
    return dataset;
  }

  override get abstaskPrompt(): string {
    return 'Retrieve text based on user query.';
  }

  // The number of documents that a search keeps for each query: the largest
  // k value.
  get topK(): number {
    return Math.max(...this.kValues);
  }
}
