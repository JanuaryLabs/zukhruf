# A text with no front matter is a card with no config

Status: Accepted 2026-12-25 (backlog #10632).

Decision-makers: the zukhruf session of 2026-12-25, from the source of `huggingface_hub` and `datasets`. Ezz approved the API that has it ("Go, as on paper").

Many datasets have a `README.md` with no YAML, or no `README.md` at all. `datasets` loads them: it finds the files by their names. The card that `@zukhruf/evals` had until 2026-12-25 threw for such a text, so its callers handled "no card" as a case of its own.

## Decision

`DatasetCard.parse(name, text)` gives a card with no config when the text has no front matter, and the card keeps the whole text. A missing `README.md` is `parse(name, '')`.

1. The front matter is what `REGEX_YAML_BLOCK` of `huggingface_hub` matches (`repocard.py:34`).
2. A card with no config resolves to one config, `default`, whose files the search finds ([ADR 0005](./0005-the-search-of-a-config-with-no-data-files-refuses-what-it-would-leave-out.md)). `card.configs` stays empty, so a caller that wants a written card can see that there is none.
3. Front matter that is there and is broken is a `RefusedCardError`. So is a `configs` that breaks a rule. `parse` checks every config at once, as `MetadataConfigs.from_dataset_card_data` does (`utils/metadata.py:143-164`).
4. The YAML is read as version 1.1, the version of PyYAML, so that a scalar reads as `datasets` reads it. A `config_name` that is then no text is refused, and so is a key written twice.
5. `DatasetCard.parse(name, card.toString())` equals `card`, for every card. A card with no YAML key writes its text alone, with no `---` block. When `REGEX_YAML_BLOCK` matches that text alone, the card writes the empty block `---`, `{}`, `---` first, so that the text is not read back as front matter.

## Considered Options

- **Refuse it, as evals did.** A dataset that `datasets` loads would be refused, and each caller would write the "no card" case again.
- **A second type for "no card", or `undefined`.** Upstream has one type: `DatasetCardData()` when there is no file (`load.py:425`), and empty data when there is no block (`repocard.py:103-107`).
- **An option of `resolve`.** Only one caller would pass it.
- **An empty block for every card with no key, as `huggingface_hub` writes it** (`---`, `{}`, `---`; probed). A `README.md` with no YAML would get one from a read and a write.
- **The text alone for every card with no key.** When the text after an empty block starts with a second block, the card would come back with the keys of that block.

## Consequences

- The dataset check of `@zukhruf/nx` says "names no config" in place of "is missing" and "has no YAML front matter". It holds the rule that a card must exist (#9426).
- `HfDatasetLayout` still rejects with a `RefusedDataError`: the card has no config of the name that it asks for.
- A `README.md` that is there and cannot be read is the error of the file system, never "no card".
- `REGEX_YAML_BLOCK` does not match a `---` line with another `---` line directly after it. By rule 1, such a text has no front matter, and both lines are a part of its text. The dataset generator of `@zukhruf/nx` started a new card from exactly that text. It starts from `# name\n` since it moved to this package.

## Confirmation

`parse` and `toString` are written, in [`dataset-card.ts`](../../src/dataset-card.ts). [`dataset-card.test.ts`](../../src/dataset-card.test.ts) runs the card of each of the 138 recorded folders. The mutation run of 2026-12-25 made 193 breaks of the source. The tests caught 164 of them, and all 193 after sixteen more recorded folders and four more tests.

- Recorded on 2026-12-25 from `datasets` 5.2.0, in [`datasets-5.2.0.json`](../../src/testing/datasets-5.2.0.json): with no `README.md` or no front matter, the dataset has one config, `default` (`readme-absent`, `front-matter-absent`). Broken YAML raises (`front-matter-of-broken-yaml`).
- Recorded in the same file: a block after a blank line, a block with CRLF and a block of one empty line are front matter (`front-matter-after-a-blank-line`, `-with-crlf`, `-of-one-blank-line`). Two `---` lines that follow each other are not (`front-matter-of-two-adjacent-lines`).
- Recorded for rule 4: `config-name-as-yes`, `config-name-as-a-date` and `front-matter-with-a-key-twice`, where `datasets` takes the last value.
- Probed for rule 5, with the expression in JavaScript: the text `---`, `a: 1`, `---` alone is read as front matter. After the empty block, the front matter is `{}` and the text stays whole.
- Rule 5 has a test over each combination of a list of front matters, texts, names and paths ("a card comes back from its own text, for every front matter, text, name and path here").
