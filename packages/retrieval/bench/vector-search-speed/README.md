# Vector search speed in plain SQLite

This folder holds layer A of the speed experiment on the vector search of `SqliteEmbeddingRetriever` (#8087). It declares the experiment before any measurement (pre-registration), and then records the results. The method is a design of experiments, as [ann-benchmarks](https://github.com/erikbern/ann-benchmarks) applies it: declare the factors and the response, then run the full factorial.

## The question

Which exact change makes one query of `SqliteEmbeddingRetriever` fastest? A change is exact when every query keeps its ranked passage ids. Today one query over agent-backlog's lookup index (6,987 vectors of 1,024 floats) takes about 105 ms, and the distances alone take about 39 ms (#8087).

## The factors and their levels

| Factor          | Levels                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SQL shape       | `today`: the statement of `#search` of `src/sqlite/sqlite-embedding-retriever.ts`, copied as it is. `no-blob`: no vector BLOB in the scored and the ranked steps; the last step joins the vectors for the top rows only, as `#heads` does. `no-join`: `no-blob`, and no join on the passages in the scored step. `limit`: `no-join`, and each query vector ranks with `ORDER BY "distance", "id" LIMIT k` instead of `ROW_NUMBER()` over every row; with 20 query vectors, the statement is one `UNION ALL` of 20 such selects. |
| Query vectors   | `1`: one statement for each query vector, as `retrieve` sends it. `20`: the 20 query vectors in one statement, as `retrieveMany` sends them.                                                                                                                                                                                                                                                                                                                                                                                    |
| PRAGMAs         | `default`: the PRAGMAs of `node:sqlite`. `large`: `cache_size = -1048576` (1 GiB), `mmap_size = 1073741824` (1 GiB) and `temp_store = MEMORY`.                                                                                                                                                                                                                                                                                                                                                                                  |
| Distance engine | `port`: `install()` of `@zukhruf/vectors/sqlite`, the JavaScript port of `vec_distance_cosine`. `sqlite-vec`: sqlite-vec 0.1.9, loaded as an extension.                                                                                                                                                                                                                                                                                                                                                                         |

Each SQL shape keeps the change of the shape before it, because the changes compose and `limit` needs both. So each shape adds one change, and `today` against each shape measures the sum of the steps.

`no-join` and `limit` drop the join on the passages from the scored step. That is exact only when the search has no filter, because a filter reads the columns of the passages, and when each vector has its passage, as elt writes them. The benchmark searches with no filter.

## The response

The response is the time of one query in milliseconds. One repeat runs the 20 query vectors once, by the cell's number of query vectors in each statement, and divides its time by 20. Each cell runs one warm-up repeat and then 7 repeats. The table gives the median of the 7 repeats, and the spread as the least and the greatest repeat.

## The constraint

Every query's ranked passage ids equal those of `today` with 1 query vector, the `default` PRAGMAs and the `port` engine. The benchmark checks the constraint of each cell before it times the cell, and prints a cell that breaks it as `broken` with the number of queries that differ. It never drops such a cell. sqlite-vec computes the distance in float32 SIMD, so it may move a tie.

## The data

The benchmark writes a SQLite file in a temporary folder and deletes the folder when it ends. The file holds the passage contract as the retriever's tests write it: `docs_passages` with the columns of a passage, and `docs_passage_vectors` with `id`, `vector` and `model`. It holds 7,000 passages of about 1,000 characters, each with a float32 vector of 1,024 values, all of one model identity, `bench/synthetic (1024 dimensions)`. The 20 query vectors are of the same size. Each value is drawn uniformly from -1 to 1 from a seeded keystream (AES-256-CTR of `node:crypto`), so each run searches the same data. Each query gives the top 100 passages.

agent-backlog's index reads its passages through a view over three tables, which this benchmark does not have. So the winner is checked on agent-backlog's real index with a hash of the ranked lists before it ships.

## The steps

1. The full factorial: run every combination of the levels of every factor.
2. The winner of each engine: the cell of that engine with the smallest median that meets the constraint. Both engines stay, and a host picks one (Ezz, 2026-12-13), so each gets its own winner.

### Amendment 2026-12-13, before the results below were taken

The first declaration screened each factor alone against `today`, dropped a factor whose levels all fell inside today's spread, and ran the factorial of the rest. Two runs of it disagreed: one screened the PRAGMAs out, the next screened them in, because peers on the machine moved today's spread. The second run also showed that `large` PRAGMAs speed up the `sqlite-vec` cells only (8.2 against 10.6 ms for `limit`), an interaction that a screen of one factor at a time cannot see. The whole factorial of 32 cells takes minutes, so the screen saves nothing worth that risk: the steps above replace it, and the results below come from them.

## Run it

From the root of the repository:

```sh
node --conditions=@zukhruf/source packages/retrieval/bench/vector-search-speed/vector-search-speed.bench.ts
```

The `@zukhruf/source` condition runs `@zukhruf/vectors` from its source, so the benchmark needs no build.

## Results 2026-12-13

The machine ran other sessions' work at the same time, so a few repeats are slow outliers; the median holds against them, and the spread shows them.

```text
Machine: Linux 6.18.66, AMD Ryzen 9 9950X 16-Core Processor (32 cores), Node.js v26.14.0, SQLite 3.53.3, mmap_size under large 1073741824
Data: 7000 passages, vectors of 1024 float32 values, 20 query vectors, top 100

Full factorial

| cell (shape / query vectors / PRAGMAs / engine) | ms per query (median) | spread (least to greatest repeat) | constraint |
| --- | --- | --- | --- |
| today / 1 / default / port | 105.1 | 103.0 to 107.6 | ok |
| today / 1 / default / sqlite-vec | 38.2 | 38.0 to 38.4 | ok |
| today / 1 / large / port | 106.0 | 99.4 to 109.5 | ok |
| today / 1 / large / sqlite-vec | 29.1 | 28.2 to 35.6 | ok |
| today / 20 / default / port | 158.0 | 152.6 to 162.9 | ok |
| today / 20 / default / sqlite-vec | 54.8 | 47.8 to 96.1 | ok |
| today / 20 / large / port | 140.2 | 135.7 to 147.5 | ok |
| today / 20 / large / sqlite-vec | 28.5 | 28.5 to 29.0 | ok |
| no-blob / 1 / default / port | 91.9 | 88.7 to 94.1 | ok |
| no-blob / 1 / default / sqlite-vec | 22.7 | 22.5 to 23.7 | ok |
| no-blob / 1 / large / port | 84.9 | 83.1 to 87.8 | ok |
| no-blob / 1 / large / sqlite-vec | 20.4 | 20.0 to 21.4 | ok |
| no-blob / 20 / default / port | 132.1 | 130.0 to 134.7 | ok |
| no-blob / 20 / default / sqlite-vec | 22.3 | 22.0 to 33.4 | ok |
| no-blob / 20 / large / port | 132.2 | 129.3 to 134.9 | ok |
| no-blob / 20 / large / sqlite-vec | 21.2 | 20.7 to 22.7 | ok |
| no-join / 1 / default / port | 88.1 | 87.1 to 90.8 | ok |
| no-join / 1 / default / sqlite-vec | 21.0 | 20.7 to 23.1 | ok |
| no-join / 1 / large / port | 90.4 | 86.9 to 115.0 | ok |
| no-join / 1 / large / sqlite-vec | 19.9 | 19.3 to 20.5 | ok |
| no-join / 20 / default / port | 134.3 | 132.3 to 137.4 | ok |
| no-join / 20 / default / sqlite-vec | 21.7 | 21.4 to 22.1 | ok |
| no-join / 20 / large / port | 138.1 | 131.7 to 210.1 | ok |
| no-join / 20 / large / sqlite-vec | 21.0 | 20.4 to 21.2 | ok |
| limit / 1 / default / port | 46.7 | 44.2 to 47.4 | ok |
| limit / 1 / default / sqlite-vec | 11.1 | 10.6 to 12.3 | ok |
| limit / 1 / large / port | 43.8 | 41.2 to 45.7 | ok |
| limit / 1 / large / sqlite-vec | 8.2 | 7.8 to 8.4 | ok |
| limit / 20 / default / port | 57.5 | 55.0 to 58.8 | ok |
| limit / 20 / default / sqlite-vec | 10.6 | 10.5 to 16.6 | ok |
| limit / 20 / large / port | 53.4 | 51.7 to 55.3 | ok |
| limit / 20 / large / sqlite-vec | 7.8 | 7.7 to 14.5 | ok |
Winner for port: limit / 1 / large / port, 43.8 ms per query against 105.1 today
Winner for sqlite-vec: limit / 20 / large / sqlite-vec, 7.8 ms per query against 105.1 today
```

Every cell meets the constraint: no engine, shape, PRAGMA or count moved a rank on this data.

- The SQL shape is the largest factor, and `limit` is its fastest level with either engine: 105.1 to 46.7 ms with the port, 38.2 to 11.1 ms with sqlite-vec (1 query vector, default PRAGMAs). It is the retriever's own change.
- The `large` PRAGMAs speed up sqlite-vec only: `limit / 1` goes from 11.1 to 8.2 ms, with spreads apart. With the port, 46.7 against 43.8 ms lies inside the noise. The PRAGMAs are a setting of the host's connection, not of the retriever.
- With `limit`, 20 query vectors in one statement take the same time per query as 1 (sqlite-vec 7.8 against 8.2 ms, spreads overlap).
- The winner of each engine: `limit / 1 / large / port`, 43.8 ms, and `limit / 20 / large / sqlite-vec`, 7.8 ms, against 105.1 ms today.
- On agent-backlog's real index (6,987 vectors, #8087), `limit` keeps every ranked list of the port identical and goes from 71.5 to 28.9 ms; with sqlite-vec from 43.1 to 14.8 ms. There, sqlite-vec swaps two near-equal neighbours in 1 query of 20 against the port, because it adds in float32: the constraint holds within each engine, not across them.
