# A layout reads and writes a test collection, and a format parses and stringifies one file

Superseded in part on 2026-12-27 (#11270) for the layouts. `Layout`, `BeirLayout`, `JsonQrelsLayout` and `TestCollection` are in [`@capricious/collections`](https://github.com/ezzabuzaid/capricious/tree/main/packages/collections#readme), and `HfDatasetLayout` is `MtebLayout` there. The formats stay in `./ranking` as this record says, and `@zukhruf/fs` is a dependency of the tests of evals only ([ranking ADR 0030](./0030-evals-holds-judgments-runs-and-measures-and-no-test-collection.md)).

Superseded in part on 2026-12-17 (#8326) for `write`. `layout.write(topics, directory)` takes `Topics` and writes the qrels only of a `TopicsWithQrels`, of which a `TestCollection` is one, so a host writes topics with no grades yet and no stand-in judgment ([ranking ADR 0021](./0021-a-layout-writes-topics-and-the-qrels-only-of-topics-that-hold-qrels.md)).

Superseded in part on 2026-12-14 (#8269) for `RunFormat`: its `parse(text, { name })` is given the run's name, since the file of a run that answered no query holds none ([ranking ADR 0009](./0009-a-trec-run-is-a-run-and-the-cores-scorecard-run-takes-another-name.md)).

Superseded in part on 2026-12-13 (#8018) for `read`. `layout.read(fileSystem)` gives the corpus, the queries and the qrels as a `SplitData`, and `new TestCollection({ ...parts, ignoreIdenticalIds })` checks that they agree ([ranking ADR 0014](./0014-a-test-collection-holds-ignore-identical-ids-and-refuses-a-judged-document-its-corpus-lacks-and-a-layout-reads-its-parts.md)).

Status: Accepted 2026-12-11 (backlog #7891, #6278).

Decision-makers: Ezz, on 2026-12-11, on the shape: after "I hate static methods man", asked which shape replaces the statics of `./ranking`, he chose "Mapper + formats" over "Loader object only"; he then ruled which statics may stay (#6278: a synchronous `from` or `parse` that returns its own class). The zukhruf session e4889382 chose the names from the leaders below.

`./ranking` reads and writes its files through static methods: `Qrels.fromTrec`, `Qrels.fromBeir` and `Qrels.fromJson` (`qrels.ts:36,55,83`), `Run.fromTrec` (`run.ts:65`), `TestCollection.fromBeir` and `TestCollection.read` (`test-collection.ts:61,86`), with the matching `toTrec`, `toBeir` and `toJson` on the values and `TestCollection#write`. The shape came from ranx, whose `Qrels.from_file(path, kind)` is a Python classmethod (`ranx/qrels.py:251`). A parse runs before its value exists, so a parse that is put on the value class can only be static; the value also knows every file format, and a new format edits the value class. `TestCollection.read` is Fowler's Active Record: the value finds itself in storage, and its finder is static.

| Leader        | What reads a file of a format                                                                            | Source                                                   |
| ------------- | -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| ir_datasets   | an instance for each format over a source: `BeirQrels(dlc)`, `TrecQrels(dlc)`, `BeirDocs`, `BeirQueries` | `ir_datasets/formats/beir.py`, `trec.py`                 |
| BEIR          | an instance built with its files: `GenericDataLoader(folder).load(split)`                                | `beir/datasets/data_loader.py`                           |
| ML.NET        | a loader built with its options, separate from its source: `TextLoader.Load(source)`                     | dotnet/machinelearning `IDataLoader<TSource>`            |
| Fowler, PoEAA | Data Mapper: a layer of mappers moves data between objects and a store and keeps them independent        | _Patterns of Enterprise Application Architecture_ (2002) |
| JavaScript    | a text format is a `parse` and `stringify` pair: `JSON`, `querystring`                                   | ECMA-262; Node `node:querystring`                        |

## Decision

- **A layout is a Data Mapper.** The interface `Layout` has `read(fileSystem: FileSystem): Promise<TestCollection>` and `write(collection: TestCollection, directory: string): Promise<void>`. `FileSystem` is the one of `@zukhruf/fs` (fs ADR 0012).
  - `new BeirLayout({ split })` reads and writes `corpus.jsonl`, `queries.jsonl` and `qrels/<split>.tsv`, as BEIR's `GenericDataLoader` does (ranking ADR 0008).
  - `new JsonQrelsLayout()` reads and writes `corpus.jsonl`, `queries.jsonl` and ranx's `qrels.json` (ranking ADR 0010).
  - Each layout gives its own description in `toJSON()`: `{ format: 'beir', split }` and `{ format: 'json' }`, the values of today's `Layout` type. Thus a host keys a result by `JSON.stringify({ snapshot, layout })` (fs ADR 0015).
- **A format is a Strategy.** The interface `QrelsFormat` has `parse(text): Qrels` and `stringify(qrels): string`; `new TrecQrels()`, `new BeirQrels()` and `new JsonQrels()` implement it. `RunFormat` has `parse(text): Run` and `stringify(run): string`; `new TrecRun()` implements it. A layout holds the qrels format that it reads.
- **A value has its constructor only.** `new Qrels(grades)`, `new Run(…)` and `new TestCollection({ corpus, queries, qrels })` keep their checks. `Qrels.fromTrec`, `fromBeir`, `fromJson`, `toTrec`, `toBeir`, `toJson`, `Run.fromTrec`, `toTrec`, `TestCollection.fromBeir`, `read`, `write` and the `Layout` union type are removed, with no alias.
- The readers of the corpus and the queries stay private to the layouts until a second kind of eval reads them (#7907).

## Considered Options

- **Exported factory functions** (`readBeirCollection(fileSystem, { split })`, `parseTrecQrels(text)`), Ezz's alternative of 2026-12-11. A layout reads and writes with the same file names and split, so one object keeps them together, where two functions split them. A layout also holds its qrels format, which the program picks when it runs: that needs a value with both directions, not a function name.
- **A loader object only** (`new TestCollectionLoader(fileSystem, layout).load()`, the prototype's `CollectionLoader`). It removes `TestCollection.read`, but the parses stay as statics of `Qrels` and `Run`.
- **Keep the statics.** `zukhruf/no-static-method` (#6278) reports each one: `from<Format>` picks a format by its name, and `read` is async.
- **Keep `toTrec`, `toBeir` and `toJson` on the values.** The value would still know every file format, and a format would be split between its parse and its print.

## Consequences

`@zukhruf/evals` gets `@zukhruf/fs` as a dependency for the `FileSystem` type. The callers move once, after `@zukhruf/fs` ships its file systems (#7891): 56 calls of the statics and 14 calls of the printers in the tests of `./ranking`; in retrieval-eval `collection-loader.ts:101,106,107`, `stages.ts:840`, `commands.ts:153` and `stages.ts:425` (retrieval-eval #7893); the planned moves of agent-plugin (#7823), mteb (#7824) and agent-backlog (#7825). This decision supersedes the API shape of ranking ADRs 0007, 0008, 0009, 0010 and 0012; what they say about how each file is read stays true.

## Confirmation

- The sources of the leaders in the table, read 2026-12-11 for the survey of #7891.
- `git grep` of 2026-12-11 for the call counts in zukhruf and retrieval-eval.
- The tests of the layouts and the formats come with their code: each format parses and stringifies the files of today's golden tests (`test-collection.golden.test.ts`) to the same values and the same bytes.
