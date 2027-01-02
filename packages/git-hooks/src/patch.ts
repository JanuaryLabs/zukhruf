// A line that a patch adds to or removes from the file at `path`. The number
// of an added line counts in the new file, that of a removed line in the old.
export interface PatchLine {
  readonly change: 'added' | 'removed';
  readonly path: string;
  readonly number: number;
  readonly text: string;
}

const HUNK =
  /^@@ -(?<from>\d+)(?:,(?<removed>\d+))? \+(?<to>\d+)(?:,(?<added>\d+))? @@/v;

// The lines of a patch that git wrote with no context lines (`--unified=0`),
// with the prefixes `a/` and `b/`. The header of a hunk gives the number of
// its lines, so a removed line "-- x", which the patch writes as "--- x", is
// not read as the header of a file. A binary file has no lines.
export function patchLines(patch: string): PatchLine[] {
  const lines: PatchLine[] = [];
  let path = '';
  let removedLeft = 0;
  let addedLeft = 0;
  let oldNumber = 0;
  let newNumber = 0;
  for (const line of patch.split('\n')) {
    if (removedLeft > 0 && line.startsWith('-')) {
      lines.push({
        change: 'removed',
        path,
        number: oldNumber++,
        text: line.slice(1),
      });
      removedLeft--;
    } else if (addedLeft > 0 && line.startsWith('+')) {
      lines.push({
        change: 'added',
        path,
        number: newNumber++,
        text: line.slice(1),
      });
      addedLeft--;
    } else if (line.startsWith('--- a/') || line.startsWith('+++ b/')) {
      // git ends a path that holds a space with a tab.
      path = line.slice('--- a/'.length).replace(/\t$/v, '');
    } else {
      const hunk = HUNK.exec(line)?.groups;
      if (hunk === undefined) continue;
      oldNumber = Number(hunk.from);
      newNumber = Number(hunk.to);
      removedLeft = Number(hunk.removed ?? 1);
      addedLeft = Number(hunk.added ?? 1);
    }
  }
  return lines;
}
