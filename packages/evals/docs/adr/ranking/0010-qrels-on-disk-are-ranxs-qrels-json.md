# Qrels on disk are ranx's qrels JSON

Amended on 2026-12-27 (#11270): `JsonQrelsLayout`, which the paragraphs below name as code of this package, and the folder of decision 6 are in [`@capricious/collections`](https://github.com/ezzabuzaid/capricious/tree/main/packages/collections#readme), which follows this decision. `JsonQrels` stays in `./ranking`, and the layout reads and writes `qrels.json` with it. Decisions 1 to 5, as the paragraphs below change them, hold here for `JsonQrels` ([ranking ADR 0030](./0030-evals-holds-judgments-runs-and-measures-and-no-test-collection.md)).

Amended on 2026-12-27 (#11495): a query or a document whose key is the empty string is a `RefusedDataError`, as `new Qrels` refuses it: `qrels.json: a query id of the qrels is a non-empty string, not ""` ([ranking ADR 0029](./0029-an-id-is-never-the-empty-string.md)).

Superseded in part on 2026-12-27 (#11270) for the message of a refused `qrels.json`. `JsonQrelsLayout` puts `qrels.json: ` before each refusal of `JsonQrels.parse`, not only for text that is not JSON, and `JsonQrels.parse`, which gets no file, names neither a file nor the format: `qrels.json: not JSON: …` and `not JSON: …`. The `SyntaxError` is still the `cause` ([ranking ADR 0028](./0028-qrels-are-also-built-row-by-row-and-a-layout-names-the-file-of-qrels-that-it-refuses.md)).

Superseded in part on 2026-12-11 (#7891) for the API shape: `Qrels.fromJson` and `toJson` become `new JsonQrels().parse(text)` and `stringify(qrels)`, and the folder layout `{ format: 'json' }` becomes `new JsonQrelsLayout()`. Qrels on disk are still ranx's qrels JSON ([ranking ADR 0013](./0013-a-layout-reads-and-writes-a-test-collection-and-a-format-parses-and-stringifies-one-file.md)).

Status: Accepted 2026-12-10 by Ezz ("Build it", backlog #7501).

Amended 2026-12-25 (#10865) for decisions 2 to 4: each refusal is a `RefusedDataError`, not a `TypeError`, a `SyntaxError` or a `RangeError`. Text that is not JSON is no longer the bare `SyntaxError` of `JSON.parse`, whose message names no file: `JsonQrelsLayout` names `qrels.json`, `JsonQrels.parse` names the format, and the `SyntaxError` is the `cause`.

Decision-makers: Ezz, on the format ("no eval defines judgments in code or memory. An eval starts from a qrels file that a judge (human or model) wrote beforehand, and that file is a JSON map query -> document -> whole-number grade (ranx's qrels JSON, the dict pytrec_eval and BEIR evaluate() take)", #7501, 2026-12-07); the zukhruf session 0271221c, on the read and write rules, from ranx's source.

ranx 0.3.21 defines the format. `Qrels.save` writes `{ query: { document: grade } }` with `orjson` and a 2-space indent (`ranx/data_structures/qrels.py:191-204`), and its default file name is `qrels.json`. `Qrels.from_file` reads it with `orjson.loads` (`:251-266`), and `Qrels.from_dict` stores each grade as an `int` (`:221-242`). pytrec_eval's `RelevanceEvaluator` and BEIR's `evaluate()` take the same dict in memory. retrieval-eval reads and writes this file (`packages/collection/src/files/qrels-json-file.ts:13-56`), with a 2-space indent and a newline at the end. It is the one copy today.

## Decision

1. `Qrels.fromJson(text)` reads ranx's qrels JSON: an object whose values are objects of whole-number grades.
2. A value of another JSON type (an array, a string, `null`) is a `TypeError`. A grade that is not a whole number is the `TypeError` of `QrelsCase` ([ranking ADR 0007](./0007-trec-files-are-read-as-trec-eval-reads-them.md), rule 4).
3. Text that is not JSON is the `SyntaxError` of `JSON.parse`, unwrapped.
4. An object with no query, or a query with no documents, is a `RangeError`, as in the TREC reader: trec_eval refuses a qrels file with no judgments (`get_qrels.c:109-117`), and a TREC file cannot hold a query with no line.
5. `qrels.toJson()` writes the same object with a 2-space indent, as ranx writes it, and a newline at the end.
6. `TestCollection.read(directory, { format: 'json' })` reads `qrels.json`, ranx's default name, in place of BEIR's `qrels/<split>.tsv`. `write` writes it the same way ([ranking ADR 0008](./0008-a-beir-folder-is-read-as-beirs-generic-data-loader-reads-it.md)).

## Considered Options

- **TREC qrels as the on-disk qrels.** Ezz ruled JSON. TREC qrels stay a format that the package reads and writes, for trec_eval.
- **JSON Lines of pairs (MTEB's Hub variant).** No evaluator takes it in memory. It stays on the map as later.
- **ranx's qrels JSON.** This option is chosen, as Ezz ruled.

## Consequences

- A pair listed twice cannot reach the reader: `JSON.parse` keeps the last of two equal keys. The TREC and BEIR readers refuse a pair listed twice; this reader cannot see one.
- The order of the queries in the file carries no meaning. JavaScript puts the keys that look like whole numbers first, so `toJson()` can write the queries in another order than the `Qrels` holds them.
- The recipe of this item writes `qrels.json` and a TREC run, reads them back and scores them with `./ranking` (Ezz's condition of 2026-12-07 in #7501).

## Confirmation

- A golden test writes `qrels.json` with `toJson()`, and ranx 0.3.21 `Qrels.from_file` reads it to the same dict.
- A test reads a file that ranx 0.3.21 `Qrels.save` wrote, and gives the same `Qrels`.
