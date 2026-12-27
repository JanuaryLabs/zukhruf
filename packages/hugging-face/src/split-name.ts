// _split_re (datasets/naming.py:29): no dash. Its \w is Python's: a letter or a number of any script.
const SPLIT_NAME = /^[\p{L}\p{N}_]+(?:\.[\p{L}\p{N}_]+)*$/u;

/**
 * Whether Hugging Face datasets takes the name for a split. The letters and
 * digits are those of the Unicode version of the running Node.js, so a name with
 * a character that a newer Unicode version added can pass here and fail in a
 * `datasets` that runs on an older Python.
 */
export function isSplitName(name: string): boolean {
  return SPLIT_NAME.test(name);
}
