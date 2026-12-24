# Code copied into this package

This repository follows the Rule of Three, and it counts places. A second place copies the code, and this note records the copy. While both copies exist, put each fix into both copies, and name both files in the commit. A third place that needs the code is the time to extract it.

| Copy                                             | Source                                                                     | What changed                                                                                                                                                              | Backlog                      |
| ------------------------------------------------ | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| The tail check of `query` in `src/federation.ts` | `NO_STATEMENT` in `packages/schema-drift/src/sqlite/sqlite-declaration.ts` | Nothing. The pattern is the same in both, by the rules of SQLite's tokenizer (`tokenize.c`), as prepare of a text with no statement differs between Node and Bun (#9909). | — (extract at a third place) |

The check reads the text after the first statement, and says whether that text holds a statement. `@zukhruf/sqlite-federation` and `@zukhruf/schema-drift` are used without each other, so neither package imports the other.
