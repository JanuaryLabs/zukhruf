# @zukhruf/mteb

A TypeScript port of the retrieval and reranking tasks of [MTEB](https://github.com/embeddings-benchmark/mteb) 2.26.28, run on [promptfoo](https://www.promptfoo.dev/). Use it to measure if an embedding model finds the right documents, and to compare models on your own data. A promptfoo eval runs the task, `@zukhruf/evals/ranking` gives each score of a query, and the scores and their names are those of MTEB.

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md). The port and its differences from MTEB are in [docs/ported-from-mteb.md](./docs/ported-from-mteb.md).

## Use it

This package has the retrieval and reranking tasks, for text. MTEB's tasks ArguAna and SCIDOCS are ported, with their datasets from the HuggingFace Hub, and so are the models EmbeddingGemma 2 and Qwen3-Embedding with the prompts of MTEB, and the cross-encoders BGE-Reranker-v2-m3, Jina-Reranker-v2, the ms-marco cross-encoders and Qwen3-Reranker. A task of your own keeps its dataset in a folder on disk, and its metadata names that folder as the dataset path.

For the pair classification, STS, clustering, classification, multilabel classification and regression tasks, use Python MTEB 2.26.28. Commit 7da1ff6f of this repository holds their TypeScript ports ([ADR 0003](./docs/adr/0003-the-package-keeps-the-retrieval-and-reranking-tasks-only.md)).

The package is private: it is not on npm. A project of this workspace names it in the dependencies of its `package.json`, with `ai` and `promptfoo`, and npm links the workspace package:

```json
{
  "dependencies": { "@zukhruf/mteb": "*", "ai": "^7.0.179" },
  "devDependencies": { "promptfoo": "0.126.0" }
}
```

An eval of a task has four files, as in [examples/compare-models/](./examples/compare-models/). The task file gives the task. A task of your own extends `AbsTaskRetrieval`:

```ts
// task.ts
import { join } from 'node:path';

import { AbsTaskRetrieval, TaskMetadata } from '@zukhruf/mteb';

export class Faq extends AbsTaskRetrieval {
  constructor() {
    super({
      metadata: new TaskMetadata({
        name: 'Faq',
        description: 'Questions and the answers that answer them.',
        dataset: { path: join(import.meta.dirname, 'faq'), revision: '1' },
        type: 'Retrieval',
        category: 't2t',
        modalities: ['text'],
        evalSplits: ['test'],
        evalLangs: ['eng-Latn'],
        mainScore: 'ndcg_at_10',
      }),
    });
  }
}
```

The provider file gives the task and the model. promptfoo constructs its default export once for each provider entry, and calls `callApi` for each test:

```ts
// provider.ts
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';

import { AiSdkEncoder, ModelMeta } from '@zukhruf/mteb';
import { RetrievalProvider } from '@zukhruf/mteb/promptfoo';

import { Faq } from './task.ts';

const local = createOpenAICompatible({
  name: 'llama.cpp',
  baseURL: 'http://127.0.0.1:8080/v1',
});

export default RetrievalProvider.of({
  task: new Faq(),
  model: () =>
    new AiSdkEncoder({
      model: local.embeddingModel('embeddinggemma'),
      modelMeta: ModelMeta.createEmpty({
        name: 'llama.cpp/embeddinggemma',
        revision: 'Q8_0',
      }),
    }),
});
```

The tests file gives one test for each query, and the config asks for the scores by MTEB's names:

```ts
// tests.ts
import { retrievalTests } from '@zukhruf/mteb/promptfoo';

import { Faq } from './task.ts';

export default () => retrievalTests(new Faq());
```

```ts
// promptfooconfig.ts
import { retrievalScoreNames, scorers } from '@zukhruf/mteb/promptfoo';

export default {
  prompts: ['{{query}}'],
  providers: [{ id: 'file://provider.ts', label: 'embeddinggemma' }],
  defaultTest: { assert: scorers.assert(...retrievalScoreNames) },
  tests: 'file://tests.ts',
};
```

Run the eval, and write its rows to a file:

```sh
npx promptfoo eval -c promptfooconfig.ts -o out.json
```

The scores file reads the rows and gives MTEB's score dict of the task (see [Read MTEB's score dict of an eval](#read-mtebs-score-dict-of-an-eval)):

```ts
// scores.ts
import { readFile } from 'node:fs/promises';

import { MtebScores } from '@zukhruf/mteb/promptfoo';

import { Faq } from './task.ts';

const { results } = JSON.parse(await readFile('out.json', 'utf8'));
const scores = MtebScores.from(results.results, new Faq());
console.log(scores['main_score']);
```

The folder of the task has the layout of a dataset of MTEB on the HuggingFace Hub. The front matter of its dataset card (`README.md`) names the file of each config and split:

```
faq/
├── README.md         dataset card
├── corpus.jsonl      {"_id": "a1", "text": "Reset the password from Settings."}
├── queries.jsonl     {"_id": "q1", "text": "How do I change my password?"}
└── qrels/test.jsonl  {"query-id": "q1", "corpus-id": "a1", "score": 1}
```

```yaml
---
configs:
  - config_name: default
    data_files:
      - split: test
        path: qrels/test.jsonl
  - config_name: corpus
    data_files:
      - split: corpus
        path: corpus.jsonl
  - config_name: queries
    data_files:
      - split: queries
        path: queries.jsonl
---
```

The task reads the files of the folder at each load. It does not use the revision or the cache of downloaded datasets for a folder, so a change to the qrels counts at the next load. A query that has no qrels is not in the task. To make the data in code, override `loadData` and set `this.dataset`.

The first call of the provider loads the data of the task and the model, and indexes the corpus. Each call then searches that index for the query whose id is `vars.queryId`, and answers with the ranked list as JSON `[{ "id", "score" }]`: the `topK` documents of the task (the largest of its `kValues`, 1000 with MTEB's k values), with exact scores. A task with `ignoreIdenticalIds` (ArguAna) drops the query's own id from the list, and one with `skipFirstResult` drops its best document, as MTEB's evaluation does. An encoder keeps the embeddings of the corpus for the life of the provider, so promptfoo's calls encode the corpus once.

`retrievalTests` gives a test to each query with qrels, as MTEB evaluates only those. Its vars are `{ query, queryId, expected }`, where `expected` is the qrels of the query, an object of document ids and grades. `retrievalTests` and `RetrievalProvider.of` take `{ split, subset }`: the first eval split of the task and the `default` subset unless named.

`scorers` holds an assertion for each of MTEB's score keys at MTEB's k values (1, 3, 5, 10, 20, 100 and 1000): `ndcg_at_k`, `map_at_k`, `recall_at_k`, `precision_at_k`, `hit_rate_at_k` and `mrr_at_k`. Each scores the answer against `expected` with `@zukhruf/evals/ranking`. `retrievalScoreNames` lists all 42, for `scorers.assert(...retrievalScoreNames)`. Each score of a query equals the score that MTEB's evaluation gives it (`src/promptfoo/promptfoo.test.ts`).

## Read MTEB's score dict of an eval

`MtebScores.from(rows, task)` turns the rows of an eval into MTEB's score dict of the subset, with a key at each of the task's `kValues` only, as MTEB scores a task. promptfoo's own `metrics.namedScores` are sums over the tests, not means.

With the BM25 fixture of this package (`src/models/model-implementations/fixtures/bm25`, 40 documents and 20 queries) as the task, `bm25S` as the model and `providers: ['file://provider.ts']` in the config, `npx promptfoo eval -c promptfooconfig.ts -o out.json` prints a row for each query, then:

```
┌──────────────────────────────┬──────────────────────────────┬──────────────────────────────┬──────────────────────────────┐
│ query                        │ queryId                      │ expected                     │ [file://provider.ts]         │
│                              │                              │                              │ {{query}}                    │
├──────────────────────────────┼──────────────────────────────┼──────────────────────────────┼──────────────────────────────┤
│ connection connected         │ q01                          │ {                            │ [PASS]                       │
│                              │                              │   "d01": 1                   │ [{"id":"d01","score":5.0694… │
│                              │                              │ }                            │                              │
├──────────────────────────────┼──────────────────────────────┼──────────────────────────────┼──────────────────────────────┤
│ geology geologist            │ q02                          │ {                            │ [PASS]                       │
│                              │                              │   "d04": 1                   │ [{"id":"d04","score":5.1467… │
│                              │                              │ }                            │                              │
├──────────────────────────────┼──────────────────────────────┼──────────────────────────────┼──────────────────────────────┤
│ search search engine         │ q03                          │ {                            │ [PASS]                       │
…
Results:
  ✓ 20 passed (100%)
  0 failed (0%)
  0 errors (0%)
```

This program reads the rows of that run:

```ts
import { readFileSync } from 'node:fs';

import { ArguAna } from '@zukhruf/mteb';
import { MtebScores } from '@zukhruf/mteb/promptfoo';

const { results } = JSON.parse(readFileSync('out.json', 'utf8'));
const scores = MtebScores.from(results.results, new ArguAna());
const { main_score, ndcg_at_10, recall_at_10, mrr_at_10, nauc_ndcg_at_10_max } =
  scores;
console.log({
  main_score,
  ndcg_at_10,
  recall_at_10,
  mrr_at_10,
  nauc_ndcg_at_10_max,
});
```

With the task of the BM25 fixture in place of `new ArguAna()`, it prints:

```
{
  main_score: 0.8355199838785443,
  ndcg_at_10: 0.8355199838785443,
  recall_at_10: 0.875,
  mrr_at_10: 0.875,
  nauc_ndcg_at_10_max: 0.6494623110655787
}
```

The dict has the 149 keys of MTEB's score dict of a retrieval task: the mean over the tests of each of the 42 scores, `accuracy` (`recall_at_1`, as MTEB reports it for multichoice tasks), MTEB's nAUC of `ndcg`, `map`, `recall`, `precision` and `mrr` at each k for the confidence measures `max`, `std` and `diff1` (`nauc_ndcg_at_10_max`), computed from the scores in each answer, and `main_score`, the score that the task's `mainScore` names. The means are not rounded. MTEB rounds the means of `ndcg`, `map`, `recall`, `precision` and `hit_rate` to 5 digits (`main_score` too, when it is one of them), so round those when you show them. Rounded that way, every key equals the key of Python MTEB (`src/promptfoo/promptfoo.test.ts`). The rows must hold all 42 scores. A test whose call failed counts as an answer with no documents.

The rows of an eval with more than one provider hold the rows of each provider. Give `MtebScores.from` the rows of one provider: `examples/compare-models/scores.ts` filters them by `provider.label`.

## Set a BM25 baseline on your own folder dataset

MTEB's BM25 baseline `mteb/baseline-bm25s` is a search model: it needs no embedding model and no server. Run it on your task first. Its score is the score that an encoder must beat.

```ts
// bm25.ts
import { bm25S } from '@zukhruf/mteb';
import { RetrievalProvider } from '@zukhruf/mteb/promptfoo';

import { Faq } from './task.ts';

export default RetrievalProvider.of({
  task: new Faq(),
  model: () => bm25S.loadModel(),
});
```

`Faq` is the task of [Use it](#use-it). Add `{ id: 'file://bm25.ts', label: 'bm25' }` to the providers of the config. The search model reads the language of the task from its metadata, and reads a task with more than one language as English. It splits each document (its title and its text) and each query into words, removes the stopwords of the language and stems each word with the Snowball stemmer of the language. Then it scores each document with BM25, as bm25s does. The scores are the scores of MTEB to the last bit.

bm25s has stopwords for English, German, Dutch, French, Spanish, Portuguese, Italian, Russian, Swedish, Norwegian and Chinese. MTEB gives a stemmer to the languages of 30 Snowball algorithms, such as Finnish, Arabic and Tamil. A language without stopwords gets the stopwords from document frequencies: each stem that is in 90% or more of the documents. A language that MTEB does not list, such as Polish, gets no stemmer and only these stopwords. Chinese, Japanese, Korean, Thai, Khmer, Burmese, Tibetan and Lao get the `char` tokenizer: each character of the NFKC form in lower case is a token, but the space. Chinese gets the Chinese stopwords, and the other languages get the stopwords from document frequencies.

`stopwords`, `stemmer_language`, `freq_threshold`, `tokenizer`, `k1`, `b`, `delta` and `method` are the keyword arguments of `loadModel`, as in MTEB. `stopwords` is the key of a bm25s list (`'en'`, `'de'`, `'nl'`, `'fr'`, `'es'`, `'pt'`, `'it'`, `'ru'`, `'sv'`, `'no'` or `'zh'`). `stemmer_language` is the name of a Snowball algorithm of PyStemmer, such as `'polish'`. Each one replaces the setting of the language of the task. `freq_threshold` is the share of the documents that makes a stem a stopword, when the stopwords come from document frequencies. 0 turns these stopwords off. `tokenizer` is a function from a text to its tokens, or the name of a model repository of the HuggingFace Hub with a `tokenizer.json`. With a tokenizer, the search model does not read the language: the tokens get no stemmer, and they get the stopwords from document frequencies unless `stopwords` names a list. A function cannot name an experiment, so `experimentName` throws, as in MTEB. `method` is the BM25 variant of bm25s: `'robertson'`, `'lucene'`, `'atire'`, `'bm25l'` or `'bm25+'`. `delta` is used by `'bm25l'` and `'bm25+'` only. The keyword arguments are experiment arguments, so `bm25S.loadModel({ freq_threshold: 0 })` has the experiment name `freq_threshold_0`, apart from the defaults (`freq_threshold` 0.9, `k1` 1.5, `b` 0.75, `delta` 0.5, `method` `'lucene'`). They keep MTEB's names, so the experiment name is the name of MTEB.

`bm25SSubword` is MTEB's `mteb/baseline-bm25s-subword`: BM25 with the tokenizer of Qwen/Qwen3-0.6B, for the 73 languages of Qwen3. The tokens get no stemmer, and they get the stopwords from document frequencies. Each `index` reads `tokenizer.json` of the repository at `main` from the Hub, and keeps it in `~/.cache/mteb/models/`. When the Hub cannot be reached, the search model reads the file that the last load kept. The package loads its dependency `@huggingface/tokenizers` only for a tokenizer of the Hub. Give a `BM25Search` the `hub` option to read the Hub through another endpoint or cache folder.

## Combine BM25 and an embedding model in a hybrid search

BM25 finds the documents that share words with the query. An encoder finds the documents with a similar meaning. A hybrid search uses both and fuses their scores. `HybridSearch` is MTEB's hybrid search. Give it two or more models: an encoder or a search model.

```ts
// hybrid.ts
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';

import { HybridSearch, bm25S, qwen3Embedding0B6 } from '@zukhruf/mteb';
import { RetrievalProvider } from '@zukhruf/mteb/promptfoo';

import { Faq } from './task.ts';

const llamaCpp = createOpenAICompatible({
  name: 'llama.cpp',
  baseURL: 'http://127.0.0.1:8080/v1',
});

export default RetrievalProvider.of({
  task: new Faq(),
  model: () =>
    new HybridSearch({
      models: [
        bm25S.loadModel(),
        qwen3Embedding0B6.loadModel({
          model: llamaCpp.embeddingModel('qwen3-embedding-0.6b'),
        }),
      ],
      fusionStrategy: 'rrf',
    }),
});
```

Each model finds the best `subModelTopK` documents of each query (100 by default, or `topK` of the search when it is greater). Then the fusion gives each document one score:

- `'rrf'` (the default): Reciprocal Rank Fusion. Each model adds `weight / (rrfK + rank)`. `rrfK` is 60 by default.
- `'dbsf'`: Distribution-Based Score Fusion. Each model places its scores between the mean minus 3 standard deviations and the mean plus 3 standard deviations, and clips them to 0 to 1.
- `'rsf'`: Relative Score Fusion. Each model places its scores between its lowest and its highest score.
- A function of your own, with the type `FusionFunction`.

`weights` gives one weight to each model. By default, each model has the same weight. The fused scores are the scores of MTEB to the last bit.

The hybrid has the name `mteb/baseline-hybrid-<fusion>-<names>`. The names are the last parts of the model names, so the hybrid above is `mteb/baseline-hybrid-rrf-baseline-bm25s-Qwen3-Embedding-0.6B`.

The settings of a hybrid that are not the defaults are its experiment arguments:

- `sub_models`: the experiment name of each model, or `None` for a model without one. The hybrid has this argument when one or more models have an experiment name.
- `weights`: the weights, when you give them.
- `rrf_k`: `rrfK`, when the fusion is `'rrf'` and `rrfK` is not 60.
- `sub_model_top_k`: `subModelTopK`, when you give it.

Thus the hybrid of `bm25S.loadModel()` and `bm25S.loadModel({ k1: 1.2 })` has the experiment name `sub_models_[None,k1_1.2]`, apart from the hybrid of two default BM25 models. A hybrid with all the default settings has no experiment arguments, so its name is that of MTEB. MTEB gives a hybrid no experiment arguments.

## Keep embeddings between runs

An encoder that embeds a large corpus again for each eval is slow and costs money. `CachedEmbeddingWrapper` is MTEB's embedding cache. It wraps an encoder and keeps the embedding of each text in a folder. On the next call, the encoder embeds only the texts that the folder does not hold.

```ts
// cached.ts
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';

import { CachedEmbeddingWrapper, qwen3Embedding0B6 } from '@zukhruf/mteb';
import { RetrievalProvider } from '@zukhruf/mteb/promptfoo';

import { Faq } from './task.ts';

const llamaCpp = createOpenAICompatible({
  name: 'llama.cpp',
  baseURL: 'http://127.0.0.1:8080/v1',
});

export default RetrievalProvider.of({
  task: new Faq(),
  model: () =>
    new CachedEmbeddingWrapper(
      qwen3Embedding0B6.loadModel({
        model: llamaCpp.embeddingModel('qwen3-embedding-0.6b'),
      }),
      'mteb-embeddings/Qwen3-Embedding-0.6B',
    ),
});
```

The wrapper writes the index of the folder after each call, so the eval needs no `close`.

The folder of a task is `<folder>/<task name>`. A call with a prompt type adds `query` or `document`. A precision or the experiment arguments of the encoder add `experiments/<experiment name>` after the task name. The name of the encoder is not in the path:

- Give each encoder its own folder. Two encoders with the same dimension in one folder read the embeddings of each other, and nothing stops them.
- Use a folder in one process at a time. The cache has no lock, as in MTEB.

The provider keeps the embeddings of the corpus for its life, so the cache helps the next eval, not the next test. The wrapper keeps the embeddings only within a task. It uses them again for other splits and subsets, for other evals, and for other searches with the same encoder, such as a hybrid search.

The files of a folder are those of MTEB's `NumpyCache`: `vectors.npy` (float32 rows with no header), `index.json` and `dimension`. MTEB reads a folder that this package wrote, and this package reads a folder that MTEB wrote. `vectors.npy` starts with room for 100,000 embeddings: a sparse file of 400 MB at 1024 dimensions. A copy that is not sparse uses all of that space on the disk.

MTEB gives a document its title twice, and a query its instruction twice, when the text is not in the folder yet. Thus in MTEB, a run with the cache can give other scores than a run without it. This package embeds the texts of a run without the cache. A folder that MTEB filled holds those embeddings, and the wrapper reads them as they are.

## Rerank the top ranked documents with a cross-encoder

A cross-encoder gets the query and one document at the same time, and gives the pair one score. It does not give embeddings, so it cannot search a full corpus. It reranks the top ranked documents of each query: the documents that a first search found. MTEB runs a cross-encoder only on a reranking task, and so does this package.

A reranking task has a `top_ranked` config in its dataset: for each query, the ids of its top ranked documents. Add the file and its config to the folder of the task:

```
top_ranked.jsonl  {"query-id": "q1", "corpus-ids": ["a3", "a1", "a7"]}
```

```yaml
- config_name: top_ranked
  data_files:
    - split: test
      path: top_ranked.jsonl
```

Then give the provider a cross-encoder. `AiSdkReranker` sends each pair to an AI SDK reranking model, such as a llama.cpp server with `--rerank`. Install `@ai-sdk/cohere`: llama.cpp answers in the format of the Cohere API.

```ts
// reranker.ts
import { createCohere } from '@ai-sdk/cohere';

import { AiSdkReranker } from '@zukhruf/mteb';
import { RetrievalProvider } from '@zukhruf/mteb/promptfoo';

import { Faq } from './task.ts';

const llamaCpp = createCohere({ baseURL: 'http://127.0.0.1:8080/v1' });

export default RetrievalProvider.of({
  task: new Faq(),
  model: () =>
    new AiSdkReranker({ model: llamaCpp.reranking('bge-reranker-v2-m3') }),
});
```

A second provider with `model: () => noRerankingBaseline.loadModel()` keeps the order of the top ranked documents. Its score is the score that a cross-encoder must beat.

MTEB's cross-encoders have their metadata here: `bgeRerankerV2M3`, `jinaRerankerMultilingual`, the five ms-marco cross-encoders (such as `msMarcoMinilmL6V2`) and `qwen3Reranker0B6`, `qwen3Reranker4B` and `qwen3Reranker8B`. `loadModel` takes the AI SDK reranking model of a server that serves the weights, and sends the texts that MTEB's model scores:

```ts
model: () =>
  bgeRerankerV2M3.loadModel({
    model: llamaCpp.reranking('bge-reranker-v2-m3'),
  }),
```

The server applies the activation and the precision of the model, so the scores are near the scores of MTEB, not equal to them. BGE and Jina score the query without its instruction, as in MTEB. Qwen3-Reranker sends the query with its instruction. MTEB also gives Qwen3-Reranker the instruction in its own prompt, which a reranking server cannot take, so its scores differ more.

The cross-encoder sends one pair in each call, and it sends the calls one after the other, as MTEB does. A server that gets calls at the same time scores them in one batch, and a batch changes the scores. Thus a task with 100 queries and 20 top ranked documents for each query makes 2,000 calls. The cross-encoder gives every top ranked document a score, so `topK` of the task has no effect. A response without exactly one score stops the search with an error.

`HybridSearch` takes a cross-encoder as one of its models.

## Compare models on MTEB's tasks

A ported model gives its encoder through `loadModel`, with the AI SDK embedding model of a server that serves its weights. The encoder adds the prompts that MTEB's numbers used, so the scores can be compared with MTEB's leaderboard.

[examples/compare-models/](./examples/compare-models/) compares EmbeddingGemma 2 and Qwen3-Embedding-0.6B on ArguAna or SCIDOCS, one eval for each task. Its config has a provider for each model (`embeddinggemma.ts`, `qwen3.ts`), and `MTEB_TASK` selects the task (`task.ts`). It sends the texts to two llama.cpp servers that serve the Q8_0 weights: EmbeddingGemma 2 on port 8110 and Qwen3-Embedding on port 8111. `promptfooconfig.ts` has the commands that start the servers. From `packages/mteb`:

```sh
MTEB_TASK=ArguAna npx promptfoo eval -c examples/compare-models/promptfooconfig.ts -o arguana.json
node examples/compare-models/scores.ts arguana.json
```

`scores.ts` prints the main score of each model, as MTEB writes it (5 digits).

Serve the model so that it takes the longest text of a task whole. llama.cpp refuses a text with more tokens than its physical batch (`-ub`, 512 by default), and MTEB does not cut the texts for EmbeddingGemma 2 or Qwen3-Embedding: start llama.cpp with `-c 8192 -b 8192 -ub 8192 --embedding`, and `--pooling last` for Qwen3-Embedding.

A task downloads its files once, to `~/.cache/mteb/datasets`. The keyword arguments of `loadModel`, but `model`, are experiment arguments: a quantized model has an experiment name apart from the full weights.

To test if one model is better than another, and not only higher by chance, compare the two evals with `PairedBootstrap` of `@zukhruf/evals`. To draw them, use `Cutoffs` (a score at each cut-off) and `TestScores` (the score of each test in the two runs) of `@zukhruf/evals/report` ([evals report ADR 0007](../evals/docs/adr/report/0007-cutoffs-draws-a-score-at-each-cut-off-and-test-scores-draws-each-tests-score-in-two-runs.md)).

## Track the CO₂ emissions of an eval

An eval uses electricity, and the cost of a model choice can include its emissions. MTEB measures them with codecarbon, and this package ports that CO₂ tracker. `EmissionsTrackerExtension` tracks the emissions of an eval as a promptfoo extension. Its `beforeAll` starts a tracker, and its `afterAll` stops it and appends the row of the eval to codecarbon's own `emissions.csv`, with promptfoo's eval id as `run_id`. An extension file gives the extension, and the config names its two hooks:

```ts
// co2.ts: promptfoo loads the file once, so both hooks reach the same extension
import { EmissionsTrackerExtension } from '@zukhruf/mteb/promptfoo';

export default EmissionsTrackerExtension.of({ clock: globalThis });
```

```ts
// promptfooconfig.ts
export default {
  // the prompts, providers, defaultTest and tests of Use it
  extensions: ['file://co2.ts:beforeAll', 'file://co2.ts:afterAll'],
};
```

Each eval appends one row. The eval of the BM25 fixture in [Read MTEB's score dict of an eval](#read-mtebs-score-dict-of-an-eval), on a Mac without network, wrote:

```
timestamp,project_name,run_id,experiment_id,duration,emissions,emissions_rate,cpu_power,gpu_power,ram_power,cpu_energy,gpu_energy,ram_energy,energy_consumed,country_name,country_iso_code,region,cloud_provider,cloud_region,os,python_version,codecarbon_version,cpu_count,cpu_model,gpu_count,gpu_model,longitude,latitude,ram_total_size,tracking_mode,on_cloud,pue
2026-11-30T20:13:59,codecarbon,eval-JZB-2026-11-30T17:13:59,5b0fa12a-3dd7-45bb-9766-cc326314d9f1,0.05283083300000002,2.1092539877625944e-09,3.992467784414063e-08,42.5,0.0,18.000000000000004,6.234066222222225e-07,0.0,2.6387145499999987e-07,8.872780772222224e-07,Canada,CAN,quebec,,,macOS-27.2-arm64-arm-64bit,26.13.1,2.8.4,14,Apple M4 Pro,,,-71.2,46.8,48.0,machine,N,1.0
```

`of` takes a `clock` and codecarbon's arguments: `outputDir` (default `.`, the folder promptfoo runs in), `outputFile` (default `emissions.csv`), `projectName` and `experimentId`. The clock gives the time of the tracker and its schedule: give `globalThis` in a program; a test gives a fake clock. As codecarbon's tracker, `beforeAll` fails when the output folder does not exist. codecarbon and its dependencies load only when an eval runs the extension.

The tracker measures the machine that runs promptfoo. When the encoder calls a model on another machine, the number does not include that machine.

The emissions are the energy of the machine multiplied by the carbon intensity of its electricity grid:

- The RAM uses 3 W for each 8 GB of the machine.
- On Linux, the CPU energy comes from the RAPL counters, when the process can read them. Most kernels let only root read them.
- On a Mac, the CPU and GPU power come from `powermetrics`, when `sudo` runs it without a password. The tracker runs `sudo -n`, so it never asks for a password. `powermetrics` writes `powermetrics_log.txt` into the current folder.
- Else the CPU uses half of its TDP, from codecarbon's table of CPUs, or 42.5 W when the table does not know the CPU. Then the emissions are the run time multiplied by a constant.
- The grid comes from the cloud metadata server of GCP, or from the location of the IP address (get.geojs.io, then ip-api.com). When the network fails, the grid is that of Quebec, Canada. `beforeAll` waits for these requests, up to about 4.5 seconds when the network is down.

Only one tracker can run on a machine at a time. It holds the file `.codecarbon.lock` in the temporary folder of the system, as codecarbon does, so a Python codecarbon run also stops it. When another run holds the file, the eval runs, no row is written, and a `NoEmissionsRowWarning` carries codecarbon's error as its cause (`src/promptfoo/emissions-tracker-extension.test.ts`). A process that was killed leaves the file: delete it.

## Errors

| Error             | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ValidationError` | `new TaskMetadata(input)` or `new ModelMeta(input)` gets a field that is missing or not valid, such as a dataset without a revision or a model name without an organization. `errors` gives the location (`loc`) and the reason (`msg`) of each field, as pydantic's `ValidationError` does. It extends `Error`: MTEB's is a `ValueError`. `{ validate: false }` takes the input as it is ([src/abstasks/task-metadata.test.ts](./src/abstasks/task-metadata.test.ts), [src/models/model-meta.test.ts](./src/models/model-meta.test.ts)). |
| `Error`           | `retrievalTests` or the provider gets a task without an eval split, or a `split` or `subset` that the task does not have. The provider gets a `vars.queryId` that is not a query of the task. `MtebScores.from` gets a task whose `mainScore` is not a key of the dict, with MTEB's `KeyError` message.                                                                                                                                                                                                                                   |
| `TypeError`       | The provider gets a `vars.queryId` that is not a string. `MtebScores.from` gets a row whose answer is not JSON `[{ id, score }]`. A `'dbsf'` or `'rsf'` fusion of `HybridSearch` gets a score that is not finite; MTEB fuses it (#5400).                                                                                                                                                                                                                                                                                                  |
| `RangeError`      | `MtebScores.from` gets a row that does not hold one of the 42 scores of `retrievalScoreNames`. A fusion of `HybridSearch` gets a weight that is negative or not finite, or only weights of 0; MTEB fuses them (#5400).                                                                                                                                                                                                                                                                                                                    |

A failure that no caller waits for is a process warning, in the shape of [root ADR 0010](../../docs/adr/0010-a-package-warning-names-its-type-code-and-subject-and-keeps-the-failure-as-its-cause.md). A `'warning'` listener reads its type as `name`, its `code`, and its subject in `detail`, one `<term>: <value>` line each. Its `cause` is the failure, and its message ends with the failure's message. `--disable-warning=<code or type>` stops the print. Each type is a class that `@zukhruf/mteb` or `@zukhruf/mteb/promptfoo` exports, so a listener can test `warning instanceof` the class ([root ADR 0011](../../docs/adr/0011-a-package-warning-is-an-instance-of-its-own-class-which-the-package-exports.md)). With two installed copies of the package, `instanceof` fails across the copies, so compare `code`.

| Warning                    | Code                                | Detail             | When                                                                                                                                                                  |
| -------------------------- | ----------------------------------- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PeriodicSchedulerWarning` | `ZUKHRUF_MTEB_PERIODIC_CALL_FAILED` | `interval: 15 s`   | A measurement of a started `EmissionsTracker` fails. The next measurement comes at the next interval.                                                                 |
| `LockWarning`              | `ZUKHRUF_MTEB_LOCK_RELEASE_FAILED`  | `lockfile: <path>` | At exit, the release of the codecarbon lock fails. The next lock is still released.                                                                                   |
| `NoEmissionsRowWarning`    | `ZUKHRUF_MTEB_NO_EMISSIONS_ROW`     | `file: <path>`     | `afterAll` of `EmissionsTrackerExtension` stops a tracker that has no final emissions, as when another codecarbon run holds the lock. The eval has no row in the CSV. |

## What the package does not do

- **It does not write or read MTEB's result files.** A promptfoo eval keeps its rows, and `MtebScores` reads them. A second eval of a model on a task runs again; the embedding cache keeps its embeddings ([ADR 0004](./docs/adr/0004-the-package-runs-its-retrieval-evals-on-promptfoo-and-keeps-no-runner-result-files-or-report.md)).
- **It does not test if a difference is more than chance.** `PairedBootstrap` of `@zukhruf/evals` compares two promptfoo runs (ADR 0004).
- **It does not draw a report.** `Cutoffs` and `TestScores` of `@zukhruf/evals/report` draw the depth view and the queries view. A view that ranks many models against one baseline waits for #6763 (ADR 0004).
- **It does not time the phases of a run.** promptfoo records the latency of each call (ADR 0004).
- **It does not run the other task families of MTEB.** Use Python MTEB 2.26.28 for them ([ADR 0003](./docs/adr/0003-the-package-keeps-the-retrieval-and-reranking-tasks-only.md)).

## API

The block gives the signatures of `@zukhruf/mteb/promptfoo` and of the errors and warnings. Then it lists the other exports of `@zukhruf/mteb` by group. [src/index.ts](./src/index.ts) and [src/promptfoo/index.ts](./src/promptfoo/index.ts) are the lists.

```ts
// @zukhruf/mteb/promptfoo
type RetrievalSplitOptions = {
  readonly split?: string; // default: the first eval split of the task
  readonly subset?: string; // default: 'default'
};

type RetrievalProviderOptions = RetrievalSplitOptions & {
  readonly task: AbsTaskRetrieval;
  readonly model: () => MTEBModels | Promise<MTEBModels>; // called once, at the first call
};

type RetrievalCallContext = {
  readonly vars: Readonly<Record<string, unknown>>;
};
type RetrievalProviderResponse = { readonly output: string }; // JSON [{ id, score }]

class RetrievalProvider {
  constructor(
    options: RetrievalProviderOptions,
    providerOptions?: { readonly id?: string },
  );
  static of(
    options: RetrievalProviderOptions,
  ): new (providerOptions?: { readonly id?: string }) => RetrievalProvider;
  id(): string; // providerOptions.id, else 'mteb:<task name>'
  callApi(
    prompt: string,
    context?: RetrievalCallContext,
  ): Promise<RetrievalProviderResponse>;
}

type RetrievalTestVars = {
  readonly query: QueryRow['text'];
  readonly queryId: string;
  readonly expected: Readonly<Record<string, number>>;
};
type RetrievalTest = { readonly vars: RetrievalTestVars };

function retrievalTests(
  task: AbsTaskRetrieval,
  options?: RetrievalSplitOptions,
): Promise<RetrievalTest[]>;

type RetrievalScoreName =
  `${'ndcg' | 'map' | 'recall' | 'precision' | 'hit_rate' | 'mrr'}_at_${1 | 3 | 5 | 10 | 20 | 100 | 1000}`;
const scorers: AssertionModule<RetrievalScoreName>; // @zukhruf/evals/promptfoo
const retrievalScoreNames: readonly RetrievalScoreName[];

class MtebScores {
  // MTEB's score dict of the subset: the 42 means, accuracy, the nauc_* keys and main_score; not rounded
  static from(
    rows: readonly PromptfooResult[], // @zukhruf/evals/promptfoo
    task: AbsTaskRetrieval,
  ): Readonly<Record<string, number>>;
}

type EmissionsTrackerExtensionOptions = {
  readonly clock: WallClock; // @zukhruf/async
  readonly outputDir?: string; // default: '.'
  readonly outputFile?: string; // default: 'emissions.csv'
  readonly projectName?: string; // default: 'codecarbon'
  readonly experimentId?: string;
};
type AfterAllHookContext = { readonly evalId: string };

class EmissionsTrackerExtension {
  static of(
    options: EmissionsTrackerExtensionOptions,
  ): EmissionsTrackerExtension;
  readonly beforeAll: () => Promise<void>; // starts a tracker
  readonly afterAll: (context: AfterAllHookContext) => Promise<void>; // stops it and appends its row
}

class NoEmissionsRowWarning extends Error {
  // process warning of afterAll when the tracker has no final emissions data
  readonly code: 'ZUKHRUF_MTEB_NO_EMISSIONS_ROW';
  readonly detail: string; // file: <the CSV>
  constructor(failure: unknown, subject: { file: string });
}

// @zukhruf/mteb
class ValidationError extends Error {
  readonly name: 'ValidationError';
  readonly errors: readonly { readonly loc: string; readonly msg: string }[];
  constructor(
    title: string,
    errors: readonly { readonly loc: string; readonly msg: string }[],
  );
}

class PeriodicSchedulerWarning extends Error {
  readonly code: 'ZUKHRUF_MTEB_PERIODIC_CALL_FAILED';
  readonly detail: string; // interval: <s> s
  constructor(failure: unknown, subject: { interval: number });
}

class LockWarning extends Error {
  readonly code: 'ZUKHRUF_MTEB_LOCK_RELEASE_FAILED';
  readonly detail: string; // lockfile: <path>
  constructor(failure: unknown, subject: { lockfile: string });
}

class TaskMetadata {
  constructor(
    input: TaskMetadataInput,
    options?: { readonly validate?: boolean }, // ValidationError: unless validate is false
  );
}

// The other exports of @zukhruf/mteb.
export {
  AbsTask,
  type MTEBModels,
  AbsTaskRetrieval,
  type RetrievalSplitData,
  RetrievalDatasetLoader,
}; // tasks
export {
  TASK_SUBTYPES,
  type TaskSubtype,
  TASK_DOMAINS,
  type TaskDomain,
  SAMPLE_CREATION_METHODS,
  type SampleCreationMethod,
  TASK_TYPES,
  type TaskType,
  TASK_CATEGORIES,
  type TaskCategory,
  ANNOTATOR_TYPES,
  type AnnotatorType,
  SIMPLIFIED_TASK_TYPES,
  type SimplifiedTaskType,
  TASK_TYPE_TO_SIMPLIFIED_TASK_TYPE,
  validateModel,
  strDate,
  strUrl,
  PROGRAMMING_LANGS,
  checkLanguageCode,
  type MetadataDatasetDict,
  type PromptDict,
  type TaskMetadataInput,
  type TaskMetadataFields,
}; // task metadata
export {
  DEFAULT_DATASET_CACHE,
  type Dataset,
  type DatasetDict,
  type DatasetRow,
  type DatasetValue,
  type HubOptions,
  loadDataset,
  renameColumn,
}; // datasets
export {
  AbsEncoder,
  type InstructionTemplate,
  type PromptSource,
  AiSdkEncoder,
  type AiSdkEncoderOptions,
  AiSdkTextEncoder,
  AiSdkReranker,
  type AiSdkRerankerOptions,
  AiSdkTextReranker,
  InstructAiSdkEncoder,
  CrossEncoderWrapper,
  crossEncoderWrapperLoader,
  SearchCrossEncoderWrapper,
  SearchEncoderWrapper,
}; // encoders and cross-encoders
export {
  type CacheBackend,
  type CacheBackendProtocol,
  NumpyCache,
  CachedEmbeddingWrapper,
}; // embedding cache
export {
  type FusionFunction,
  type FusionStrategy,
  HybridSearch,
  type HybridSearchOptions,
  fuseDbsf,
  fuseRelativeScoreFusion,
  fuseRrf,
}; // hybrid search
export {
  BM25Search,
  BM25Tokenizer,
  type BM25Kwargs,
  type BM25TokenizerOptions,
  type CustomTokenizer,
  type StopwordsKey,
  bm25Loader,
  bm25S,
  bm25SSubword,
  NoRerankingBaseline,
  type NoRerankingKwargs,
  noRerankingBaseline,
}; // search models and baselines
export {
  EMBEDDING_GEMMA_2_TASK_INSTRUCTIONS,
  EmbeddingGemma2Encoder,
  embeddingGemma2,
  qwen3InstructionTemplate,
  qwen3Embedding0B6,
  qwen3Embedding4B,
  qwen3Embedding8B,
  Qwen3RerankerWrapper,
  qwen3Reranker0B6,
  qwen3Reranker4B,
  qwen3Reranker8B,
  BGEReranker,
  JinaReranker,
  bgeRerankerV2M3,
  jinaRerankerMultilingual,
  msMarcoMinilmL12V2,
  msMarcoMinilmL2V2,
  msMarcoMinilmL4V2,
  msMarcoMinilmL6V2,
  msMarcoTinybertL2V2,
}; // ported models
export {
  FRAMEWORKS,
  type Framework,
  MODEL_TYPES,
  type ModelType,
  OPEN_LICENSES,
  ScoringFunction,
  type ScoringFunctionName,
  OUTPUT_DTYPES,
  type OutputDType,
  type LoadKwargs,
  type EncoderKwargs,
  type CrossEncoderKwargs,
  type LoaderContext,
  type LoaderOptions,
  type ModelLoader,
  type ModelMetaInput,
  type ModelMetaFields,
  ModelMeta,
  serializeExperimentKwargsToName,
  mergePrecisionIntoExperimentKwargs,
}; // model metadata
export {
  type CrossEncoderProtocol,
  type EncodeOptions,
  type EncoderProtocol,
  type IndexOptions,
  type PredictOptions,
  type SearchOptions,
  type SearchProtocol,
}; // model protocols
export { type Cell, DataFrame }; // the table of codecarbon's emissions.csv
export { cosSim, dotScore }; // similarity functions
export { ArguAna, SCIDOCS }; // ported tasks
export {
  type HFSubset,
  type EncodeKwargs,
  type Embeddings,
  type PromptType,
  type ConversationTurn,
  type Conversation,
  type TextInput,
  type CorpusInput,
  type QueryInput,
  type BatchedInput,
  type CorpusRow,
  type QueryRow,
  type CorpusDatasetType,
  type QueryDatasetType,
  type RelevantDocumentsType,
  type TopRankedDocumentsType,
  type RetrievalOutputType,
  type ISOLanguageScript,
  type ISOLanguage,
  type ISOScript,
  type Languages,
  type Licenses,
  type ModelName,
  type Revision,
  type Modalities,
  LICENSES,
  MODALITIES,
}; // types
```

## Documentation

**Decisions**

- [ADR 0001](./docs/adr/0001-the-package-is-a-port-of-mteb.md): the package is a port of MTEB.
- [ADR 0002](./docs/adr/0002-the-package-is-private-and-is-reached-through-a-workspace-path.md): the package is private and is reached through a workspace path.
- [ADR 0003](./docs/adr/0003-the-package-keeps-the-retrieval-and-reranking-tasks-only.md): the package keeps the retrieval and reranking tasks only.
- [ADR 0004](./docs/adr/0004-the-package-runs-its-retrieval-evals-on-promptfoo-and-keeps-no-runner-result-files-or-report.md): the package runs its retrieval evals on promptfoo, and keeps no runner, result files or report.

**Port**: [Ported from MTEB](./docs/ported-from-mteb.md) names the Python source module of each TypeScript module, and gives the differences from MTEB.

**Copied code**: [Copied code](./docs/copied-code.md) records each copy of code in this package, as the Rule of Three asks.
