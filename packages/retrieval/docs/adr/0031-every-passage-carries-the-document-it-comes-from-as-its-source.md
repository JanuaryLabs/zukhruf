# Every passage carries the document it comes from, as its source

Status: Accepted 2026-12-11 (backlog #7924).

Decision-makers: Ezz, who on 2026-12-11 (retrieval-eval session retrieval-eval-bf, #7892) chose that the base `Passage` gets the document it comes from, over narrowing retrieval-eval's System contract to `StoredPassage`.

[ADR 0015](./0015-a-passage-is-typed-by-its-metadata-and-only-a-stored-passage-has-source-seq-start-and-end.md) put `source` on `StoredPassage` only: a live source, such as a web search, has no row to point back to. retrieval-eval ranks documents, not passages. Its Runner keeps the best passage of each document (MaxP) and writes the document into a run file, so it must know the document of each passage. Its System contract names the base `Passage`, which had no `source`, so the Runner wrote `passage.id` as the document id. ELT's Vectorizer names its passages `<key>:<n>` and gives the document as `StoredPassage.source`, so an id is not a document there. A live source has a document too: a web result is a page, with its own id or URL.

LlamaIndex puts the document on every node, not only on `TextNode`: `BaseNode.relationships[NodeRelationship.SOURCE]` is "the source document", and `ref_doc_id` reads its node id. There it is optional; here it is required, because every retriever knows the document of what it gives.

## Decision

`Passage<M> = { id, text, source, metadata: M }`, where `source` is the key of the document that the passage comes from, and `StoredPassage<M> = Passage<M> & { seq, start, end }`.

- `source` is required. An engine retriever and a passage store give the key of the row or file, as before. A live source gives the id it names a document by, such as a page id or a URL; when a result is a whole document, its source is its id.
- `seq`, `start` and `end` stay on `StoredPassage` only: they are coordinates in a stored source, which a live source does not have (ADR 0015 stays true for them).
- `Collapse` collapses by `'source'` when it is given no field, for every passage type, since every passage has a source. A Collapse with no type argument is still one of `StoredPassage`.
- A filter names `source` on every passage type, since `FilterFields<P>` takes the stored fields that `P` has.

## Considered Options

- **Narrow retrieval-eval's System contract to `StoredPassage`.** It lost: a system over a live source could then not be evaluated, and the contract would ask for `seq`, `start` and `end` that the evaluation never reads.
- **An optional `source`, as LlamaIndex's `ref_doc_id`.** It lost: every retriever knows its document, and an optional field would make every consumer guess a fallback, such as the passage id.
- **The document as a metadata key.** It lost: metadata is the host's own fields, typed by `M`, and the document is a field of the package's own domain that composites, filters and `Collapse` read.

## Consequences

- A host retriever that builds a base `Passage` adds `source`: the id of its document. A web search gives the page id or URL.
- `new Collapse<Passage<M>>()` compiles and collapses by source. `new Collapse({ field: 'source' })` over a live passage type compiles.
- retrieval-eval's Runner reads `passage.source` and keeps each document's best passage.
- Each consumer of the package adds `source` where it builds a `Passage`: elt, mteb, retrieval-eval, agent-backlog and agent-plugin import it.

## Confirmation

- `src/passage.ts` types the decision; `npx nx run retrieval:typecheck` compiles every passage the package and its tests build with a `source`.
- `type-tests/published-types.ts`, compiled against the built `dist` by `src/published-types.test.ts`: `liveDefault` (`new Collapse<Passage<Label>>()`) and `liveSource` (`new Collapse<Passage<Label>>({ field: 'source' })`) compile; `liveNoSource` (`new Collapse()` over a live retriever) still gives TS2322, because the Collapse is one of `StoredPassage`.
- LlamaIndex, `llama-index-core/llama_index/core/schema.py` on main (read 2026-12-11): `NodeRelationship.SOURCE` "The node is the source document" (lines 207-220), `BaseNode.source_node` (lines 391-399) and `BaseNode.ref_doc_id` (lines 451-456).
