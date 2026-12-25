// The builders csv, json, parquet, arrow and text of datasets 5.2.0 (packaged_modules/__init__.py:95-108).
const SUFFIXES = new Set([
  'csv',
  'tsv',
  'json',
  'jsonl',
  'ndjson',
  'parquet',
  'geoparquet',
  'gpq',
  'arrow',
  'txt',
]);

/** Whether a table or text builder reads the file. Any suffix of its name says so, and the case matters (data_files.py:388-393). */
export function isDataFile(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1);
  return name
    .split('.')
    .slice(1)
    .some((suffix) => SUFFIXES.has(suffix));
}

export function hasFiles(
  files: readonly string[],
): files is readonly [string, ...string[]] {
  return files.length > 0;
}
