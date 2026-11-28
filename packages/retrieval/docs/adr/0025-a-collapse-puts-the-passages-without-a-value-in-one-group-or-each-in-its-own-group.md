# A collapse puts the passages without a value in one group, or each in its own group

Status: Accepted 2026-11-28 (backlog #6399).

Decision-makers: the zukhruf subagent of the Meddit session that built #6399, from the sources below. Ezz approved filing the gap on 2026-11-28 ("file it").

`Collapse` keeps the first `size` passages of each value of its field. The amendment of 2026-11-23 of [ADR 0008](./0008-a-search-is-composed-of-retrievers-that-wrap-retrievers-and-a-list-of-postprocessors.md) put the passages without a value (absent or null) in one group. A list fused from sources where only some passages carry the field then loses the others: Meddit's live check of PMC (meddit #5387, 5b0440b) gave one paper 4 of 10 fused places under one DOI, and a `Collapse({ field: 'metadata.doi' })` over that list would keep one FDA label section of all, since label sections and older PubMed records have no DOI. Not a bug: `Collapse` does what its doc says. The option was missing.

## Decision

`Collapse` takes `nullPolicy?: 'collapse' | 'expand'`. `'collapse'`, the default, puts the passages without a value in one group, of which `size` passages stay, as before. `'expand'` makes each passage without a value its own group, so each stays, in the order of the list. The name and the values are Solr's. Solr's third value, `ignore`, is not offered.

## Considered Options

- **No option: one group always.** It fails the zero-consumer test the other way: any collapse over a list that merges sources where only some passages carry the key needs the passages without it kept. Vespa keeps them by default, and Solr offers it.
- **All three of Solr's values.** `ignore` removes the passages without a value. Lucene offers it too (`ignoreDocsWithoutGroupField`), but Elasticsearch and OpenSearch do not pass it, and no consumer asks for it. A filter on the field before the collapse removes them as well. Adding `'ignore'` later adds a value to the union and breaks no caller.
- **A boolean, as Lucene's `ignoreDocsWithoutGroupField`.** A boolean names one of two policies and leaves no room for a third. Solr is the one leader that names the choice as an option with values.
- **`'expand'` as the default, as Vespa does.** It changes the result of every caller that collapses by a field that some passages lack. Elasticsearch and OpenSearch, the engines the package follows for `collapse` (ADR 0008), put them in one group.

## Consequences

A caller that collapses a fused list by a key that some sources lack, such as a DOI, passes `nullPolicy: 'expand'`. No caller changes: the default is the behavior of before. `postprocess` reads the policy only for a passage without a value; the passages with a value are kept as before.

## Confirmation

- Tests: `src/collapse.test.ts`, "with nullPolicy expand each passage without a value for the field, absent or null, is its own group, as the nullPolicy=expand of Solr" and "with nullPolicy collapse the passages without a value are one group of size passages". `type-tests/published-types.ts`: `nullPolicy: 'ignore'` fails with TS2322.
- Solr: `nullPolicy`, default `ignore`, values `ignore` ("removes documents with a null value in the collapse field"), `expand` ("treats each document with a null value in the collapse field as a separate group") and `collapse` ("collapses all documents with a null value into a single group") ([collapse and expand results](https://solr.apache.org/guide/solr/latest/query-guide/collapse-and-expand-results.html), read 2026-11-28).
- Elasticsearch: its [collapse page](https://www.elastic.co/docs/reference/elasticsearch/rest-apis/collapse-search-results) does not say what happens to a hit without a value. Its source does: `GroupingDocValuesSelector` gives `null` for a document without a value (`currentValue`, lines 75 and 163-164), and `SinglePassGroupingCollector.collect` keys the group by that value, with the comment "should we add option to mean 'ignore docs that don't have the group field' (instead of stuffing them under null group)?" (lines 311-319), at elastic/elasticsearch 4c2ca9ea6e3ed7d649327d94297960dd3d60b594, `server/src/main/java/org/elasticsearch/lucene/grouping/`.
- OpenSearch: `CollapsingDocValuesSource.currentValue` gives `null` without a value (lines 94 and 186-187), and `CollapsingTopDocsCollector` extends Lucene's `FirstPassGroupingCollector` with the three-argument constructor, so `ignoreDocsWithoutGroupField` is false and they are one null group, at opensearch-project/OpenSearch 85b047e3f0dabd9cfbb2b467fcf4b2941ce77ce0, `server/src/main/java/org/apache/lucene/search/grouping/`.
- Lucene: `FirstPassGroupingCollector(groupSelector, groupSort, topNGroups, ignoreDocsWithoutGroupField)`, "if true, ignore documents that don't have the group field instead of putting them in a null group" (lines 87-88, 224), at apache/lucene 9e9140c43b08783e8d5f689c3cfd56e915819b06.
- Vespa: `FieldCollapsingSearcher` skips a field without a value (`if (collapseId == null) continue;`, line 176), so a hit without a value is never collapsed: each is its own group, at vespa-engine/vespa 89ca4f91d86d8a7796a2e600bbcd82823acfc769, `container-search/src/main/java/com/yahoo/prelude/searcher/FieldCollapsingSearcher.java`. Its [query API](https://docs.vespa.ai/en/reference/api/query.html) has no option for it.
