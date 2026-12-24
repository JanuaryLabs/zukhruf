// A name selector of RFC 9535 (section 2.3.1): the step to one member of an
// object, as JSONPath text.

// member-name-shorthand (RFC 9535, section 2.5.1.1): a name that a query can
// write after "." without quotes.
const SHORTHAND =
  '[a-z_\\u{80}-\\u{D7FF}\\u{E000}-\\u{10FFFF}][\\w\\u{80}-\\u{D7FF}\\u{E000}-\\u{10FFFF}]*';
const WHOLE_SHORTHAND = new RegExp(`^${SHORTHAND}$`, 'iu');
// A Normalized Path (RFC 9535, section 2.7) escapes the control codes, the
// apostrophe and the backslash. A lone surrogate has no form in JSONPath, so
// it is escaped as \u too, for people to read.
const SURROGATE = /^\p{Cs}$/u;
const ESCAPES: ReadonlyMap<string, string> = new Map([
  ['\b', '\\b'],
  ['\f', '\\f'],
  ['\n', '\\n'],
  ['\r', '\\r'],
  ['\t', '\\t'],
  ["'", "\\'"],
  ['\\', '\\\\'],
]);

// The member-name-shorthand that starts at `at` in `text`, if one does.
export function shorthandAt(text: string, at: number): string | undefined {
  const sticky = new RegExp(SHORTHAND, 'iuy');
  sticky.lastIndex = at;
  return sticky.exec(text)?.[0];
}

// The child segment of a member: `.name` when the name is a
// member-name-shorthand, else the bracketed name selector of a Normalized
// Path, such as `['a.b']`. The text reads back as the same step, except for a
// name that holds a lone surrogate, which JSONPath cannot name.
export function nameSegment(name: string): string {
  if (WHOLE_SHORTHAND.test(name)) return `.${name}`;
  const quoted = Array.from(
    name,
    (character) =>
      ESCAPES.get(character) ??
      (character < ' ' || SURROGATE.test(character)
        ? `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`
        : character),
  );
  return `['${quoted.join('')}']`;
}
