# A BEIR folder is read as BEIR's GenericDataLoader reads it

Status: Proposed 2026-12-07 (backlog #7501), for Ezz's review.

BEIR's `GenericDataLoader` (`data_loader.py:69-73`, `:104-134`, commit 94d916a) reads `corpus.jsonl` (`_id`, `title` via `.get`, `text`), `queries.jsonl` (`_id`, `text`) and `qrels/<split>.tsv` (tab, QUOTE_MINIMAL, the header skipped by `next(reader)`, `int(score)`), and keeps only the queries that the qrels hold. memory-curator and mteb's beir-keyword read the same layout; the MTEB Hub variant keeps qrels as JSON Lines, which `@zukhruf/mteb`'s loader reads.

## Decision

`TestCollection.read(directory, { split })` reads the BEIR layout as BEIR does: string ids (numbers coerced), `title` optional, CR stripped, a whole-number grade, only the queries that the qrels hold. `write` writes the same layout with a `query-id\tcorpus-id\tscore` header.

## Considered Options

- **Also read MTEB's JSON Lines qrels now.** `@zukhruf/mteb` already reads them; kept for later on the map.
- **Require `title`, as memory-curator does.** BEIR reads it with `.get`, so a corpus without titles is valid BEIR.
- **The BEIR layout as BEIR reads it.** This option is proposed.

## Consequences

- mteb/scifact's `qrels/test.tsv` (CRLF, header, survey probe) reads correctly by rule, not by luck.
