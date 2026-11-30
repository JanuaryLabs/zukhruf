import type {
  AbsTaskRetrieval,
  RetrievalSplitData,
} from '../abstasks/retrieval.ts';

// Which data of a task a promptfoo run reads: one split of one subset. The
// split is the first eval split of the task unless one is named, and the
// subset is "default", the subset of a task that is not multilingual.
export type RetrievalSplitOptions = {
  readonly split?: string;
  readonly subset?: string;
};

export type RetrievalSplit = {
  readonly split: string;
  readonly subset: string;
  readonly data: RetrievalSplitData;
};

export async function loadRetrievalSplit(
  task: AbsTaskRetrieval,
  options: RetrievalSplitOptions,
): Promise<RetrievalSplit> {
  const split = options.split ?? task.evalSplits[0];
  if (split === undefined)
    throw new Error(`The task ${task.metadata.name} has no eval split.`);
  const subset = options.subset ?? 'default';
  await task.loadData();
  const data = task.dataset?.get(subset)?.get(split);
  if (data === undefined)
    throw new Error(
      `The task ${task.metadata.name} has no split ${split} in its subset ${subset}.`,
    );
  return { split, subset, data };
}
