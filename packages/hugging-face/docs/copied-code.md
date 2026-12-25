# Code copied in this package

A fix in one copy goes into each copy, and the commit names each file.

**The path rule of a file system (source code).**

- Places: `isValidName` of `packages/fs/src/valid-name.ts` (source, #10865) and `isInside` of `packages/hugging-face/src/dataset-card.ts` (copy, #10632).
- Same: a path is relative, with `/` between its folders and no empty, `.` or `..` part, as `fs.ValidPath` of Go says. So a path that the copy takes stays inside the folder of the dataset.
- Changed: on Windows the source also refuses a `\` or a `:`, since it opens the name on the disk. The copy takes them on each system: a card reads the same everywhere, and `card.resolve` reads no disk. Neither function throws. The callers of the copy throw a `RefusedCardError` for a path of a card and a `TypeError` for a path given to `resolve`.
- Why it stays: `@zukhruf/fs` does not export the rule. Its `DirFileSystem` checks a name only when it opens or lists it.
- A fix to the rule is made in both, and the commit names both files. A third place asks `@zukhruf/fs` to export the rule.
