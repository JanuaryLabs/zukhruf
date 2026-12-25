/** The first line where the generated file is not what the sources give, with the command that writes it again. undefined: the two texts are the same. */
export function drift(written: string, generated: string): string | undefined {
  if (written === generated) return undefined;
  const lines = written.split('\n');
  const expected = generated.split('\n');
  const changed = lines.findIndex((text, index) => text !== expected[index]);
  return `line ${(changed === -1 ? lines.length : changed) + 1}; run npx nx run systemd:directives`;
}

/** The functions that take the file for the process that starts a service, and write no text there as it is: numbers, words, a text that src/shared/serialize.c escapes, or the name of a user that systemd made. */
const HARMLESS_WRITERS =
  /^(?:assert|cgroup_context_dump_socket_bind_item|deserialize_read_line|dynamic_user_serialize_one|exec_\w+|fprintf|fputc|serialize_(?:bool|bool_elide|fd|fd_many|image_policy|item_base64mem|item_escaped|item_hexmem|item_tristate|std_out_err|strv|usec))$/;
/** The functions whose text has no newline: they escape one, or make the text from numbers and words. */
const HARMLESS_TEXTS =
  /^(?:base64mem|cescape|cpu_set_to_range_string|IN_ADDR_PREFIX_TO_STRING|rlimit_format|sched_policy_to_string_alloc|serialize_mount_options|shell_escape|xescape|yes_no|\w+_to_string)$/;
const LITERAL = String.raw`"(?:\\.|[^"\\])*"`;

/**
 * The items that src/core/execute-serialize.c of systemd writes for the process that starts a
 * service, with a text of the unit that nothing escapes. It follows each text to the function
 * that made it, and throws for a function or a line that it does not know.
 */
export function rawItems(source: string): Set<string> {
  const code = source.replaceAll(/\/\*[\s\S]*?\*\//g, '');
  const items = new Set<string>();
  for (const { 0: call, 1: name = '', index } of code.matchAll(/\b(\w+)\(/g)) {
    const args = callArguments(code, index + call.length);
    if (!args.includes('f') || HARMLESS_WRITERS.test(name)) continue;
    const before = code.slice(
      Math.max(0, code.lastIndexOf('\n}\n', index)),
      index,
    );
    if (writtenTexts(name, args).some((text) => isRaw(text, before)))
      for (const item of itemNames(args[1] ?? '', before)) items.add(item);
  }
  return items;
}

function unreadable(what: string): Error {
  return new Error(
    `src/core/execute-serialize.c has what scripts/drift.ts cannot read: ${what}`,
  );
}

/** The expressions of C that a call writes as a text. */
function writtenTexts(
  writer: string,
  [, , text = '', ...values]: readonly string[],
): readonly string[] {
  if (writer === 'serialize_item' || writer === 'serialize_string_set')
    return [text];
  if (writer === 'serialize_item_format') return formattedTexts(text, values);
  throw unreadable(`${writer}()`);
}

/** The values that a format of C writes as a text. */
function formattedTexts(
  format: string,
  values: readonly string[],
): readonly string[] {
  // `"%" PRIu64` and `USEC_FMT` are numbers.
  const conversions = Array.from(
    format
      .replaceAll(/\bPRI\w+/g, '"d"')
      .replaceAll(/\b\w+_FMT\b/g, '"%d"')
      .replaceAll(/\\"|"\s*"|"/g, '')
      .matchAll(/%[\d.]*[lz]*([a-z])/g),
    ([, letter]) => letter,
  );
  if (
    conversions.length !== values.length ||
    !/^[diosux]*$/.test(conversions.join(''))
  )
    throw unreadable(`the format ${format}`);
  return values.filter((_, index) => conversions[index] === 's');
}

/** Whether nothing escapes the text of an expression, with the code of its function `before` it. */
function isRaw(expression: string, before: string): boolean {
  if (new RegExp(`^(?:${LITERAL}|NULL)$`).test(expression)) return false;
  const [, yes, no] = /^[^?]+\?([^:]+):(.+)$/.exec(expression) ?? [];
  if (yes !== undefined && no !== undefined)
    return isRaw(yes.trim(), before) || isRaw(no.trim(), before);
  const name = /^(\w+)\(.*\)$/.exec(expression)?.[1];
  if (name === 'strempty')
    return isRaw(expression.slice('strempty('.length, -1).trim(), before);
  if (name !== undefined) {
    if (HARMLESS_TEXTS.test(name)) return false;
    throw unreadable(`a text of ${name}()`);
  }
  // The member of a struct is a text of the unit.
  if (!/^\w+$/.test(expression)) return true;
  const texts = [
    ...assignments(expression, before).flatMap(
      (text) => joinedTexts(text) ?? [text],
    ),
    ...filledTexts(expression, before),
  ];
  // So is a variable that only a loop sets.
  return texts.length === 0 || texts.some((text) => isRaw(text, before));
}

/** The expressions that the code gives a variable with `=`. */
function assignments(variable: string, before: string): readonly string[] {
  return Array.from(
    scope(variable, before).matchAll(
      new RegExp(String.raw`[^\w.>]${variable} = ([^;]+);`, 'g'),
    ),
    ([, text = '']) => text.replaceAll(/\s+/g, ' '),
  );
}

/** The parts of a text that `strjoin()` makes. */
function joinedTexts(expression: string): readonly string[] | undefined {
  const call = /^strjoina?\(/.exec(expression);
  return call === null ? undefined : callArguments(expression, call[0].length);
}

/** The texts of the calls that take the address of a variable. */
function filledTexts(variable: string, before: string): readonly string[] {
  const code = scope(variable, before);
  return Array.from(
    code.matchAll(/\b(\w+)\(/g),
    ({ 0: call, 1: name = '', index }) => {
      const args = callArguments(code, index + call.length);
      if (!args.includes(`&${variable}`)) return [];
      const [, text = '', ...values] = args;
      if (name === 'strextend') return [text, ...values];
      return name === 'asprintf'
        ? ['""', ...formattedTexts(text, values)]
        : [`${name}()`];
    },
  ).flat();
}

/** The code after the declaration of a variable: a block before it can have one of the same name. */
function scope(variable: string, before: string): string {
  const declaration = [
    ...before.matchAll(
      new RegExp(String.raw`\*${variable}(?: = NULL)?[,;]`, 'g'),
    ),
  ].at(-1);
  if (declaration === undefined)
    throw unreadable(`${variable} with no declaration`);
  return before.slice(declaration.index + declaration[0].length);
}

/** The names of the items of a call, with a `*` for a part that comes from a table. */
function itemNames(expression: string, before: string): readonly string[] {
  const names = expression.includes('"')
    ? literals(expression)
    : assignments(expression, before).flatMap((text) => {
        const parts = joinedTexts(text);
        return parts === undefined
          ? []
          : [parts.map((part) => literals(part).join('') || '*').join('')];
      });
  if (names.length === 0) throw unreadable(`the item ${expression}`);
  return names;
}

function literals(expression: string): string[] {
  return Array.from(expression.matchAll(new RegExp(LITERAL, 'g')), ([text]) =>
    text.slice(1, -1),
  );
}

/** The arguments of a call, from the character after its `(`. */
function callArguments(code: string, start: number): readonly string[] {
  const args: string[] = [];
  let depth = 0;
  let from = start;
  for (const { 0: sign, index } of code
    .slice(start)
    .matchAll(
      new RegExp(String.raw`${LITERAL}|'(?:\\.|[^'\\])*'|[(),]`, 'g'),
    )) {
    if (sign === '(') depth += 1;
    else if (sign === ')' && depth > 0) depth -= 1;
    else if (depth === 0 && (sign === ',' || sign === ')')) {
      const text = code.slice(from, start + index);
      args.push(text.replaceAll(/\s+/g, ' ').trim());
      from = start + index + 1;
      if (sign === ')') return args;
    }
  }
  throw unreadable('a call with no end');
}
