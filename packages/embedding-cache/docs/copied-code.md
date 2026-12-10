# Code copied in this package

The Rule of Three counts places, not packages. Code that a second place needs is copied, and it is extracted only when a third place needs it. While copies exist, a fix in one copy goes into each copy, and the commit names each file.

## Test helpers in two places

**`model`, the mock embedding model that gives the vector the test names for each text.**

- Places: `src/sqlite.test.ts` and `src/sqlserver.test.ts`.
- Same: the code. A text that the test names no vector for throws.
