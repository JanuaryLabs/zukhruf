# MTEB

To change an embedding model safely, one must know if the new model finds the right documents better or worse than the old one. MTEB (Massive Text Embedding Benchmark) is the common framework for that measurement. This package is a TypeScript port of its retrieval and reranking tasks, run on promptfoo: a task gives queries, documents and the right answers, a model ranks the documents for each query, and the scorers of `@zukhruf/evals/ranking` score each ranking.

## Language

**Task**:
A dataset with its metadata and the way to score a model on it. A retrieval task has a corpus, queries and qrels for each split.
_Avoid_: Benchmark (a named set of tasks in MTEB), dataset (for the whole task)

**Corpus**:
The documents that a retrieval task searches. Each document has an id, a text and maybe a title.
_Avoid_: Index, collection

**Query**:
The input of one search. In a retrieval task, each query has an id and a text.
_Avoid_: Question (a query can be a document)

**Qrels**:
The relevance judgments: for each query, the documents that are right and how right (1, 2, ...). The metrics compare the ranking with them.
_Avoid_: Labels, answers, ground truth

**Top ranked**:
The candidates of each query in a reranking task. The model ranks only these documents.
_Avoid_: Shortlist, candidates list

**Encoder**:
The model wrapper that gives one embedding for each input. `AiSdkEncoder` is an encoder over an AI SDK embedding model.
_Avoid_: Embedder, model (for the wrapper)

**Cross-encoder**:
The model wrapper that gives one score for each pair of a query and a document, from the two texts together. A cross-encoder runs only on a reranking task: it scores the top ranked documents of each query. `AiSdkReranker` is a cross-encoder over an AI SDK reranking model.
_Avoid_: Reranker (for the wrapper)

**Search model**:
The model that indexes a corpus and gives the score of each document that it finds for each query (`SearchProtocol`, MTEB's search protocol). MTEB's BM25 baseline `mteb/baseline-bm25s` is a search model with no embedding model. `SearchEncoderWrapper` makes an encoder a search model, and `SearchCrossEncoderWrapper` makes a cross-encoder a search model for reranking.
_Avoid_: Retriever, search engine

**Hybrid search**:
The search model that runs two or more models on the same queries and fuses the scores of each document (`HybridSearch`, MTEB's `mteb/models/hybrid_wrappers.py`). Each model is an encoder, a cross-encoder or a search model. `fusionStrategy` gives the fusion: Reciprocal Rank Fusion (`rrf`, the default), Distribution-Based Score Fusion (`dbsf`), Relative Score Fusion (`rsf`) or a `FusionFunction` of your own.
_Avoid_: Ensemble, fusion (the way that it combines the scores)

**Embedding cache**:
The folder that `CachedEmbeddingWrapper` keeps the embedding of each text in, for one encoder. An encoder embeds only the texts that the folder does not hold.
_Avoid_: Result cache (MTEB's folder of result files, which this package does not keep, ADR 0004), vector store

**Eval**:
One promptfoo run over a task: each provider answers each test, and the scorers score each answer. promptfoo gives each eval an id.
_Avoid_: Evaluation (MTEB's `evaluate`, which this package does not have, ADR 0004), benchmark

**Provider**:
The promptfoo provider that answers the tests of a task with one model: `RetrievalProvider`. Its first call loads the task and the model and indexes the corpus. Each call answers one query with the ranked documents, as JSON `[{ "id", "score" }]`.
_Avoid_: Runner, model (the provider holds the model)

**Test**:
One query of a task as a promptfoo test. Its vars are `{ query, queryId, expected }`, where `expected` is the qrels of the query. `retrievalTests` gives a test for each query with qrels.
_Avoid_: Sample, example

**Scorer**:
The promptfoo assertion that gives a test one named score, such as `ndcg_at_10`, with a measure of `@zukhruf/evals/ranking`. `scorers` holds a scorer for each score key of MTEB at MTEB's k values (1, 3, 5, 10, 20, 100 and 1000).
_Avoid_: Metric (the formula), grader

**Score**:
One number, such as `ndcg_at_10`. A test has the score of its query. The main score of a task is the score that MTEB ranks models by.
_Avoid_: Metric (the formula, not its value)

**Score dict**:
MTEB's scores of one subset of a task, by MTEB's keys: the mean of each score over the tests, `accuracy`, the nAUC keys (such as `nauc_ndcg_at_10_max`) and `main_score`. `MtebScores.from(rows, task)` gives it from the rows of an eval. The means are not rounded.
_Avoid_: Result (MTEB's result file, which this package does not write), summary

**Split** and **subset**:
A split is a part of a dataset, such as `test`. A subset is a language or a part of the data, such as `default`.
_Avoid_: Partition, fold

**Experiment**:
A model with experiment arguments: the keyword arguments that change its settings, such as `k1` of BM25 or the weights of a hybrid. `experimentKwargs` of `ModelMeta` holds them, as MTEB's `experiment_kwargs` does. `experimentName` makes them a folder name, so the embedding cache keeps the embeddings of an experiment in `experiments/<experimentName>`, apart from the embeddings of the model with its defaults.
_Avoid_: Ablation (one kind of experiment), configuration

**Baseline**:
The model whose score another model must beat, such as MTEB's BM25 baseline `mteb/baseline-bm25s`, or `mteb/baseline-no-reranking` for a cross-encoder.
_Avoid_: Control, reference model

**CO₂ emissions**:
The kg CO₂eq of the electricity that the machine used for one eval, as codecarbon estimates it: the energy of the RAM and the CPU (and the GPU of an Apple chip) multiplied by the carbon intensity of the grid. The `emissions` column of codecarbon's `emissions.csv` holds it.
_Avoid_: Carbon footprint, energy (the energy is in kWh)

**Emissions extension**:
The promptfoo extension that measures the CO₂ emissions of an eval: `EmissionsTrackerExtension`. Its `beforeAll` starts the ported codecarbon `EmissionsTracker`. Its `afterAll` stops the tracker and appends the row of the eval to `emissions.csv`, with the eval id as `run_id`.
_Avoid_: Plugin, hook (the extension has two hooks)
