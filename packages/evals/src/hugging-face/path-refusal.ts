import { RefusedDataError } from '../refused-data-error.ts';

/**
 * Why a path of a split names no file of the card's folder, or `undefined`: a
 * `FileSystem` of `@zukhruf/fs` opens and lists only a name that is valid as
 * Go's `fs.ValidPath`, and throws a `TypeError` for any other. `DatasetCard`
 * gives such a path, since datasets reads it; the package does not export this
 * check, which each reader of a folder makes.
 */
export function pathRefusal(
  card: string,
  {
    config,
    split,
    path,
  }: { readonly config: string; readonly split: string; readonly path: string },
): RefusedDataError | undefined {
  if (!path.split('/').some((part) => ['', '.', '..'].includes(part)))
    return undefined;
  return new RefusedDataError(
    `The split "${split}" of the config "${config}" names "${path}": a path is relative to the folder of ${card}, with no empty, "." or ".." part`,
  );
}
