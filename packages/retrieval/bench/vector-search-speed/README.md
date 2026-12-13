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

## Round 2

Round 2 declares four more factors before any of them is measured (pre-registration, saved 2026-12-13 before the first round-2 run). It asks the same question of each engine on its own, because both engines stay and a host picks one (Ezz, 2026-12-13): how fast can `install()` of `@zukhruf/vectors/sqlite` go, and how fast can sqlite-vec 0.1.9 go? `vector-search-speed-round-2.bench.ts` runs it; round 1's file stays as it was committed.

### The base of round 2

Each engine starts from its round-1 winner shape: `limit`, 1 query vector in each statement, `large` PRAGMAs. Every round-2 cell runs with the `large` PRAGMAs, because round 1 found that they speed up sqlite-vec and leave the port inside its noise.

### The factors and their levels

| Factor                     | Engine     | Levels                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P, parallel queries        | both       | `1`, `4`, `8`, `16`, `32` `worker_threads`. Each worker opens its own read-only connection, loads its own engine, and runs its share of one fixed batch of 320 queries with the `limit` statement.                                                                                                                                                                                                                                                                                                    |
| S, where the port scans    | port       | `sql`: the SQL function once for each row (round 1). `js-cosine`: the vectors are read once into one `Float32Array` for each connection and scanned in JavaScript with the port's cosine (dot product and both sums of squares for each row, in float64). `js-cosine-norms`: the same, with each stored vector's length computed once at load. `js-dot`: the same, with the dot product only (`1 - dot`). In the three `js-*` levels, the SQL then fetches only the top-k passages and their vectors. |
| B, sqlite-vec build        | sqlite-vec | `npm`: the build of the `sqlite-vec-linux-x64` package (its float code is scalar SSE, `addss`/`mulss`, no AVX). `o3`: sqlite-vec 0.1.9's own amalgamation source (`sqlite-vec-0.1.9-amalgamation.tar.gz` of the GitHub release v0.1.9), compiled here with `gcc -O3`, as a control for the compiler. `avx2`: the same source with `-O3 -mavx2 -mfma -DSQLITE_VEC_ENABLE_AVX`, the define of sqlite-vec's own AVX code.                                                                                |
| B', distance under a build | sqlite-vec | `cosine`: `vec_distance_cosine`. `L2`: `vec_distance_L2`. sqlite-vec's AVX code covers `distance_l2_sqr_float` only (sqlite-vec.c line 123 to 160 and 393 to 404); its cosine stays scalar in every build. For vectors of length 1, L2 ranks as cosine does (`L2² = 2 - 2 cos`), so `L2` is measured too, and its swaps against `cosine` are counted.                                                                                                                                                 |
| Q, approximate             | sqlite-vec | A `vec0` table with `float[1024] distance_metric=cosine`, `int8[1024] distance_metric=cosine` (vectors through `vec_quantize_int8(v, 'unit')`), or `bit[1024]` (vectors through `vec_quantize_binary(v)`, Hamming distance). Each takes the top N by `MATCH … AND k = N`, N = `100`, `200` or `500`, and rescores those N with `vec_distance_cosine` on the float vectors to give the top 100.                                                                                                        |

The builds of B are compiled outside the repository, in the scratch folder of the session, from the release's tarball; the bench takes the extension path from `--sqlite-vec <path>` (default: the npm build) and prints which build ran (`vec_debug()`'s build flags).

### The responses

- P: queries per second of the whole batch (wall time from the start signal to the last worker's answer, after every worker has opened, loaded and run one warm-up query), and milliseconds per query (wall time over 320). Median of 3 repeats after 1 warm-up repeat.
- S, B, B': milliseconds per query, as round 1 (20 queries, 1 warm-up repeat, then 7, median and spread). The one-time load of S's `js-*` levels (reading the vectors and, for `js-cosine-norms`, their lengths) is timed apart, once.
- Q: milliseconds per query, and recall@10 and recall@100 against the exact top 10 and top 100 of the engine (the npm build's `limit` statement), as ann-benchmarks reports recall against queries per second. The time to build the `vec0` tables is reported apart. Q is reported in its own table and never wins the exact table.

### The constraint

The constraint holds within an engine: every query's ranked passage ids equal those of that engine's round-1 `limit` statement (the port's, or the npm build of sqlite-vec's). Each cell is checked before it is timed; a cell that breaks it is printed with the number of queries that differ and the number of positions that moved, and whether the top-10 and top-100 sets changed. It is never dropped. A swap across engines is counted and printed too, as a fact about the engines, not as a break.

### The data

- Synthetic, as round 1 (7,000 passages, 1,024 values, AES-256-CTR seeded), with one change: each vector, stored and query, is normalized to length 1 (`UnitVector.normalize` of `@zukhruf/vectors`), because agent-backlog's stored vectors are (every length is 1 ± 3e-8), and `js-dot` and `L2` rank as cosine only for such vectors. 20 query vectors for S, B, B' and Q; 320 for P.
- Real: agent-backlog's lookup index, when `--index <path>` names it (`output/cache/elt/<hash>.item.unicode61.sqlite` of retrieval-eval, 6,987 vectors), opened read-only; vectors from the view `backlog_passage_vectors`, passages from `backlog_passages`. The query vectors are stored vectors, evenly spaced in id order: 20 for S, B, B' and Q, 320 for P. The `vec0` tables of Q live in a temporary file, attached to the read-only connection.

Both data sets are run and both are reported.

### The steps

1. Run every level of each factor, on both data sets; B with each build, and for each build B' and Q (`o3` and `avx2` change no rank of their own code paths if the constraint holds).
2. For each engine, the fastest exact configuration: the cell with the smallest median that meets the constraint. P is reported as throughput beside it, not as a winner, because it answers a different question (many queries at once, not one query).
3. For Q, the frontier: recall@10 and recall@100 against milliseconds per query.

## Round 2 results 2026-12-13

Each block below is the output of one run, pasted as it printed. On synthetic data the npm build ran in three runs: S and B (that run then stopped at Q on a quoting error in the `vec0` declaration, fixed before the Q run; S and B's code did not change), Q, then P. The scratch paths of the two local builds are shortened to `<scratch>/o3-scalar/vec0.so` and `<scratch>/avx2/vec0.so`. The machine ran other sessions' work at the same time.

### Synthetic, npm build

```text
Machine: Linux 6.18.66, AMD Ryzen 9 9950X 16-Core Processor (32 cores), Node.js v26.14.0, SQLite 3.53.3
sqlite-vec under test: npm, Version: v0.1.9; Date: 2026-03-31T08:00:33Z+0000; Commit: e9f598abfa0c06b328d8fe5da9c3760cce74be10; Build flags:
Data: synthetic, 7000 passages of unit vectors, 1024 float32 values, 20 query vectors (320 for P), top 100
Across engines (sqlite-vec npm against the port, limit): ok

S, where the port scans (port engine, large PRAGMAs)

| level | ms per query (median) | spread | constraint (port limit) |
| --- | --- | --- | --- |
| sql | 45.04 | 39.57 to 54.79 | ok |
| js-cosine | 4.12 | 4.01 to 4.44 | ok |
| js-cosine-norms | 4.46 | 4.21 to 4.80 | ok |
| js-dot | 4.18 | 4.13 to 4.51 | ok |
Load, once for each connection: 7000 vectors read into one Float32Array in 21.2 ms (median of 7); their lengths (js-cosine-norms) in 3.1 ms

B, sqlite-vec build (npm), limit, large PRAGMAs

| distance | ms per query (median) | spread | constraint (sqlite-vec npm limit, cosine) |
| --- | --- | --- | --- |
| vec_distance_cosine | 8.17 | 7.95 to 8.86 | ok |
| vec_distance_L2 | 8.15 | 7.71 to 8.38 | ok |


Q, approximate: vec0 top N, rescored with the float cosine (sqlite-vec npm); reported apart

| vec0 / N | ms per query (median) | spread | recall@10 | recall@100 |
| --- | --- | --- | --- | --- |
| float / 100 | 5.29 | 5.19 to 5.77 | 1.000 | 1.000 |
| float / 200 | 5.98 | 5.90 to 6.46 | 1.000 | 1.000 |
| float / 500 | 8.47 | 8.35 to 8.65 | 1.000 | 1.000 |
| int8 / 100 | 6.61 | 6.48 to 6.74 | 1.000 | 0.799 |
| int8 / 200 | 7.43 | 7.17 to 8.32 | 1.000 | 0.981 |
| int8 / 500 | 9.76 | 9.62 to 9.81 | 1.000 | 1.000 |
| bit / 100 | 1.15 | 1.14 to 1.50 | 0.670 | 0.334 |
| bit / 200 | 1.82 | 1.80 to 2.02 | 0.805 | 0.494 |
| bit / 500 | 4.38 | 4.33 to 4.51 | 0.945 | 0.729 |
Build of the three vec0 tables (float, int8, bit) of 7000 vectors, once: 686 ms

P, parallel queries: 320 queries split over worker_threads, limit, large PRAGMAs

| engine / workers | queries per second | ms per query (median) | spread | constraint (same engine, 1 connection) |
| --- | --- | --- | --- | --- |
| port / 1 | 26 | 38.50 | 38.18 to 41.38 | ok |
| port / 4 | 84 | 11.95 | 11.47 to 12.00 | ok |
| port / 8 | 139 | 7.20 | 7.11 to 7.21 | ok |
| port / 16 | 172 | 5.80 | 5.70 to 5.83 | ok |
| port / 32 | 184 | 5.44 | 5.38 to 5.45 | ok |
| sqlite-vec / 1 | 129 | 7.73 | 7.71 to 7.74 | ok |
| sqlite-vec / 4 | 199 | 5.02 | 4.92 to 5.15 | ok |
| sqlite-vec / 8 | 145 | 6.90 | 6.66 to 7.67 | ok |
| sqlite-vec / 16 | 86 | 11.57 | 11.38 to 11.57 | ok |
| sqlite-vec / 32 | 82 | 12.19 | 12.01 to 12.20 | ok |
```

### Synthetic, the two local builds (B and Q)

```text
B, sqlite-vec build (<scratch>/o3-scalar/vec0.so), limit, large PRAGMAs

| distance | ms per query (median) | spread | constraint (sqlite-vec npm limit, cosine) |
| --- | --- | --- | --- |
| vec_distance_cosine | 7.79 | 7.61 to 8.04 | ok |
| vec_distance_L2 | 7.57 | 7.34 to 8.13 | ok |

Q, approximate: vec0 top N, rescored with the float cosine (sqlite-vec <scratch>/o3-scalar/vec0.so); reported apart

| vec0 / N | ms per query (median) | spread | recall@10 | recall@100 |
| --- | --- | --- | --- | --- |
| float / 100 | 5.09 | 5.04 to 5.39 | 1.000 | 1.000 |
| float / 200 | 5.77 | 5.62 to 6.75 | 1.000 | 1.000 |
| float / 500 | 8.05 | 7.94 to 8.26 | 1.000 | 1.000 |
| int8 / 100 | 4.57 | 4.54 to 4.66 | 1.000 | 0.799 |
| int8 / 200 | 5.17 | 5.11 to 5.38 | 1.000 | 0.981 |
| int8 / 500 | 7.46 | 7.42 to 7.67 | 1.000 | 1.000 |
| bit / 100 | 0.98 | 0.97 to 1.18 | 0.670 | 0.334 |
| bit / 200 | 1.57 | 1.56 to 1.87 | 0.805 | 0.494 |
| bit / 500 | 3.82 | 3.75 to 3.93 | 0.945 | 0.729 |
Build of the three vec0 tables (float, int8, bit) of 7000 vectors, once: 654 ms

sqlite-vec under test: <scratch>/avx2/vec0.so, Version: v0.1.9; Date: 2026-03-31T08:01:41Z+0000; Commit: e9f598abfa0c06b328d8fe5da9c3760cce74be10; Build flags: avx
B, sqlite-vec build (<scratch>/avx2/vec0.so), limit, large PRAGMAs

| distance | ms per query (median) | spread | constraint (sqlite-vec npm limit, cosine) |
| --- | --- | --- | --- |
| vec_distance_cosine | 7.64 | 7.46 to 8.47 | ok |
| vec_distance_L2 | 5.01 | 4.97 to 5.86 | ok |

Q, approximate: vec0 top N, rescored with the float cosine (sqlite-vec <scratch>/avx2/vec0.so); reported apart

| vec0 / N | ms per query (median) | spread | recall@10 | recall@100 |
| --- | --- | --- | --- | --- |
| float / 100 | 5.15 | 5.03 to 5.57 | 1.000 | 1.000 |
| float / 200 | 5.56 | 5.50 to 5.89 | 1.000 | 1.000 |
| float / 500 | 7.96 | 7.79 to 8.30 | 1.000 | 1.000 |
| int8 / 100 | 4.28 | 4.25 to 4.49 | 1.000 | 0.799 |
| int8 / 200 | 4.90 | 4.81 to 5.25 | 1.000 | 0.981 |
| int8 / 500 | 7.15 | 7.01 to 7.37 | 1.000 | 1.000 |
| bit / 100 | 0.91 | 0.89 to 1.11 | 0.670 | 0.334 |
| bit / 200 | 1.54 | 1.48 to 1.73 | 0.805 | 0.494 |
| bit / 500 | 3.76 | 3.73 to 3.87 | 0.945 | 0.729 |
Build of the three vec0 tables (float, int8, bit) of 7000 vectors, once: 667 ms
```

### agent-backlog index, npm build

```text
Machine: Linux 6.18.66, AMD Ryzen 9 9950X 16-Core Processor (32 cores), Node.js v26.14.0, SQLite 3.53.3
sqlite-vec under test: npm, Version: v0.1.9; Date: 2026-03-31T08:00:33Z+0000; Commit: e9f598abfa0c06b328d8fe5da9c3760cce74be10; Build flags:
Data: agent-backlog index <retrieval-eval>/apps/agent-backlog/output/cache/elt/h1%3ABcVp7qXpkuIbiiPD2aH%2FBVwp7M1nA0eS%2FfymrxzLG%2B4%3D.item.unicode61.sqlite, 1024 float32 values, 20 query vectors (320 for P), top 100
Across engines (sqlite-vec npm against the port, limit): ok

S, where the port scans (port engine, large PRAGMAs)

| level | ms per query (median) | spread | constraint (port limit) |
| --- | --- | --- | --- |
| sql | 37.27 | 36.36 to 37.91 | ok |
| js-cosine | 4.19 | 4.17 to 4.24 | ok |
| js-cosine-norms | 4.27 | 4.25 to 4.41 | ok |
| js-dot | 4.25 | 4.19 to 4.44 | ok |
Load, once for each connection: 6987 vectors read into one Float32Array in 18.3 ms (median of 7); their lengths (js-cosine-norms) in 3.0 ms

B, sqlite-vec build (npm), limit, large PRAGMAs

| distance | ms per query (median) | spread | constraint (sqlite-vec npm limit, cosine) |
| --- | --- | --- | --- |
| vec_distance_cosine | 8.03 | 7.88 to 9.41 | ok |
| vec_distance_L2 | 7.83 | 7.57 to 7.98 | ok |

Q, approximate: vec0 top N, rescored with the float cosine (sqlite-vec npm); reported apart

| vec0 / N | ms per query (median) | spread | recall@10 | recall@100 |
| --- | --- | --- | --- | --- |
| float / 100 | 5.32 | 5.26 to 5.54 | 1.000 | 1.000 |
| float / 200 | 6.11 | 6.00 to 6.44 | 1.000 | 1.000 |
| float / 500 | 9.11 | 8.95 to 9.62 | 1.000 | 1.000 |
| int8 / 100 | 8.44 | 8.36 to 9.02 | 1.000 | 0.960 |
| int8 / 200 | 9.14 | 8.74 to 9.71 | 1.000 | 1.000 |
| int8 / 500 | 11.58 | 11.43 to 11.88 | 1.000 | 1.000 |
| bit / 100 | 1.64 | 1.49 to 1.81 | 0.995 | 0.687 |
| bit / 200 | 2.44 | 2.33 to 2.70 | 1.000 | 0.887 |
| bit / 500 | 5.57 | 5.20 to 5.79 | 1.000 | 0.985 |
Build of the three vec0 tables (float, int8, bit) of 6987 vectors, once: 658 ms

P, parallel queries: 320 queries split over worker_threads, limit, large PRAGMAs

| engine / workers | queries per second | ms per query (median) | spread | constraint (same engine, 1 connection) |
| --- | --- | --- | --- | --- |
| port / 1 | 27 | 37.53 | 37.36 to 38.49 | ok |
| port / 4 | 90 | 11.12 | 11.07 to 11.18 | ok |
| port / 8 | 138 | 7.25 | 6.96 to 7.42 | ok |
| port / 16 | 173 | 5.80 | 5.79 to 5.89 | ok |
| port / 32 | 179 | 5.59 | 5.48 to 5.60 | ok |
| sqlite-vec / 1 | 131 | 7.63 | 7.63 to 7.72 | ok |
| sqlite-vec / 4 | 201 | 4.98 | 4.74 to 6.34 | ok |
| sqlite-vec / 8 | 147 | 6.82 | 6.77 to 8.04 | ok |
| sqlite-vec / 16 | 87 | 11.48 | 11.38 to 11.55 | ok |
| sqlite-vec / 32 | 82 | 12.14 | 12.07 to 12.23 | ok |
```

### agent-backlog index, the two local builds (B and Q)

```text
sqlite-vec under test: <scratch>/o3-scalar/vec0.so, Version: v0.1.9; Date: 2026-03-31T08:01:41Z+0000; Commit: e9f598abfa0c06b328d8fe5da9c3760cce74be10; Build flags:
B, sqlite-vec build (<scratch>/o3-scalar/vec0.so), limit, large PRAGMAs

| distance | ms per query (median) | spread | constraint (sqlite-vec npm limit, cosine) |
| --- | --- | --- | --- |
| vec_distance_cosine | 8.40 | 8.10 to 8.72 | ok |
| vec_distance_L2 | 8.26 | 7.97 to 8.49 | ok |

Q, approximate: vec0 top N, rescored with the float cosine (sqlite-vec <scratch>/o3-scalar/vec0.so); reported apart

| vec0 / N | ms per query (median) | spread | recall@10 | recall@100 |
| --- | --- | --- | --- | --- |
| float / 100 | 7.31 | 6.66 to 8.63 | 1.000 | 1.000 |
| float / 200 | 8.35 | 6.60 to 9.27 | 1.000 | 1.000 |
| float / 500 | 8.73 | 8.70 to 8.92 | 1.000 | 1.000 |
| int8 / 100 | 5.28 | 5.16 to 5.72 | 1.000 | 0.960 |
| int8 / 200 | 5.31 | 5.28 to 5.42 | 1.000 | 1.000 |
| int8 / 500 | 7.72 | 7.52 to 7.93 | 1.000 | 1.000 |
| bit / 100 | 1.15 | 1.12 to 1.26 | 0.995 | 0.687 |
| bit / 200 | 1.75 | 1.73 to 1.87 | 1.000 | 0.887 |
| bit / 500 | 4.02 | 3.95 to 4.20 | 1.000 | 0.985 |
Build of the three vec0 tables (float, int8, bit) of 6987 vectors, once: 752 ms

sqlite-vec under test: <scratch>/avx2/vec0.so, Version: v0.1.9; Date: 2026-03-31T08:01:41Z+0000; Commit: e9f598abfa0c06b328d8fe5da9c3760cce74be10; Build flags: avx
B, sqlite-vec build (<scratch>/avx2/vec0.so), limit, large PRAGMAs

| distance | ms per query (median) | spread | constraint (sqlite-vec npm limit, cosine) |
| --- | --- | --- | --- |
| vec_distance_cosine | 7.77 | 7.57 to 8.37 | ok |
| vec_distance_L2 | 5.18 | 4.95 to 5.42 | ok |

Q, approximate: vec0 top N, rescored with the float cosine (sqlite-vec <scratch>/avx2/vec0.so); reported apart

| vec0 / N | ms per query (median) | spread | recall@10 | recall@100 |
| --- | --- | --- | --- | --- |
| float / 100 | 5.24 | 5.17 to 5.55 | 1.000 | 1.000 |
| float / 200 | 5.97 | 5.71 to 6.24 | 1.000 | 1.000 |
| float / 500 | 8.25 | 8.10 to 8.64 | 1.000 | 1.000 |
| int8 / 100 | 4.42 | 4.36 to 4.49 | 1.000 | 0.960 |
| int8 / 200 | 5.07 | 4.94 to 5.21 | 1.000 | 1.000 |
| int8 / 500 | 7.29 | 7.16 to 7.47 | 1.000 | 1.000 |
| bit / 100 | 1.06 | 1.04 to 1.36 | 0.995 | 0.687 |
| bit / 200 | 1.64 | 1.62 to 1.81 | 1.000 | 0.887 |
| bit / 500 | 3.88 | 3.85 to 4.02 | 1.000 | 0.985 |
Build of the three vec0 tables (float, int8, bit) of 6987 vectors, once: 644 ms
```

### Round 2 findings

No cell broke its constraint: every exact level kept each query's ranked ids identical to its engine's `limit` statement, on both data sets, and P's workers gave the same lists as one connection. No swap was seen across engines either (20 queries on each data set); round 1's one swap of two near-equal neighbours on the real index came from another set of 20 stored vectors.

- Port, fastest exact configuration: S `js-cosine`, the vectors read once into one `Float32Array` and scanned in JavaScript, 4.12 ms a query on synthetic data and 4.19 ms on agent-backlog's index, against 45.0 and 37.3 ms for the SQL function once a row: about 9 times faster, with identical ranks, for a load of 18 to 21 ms once for each connection. `js-cosine-norms` and `js-dot` are not faster (4.27 to 4.46 ms): the dot product, not the two sums of squares, holds the time, so `js-dot`'s reliance on normalized vectors buys nothing.
- sqlite-vec, fastest exact configuration: the `avx2` build with `vec_distance_L2`, 5.01 ms on synthetic data and 5.18 ms on the index, against 8.17 and 8.03 ms for the npm build's cosine; its ranks equal the npm build's cosine ranks on both data sets. The AVX build's cosine stays at 7.6 to 7.8 ms, as sqlite-vec has no AVX cosine; the `o3` control (7.6 to 8.4 ms) shows that the compiler flags alone change nothing. L2 ranks as cosine only for vectors of length 1, which agent-backlog's are.
- P, throughput: the port scales to 179 to 184 queries a second at 32 workers (5.4 to 5.6 ms a query of wall time), from 26 to 27 at 1. sqlite-vec peaks at 4 workers (199 to 201 a second, 5.0 ms) and falls to 82 a second at 32, below its 1-worker 131; this run does not show why (each worker's 1 GiB `cache_size` and `mmap_size`, or memory bandwidth, are candidates, not measured).
- Q, the approximate frontier (sqlite-vec, recall against the exact top 10 and top 100): on the index, `bit / 100` gives recall@10 0.995 and recall@100 0.687 at 1.06 to 1.64 ms; `bit / 200` recall@10 1.000, recall@100 0.887 at 1.64 to 2.44 ms; `bit / 500` 1.000 and 0.985 at 3.88 to 5.57 ms; `int8 / 200` 1.000 and 1.000 at 5.07 to 9.14 ms; `float / 100` (an exact scan in `vec0`) 1.000 and 1.000 at 5.24 to 7.31 ms. On synthetic data, which has no structure, `bit` is much worse (recall@10 0.670 at N 100, 0.945 at N 500), and `int8 / 500` is needed for recall@100 1.000. Building the three `vec0` tables takes 0.64 to 0.75 s once. No approximate cell beats the exact `js-cosine` port scan (4.2 ms) at recall@100 1.000 by more than the noise; `bit` is the only level that is faster, at a recall below 1.
