# Code copied in this package

The Rule of Three counts places, not packages. While copies exist, a fix in one copy goes into each copy, and the commit names each file.

| Copy                  | Source                                         | What changed |
| --------------------- | ---------------------------------------------- | ------------ |
| `nth` in `src/nth.ts` | The same in `packages/search-space/src/nth.ts` | Nothing.     |

Other packages read an entry or throw under other names. Backlog #10001 lists each place and moves them to one home.
