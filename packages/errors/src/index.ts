export type AnyErrorClass = abstract new (...args: never[]) => Error;
export type ErrorNameOf<C extends AnyErrorClass> = InstanceType<C>['name'];
/** One literal name: not string, not a union. */
export type IsOneLiteral<N extends string, U = N> = string extends N
  ? false
  : N extends unknown
    ? [U] extends [N]
      ? true
      : false
    : never;
/** The text that the compiler shows for a class whose constructor has the parameters of `Error`, `AggregateError` or `SuppressedError`, and `unknown` for any other (ADR 0008). */
export type WritesItsMessage<C extends AnyErrorClass> =
  ConstructorParameters<C> extends Extract<
    | ConstructorParameters<ErrorConstructor | AggregateErrorConstructor>
    // Not SuppressedErrorConstructor: its `any` would also match (host: string, port: number, note?: string).
    | [error: unknown, suppressed: unknown, message?: string | undefined],
    ConstructorParameters<C>
  >
    ? 'This constructor has the parameters of a native error: write one that takes the facts and writes the message. If it does so already, make its optional string required, as in (path: string | undefined)'
    : unknown;
export type ConcreteClass = new (...args: never[]) => unknown;

/** The mark of an operational error, on the prototype of its class (ADR 0006). */
const operational = Symbol.for('@zukhruf/errors/operational');

/**
 * The errors of one package. Keys are '<package>/<name>' (ADR 0002). A
 * package declares one scope with its npm name, and does not export it.
 */
export class ErrorScope<const P extends `@${string}/${string}`> {
  readonly #package: P;

  constructor(pkg: P) {
    this.#package = pkg;
  }

  /**
   * Brands a leaf: a concrete class with one literal `name`, which is its key.
   * Makes `instanceof errorClass` recognize an error of any copy of the
   * package, and an error rebuilt without its constructor.
   */
  brand<const C extends AnyErrorClass>(
    errorClass: C &
      (C extends ConcreteClass ? unknown : never) &
      (IsOneLiteral<ErrorNameOf<C>> extends true ? unknown : never) &
      WritesItsMessage<C>,
    name: NoInfer<ErrorNameOf<C>>,
  ): void {
    this.#brand(errorClass, name);
  }

  /**
   * Brands a leaf as `brand` does, and marks it as operational: the program is
   * right, and a person can fix what stopped it (no key, no file, a refused
   * call). `report` gives the message of such an error, so the message must
   * hold no secret.
   */
  brandOperational<const C extends AnyErrorClass>(
    errorClass: C &
      (C extends ConcreteClass ? unknown : never) &
      (IsOneLiteral<ErrorNameOf<C>> extends true ? unknown : never) &
      WritesItsMessage<C>,
    name: NoInfer<ErrorNameOf<C>>,
  ): void {
    this.#brand(errorClass, name);
    Object.defineProperty(errorClass.prototype, operational, { value: true });
  }

  /**
   * Brands a family: an abstract class whose `name` is the union of its
   * leaves' names. Its key is `name`, which is none of its leaves' names.
   */
  brandFamily<const C extends AnyErrorClass, const K extends string>(
    familyClass: C &
      (C extends ConcreteClass ? never : unknown) &
      (string extends ErrorNameOf<C> ? never : unknown),
    name: K & (K extends ErrorNameOf<C> ? never : unknown),
  ): void {
    this.#brand(familyClass, name);
  }

  // The key is on the prototype, so an error rebuilt without its constructor
  // carries it (ADR 0001); the check holds only for a real error (ADR 0004).
  // A subclass that is not branded inherits this Symbol.hasInstance, and for it
  // the check is the prototype chain, as Temporal's. The scope keeps no names:
  // a module evaluated again ('?copy', hot reload) brands a new class with the
  // same key, which is legal; two classes with one name are a lint error
  // (zukhruf/unique-error-name, ADR 0002).
  #brand(errorClass: AnyErrorClass, name: string): void {
    const marker = Symbol.for(`${this.#package}/${name}`);
    Object.defineProperty(errorClass.prototype, marker, { value: true });
    Object.defineProperty(errorClass, Symbol.hasInstance, {
      value(this: AnyErrorClass, value: unknown): boolean {
        if (this !== errorClass) {
          return Function.prototype[Symbol.hasInstance].call(this, value);
        }
        return Error.isError(value) && Reflect.get(value, marker) === true;
      },
    });
  }
}

/** How many characters of a text `quote` keeps. The limit of Node's ERR_INVALID_ARG_VALUE (ADR 0007). */
const maxQuotedCharacters = 128;

/**
 * Quotes a caller's text, such as a key or a name, for the message of an error.
 * A text of more than 128 characters keeps its first 128, and `...` after the
 * closing quote says that it is cut. The error keeps the whole text on a property.
 */
export function quote(text: string): string {
  // Cut, then quoted: no escape is split, and JSON.stringify gets no huge text.
  return text.length <= maxQuotedCharacters
    ? JSON.stringify(text)
    : `${JSON.stringify(text.slice(0, maxQuotedCharacters))}...`;
}

/**
 * A place right after a code that ends in a letter or a digit, so a secret can
 * start there: a colour code (from its bracket on, as the ESC before it can be
 * raw or escaped), an escaped control character, or a percent code.
 */
const afterCode =
  /(?<=\[[\d;]*m|\\[bfnrtv]|\\x\p{AHex}{2}|\\u\p{AHex}{4}|%\p{AHex}{2})/u
    .source;

/**
 * The shapes of a secret, after LiteLLM's `secret_redaction.py` (ADR 0006,
 * docs/copied-code.md). The first two find a secret of any shape by the label
 * before it, which stays. A long run of letters and digits with no label is no
 * shape here: in a stack text it is most often a hash or a name.
 */
const secretShapes: readonly RegExp[] = [
  new RegExp(
    String.raw`(?<=(?:(?<![a-z0-9])|${afterCode})api[ _-]?key['"]? ?[:=] ?['"]?)(?=[\w.~+/-]*\d)[\w.~+/-]{8,}(?![\w*])`,
    'iu',
  ),
  /(?<=[?&](?:api[_-]?key|key|access_token|token|sig)=)[^\s&'"]+/iu,
  new RegExp(
    String.raw`(?<=(?:\b|${afterCode})Bearer )(?=[\w.~+/-]*\d|[\w.~+/-]{20})[\w.~+/-]{10,}=*`,
    'iu',
  ),
  new RegExp(
    String.raw`(?:(?<![A-Za-z0-9])|${afterCode})(?:sk[-_]|csk-|gsk_|xai-|hf_|dapi|AIza|AQ\.|vck_|pplx-|nvapi-|r8_|fw_|pa-)[\w-]{16,}`,
    'u',
  ),
  new RegExp(
    String.raw`(?:(?<![A-Za-z0-9])|${afterCode})ya29\.[\w.~+/-]{20,}`,
    'u',
  ),
  new RegExp(String.raw`(?:\b|${afterCode})(?:AKIA|ASIA)[0-9A-Z]{16}\b`, 'u'),
  new RegExp(
    String.raw`(?:(?<![\w-])|${afterCode})eyJ[\w-]{10,}\.[\w-]+\.[\w-]*`,
    'u',
  ),
];

/** One pattern, so one pass gives the place of each secret. Each shape keeps its own case rule. */
const anySecret = new RegExp(
  secretShapes
    .map(({ source, ignoreCase }) => (ignoreCase ? `(?i:${source})` : source))
    .join('|'),
  'gu',
);

const redaction = '[redacted]';

/**
 * Replaces each secret of a known shape, such as an API key, by `[redacted]`.
 * A secret of any other shape stays. Redact a text before you cut it: a part of
 * a secret has no known shape.
 */
export function redactSecrets(text: string): string {
  return text.replace(anySecret, redaction);
}

/** What a host may print of a thrown value. */
export type ErrorReport =
  | { readonly kind: 'operational'; readonly message: string }
  | { readonly kind: 'unexpected'; readonly stack: string };

// The limits of one text of `report`, each from a leader (ADR 0006).
/** How many errors print. `maxArrayLength` of Node's `util.inspect`. */
const maxErrors = 100;
/** How many links below the thrown error print. `max_group_depth` of Python's `traceback`. */
const maxDepth = 10;
/** How many characters of one error print. `maxStringLength` of Node's `util.inspect`. */
const maxCharacters = 10_000;
/** How many characters of an error's first line name it in a back-reference. */
const maxNameCharacters = 80;

/**
 * Turns any thrown value into what a host may print, and never throws.
 * `operational`: the messages from the outside in, down to the first error of a
 * class that `brandOperational` marked. `unexpected`: the stack text of the
 * error and of each error below it. No other field of an error is in either. A
 * cause or a member that is no error gives its type only; a primitive that is
 * itself thrown gives its text. A secret of a known shape prints as
 * `[redacted]`, as `redactSecrets` gives it. The text is bounded: at most 100
 * errors print, to 10 links down and 10000 characters of one error, and it says
 * how much it left out. The limits do not change the kind.
 */
export function report(error: unknown): ErrorReport {
  if (!isError(error)) {
    return { kind: 'unexpected', stack: `Thrown: ${cut(thrownText(error))}` };
  }
  const deadEnds = findDeadEnds(error);
  return deadEnds.errors.size === 0 && deadEnds.groups.size === 0
    ? { kind: 'operational', message: print(error, messages, deadEnds) }
    : { kind: 'unexpected', stack: print(error, stacks, deadEnds) };
}

/** A value that an error leads to. */
interface Link {
  readonly by: 'cause' | 'member';
  readonly value: unknown;
}

/** The links that decide. A marked error has none; any other has at least one. */
function* decidingLinks(error: Error): Generator<Link> {
  if (read(error, operational) === true) return;
  const members = readMembers(error);
  if (!members) {
    yield { by: 'cause', value: ownValue(error, 'cause') };
    return;
  }
  let empty = true;
  for (const link of memberLinks(members)) {
    empty = false;
    yield link;
  }
  // As for an error with no cause: nothing is below it.
  if (empty) yield { by: 'cause', value: undefined };
}

/** Every link: the members, then the cause. */
function* allLinks(error: Error): Generator<Link> {
  const members = readMembers(error);
  if (members) yield* memberLinks(members);
  else yield* foreignMemberLinks(error);
  const cause = ownValue(error, 'cause');
  if (cause !== undefined) yield { by: 'cause', value: cause };
}

/**
 * The errors in the `errors` array of an error that is no AggregateError here,
 * such as an AggregateError of another realm. They print and do not decide.
 * The array of such a class can hold anything, so no other value of it prints.
 */
function* foreignMemberLinks(error: Error): Generator<Link> {
  for (const link of memberLinks(readErrors(error))) {
    if (isError(link.value)) yield link;
  }
}

function* memberLinks(members: readonly unknown[]): Generator<Link> {
  const length = read(members, 'length');
  if (typeof length !== 'number') return;
  for (let index = 0; index < length; index += 1) {
    yield { by: 'member', value: read(members, index) };
  }
}

/** Where the paths of deciding links end with no mark: why a graph is unexpected. */
interface DeadEnds {
  /** Errors with nothing below them, with no readable message, or that close a cycle. */
  readonly errors: ReadonlySet<Error>;
  /** Errors with a member that is no error: each such member is a dead end. */
  readonly groups: ReadonlySet<Error>;
}

/**
 * Decides: the thrown error is operational when no path of deciding links is a
 * dead end, so when each one ends at a marked error. Knows nothing of what
 * prints.
 */
function findDeadEnds(thrown: Error): DeadEnds {
  const errors = new Set<Error>();
  const groups = new Set<Error>();
  const states = new Map<Error, 'open' | 'done'>();
  const path: { readonly error: Error; readonly links: Iterator<Link> }[] = [];
  const enter = (error: Error) => {
    if (typeof read(error, 'message') !== 'string') errors.add(error);
    states.set(error, 'open');
    path.push({ error, links: decidingLinks(error) });
  };
  enter(thrown);
  for (let last = path.at(-1); last; last = path.at(-1)) {
    const step = last.links.next();
    if (step.done === true) {
      states.set(last.error, 'done');
      path.pop();
      continue;
    }
    const { by, value } = step.value;
    if (!isError(value)) {
      (by === 'member' ? groups : errors).add(last.error);
      continue;
    }
    const state = states.get(value);
    if (state === undefined) enter(value);
    else if (state === 'open') errors.add(last.error);
  }
  return { errors, groups };
}

/** One of the two texts of `report`: what an error gives to it, and what joins the errors. */
interface View {
  /** Is cut: `Page` joins the texts as they are. */
  readonly text: (error: Error) => string;
  /** True for an error with an empty text. Does not build the text, which costs for a stack. */
  readonly isSilent: (error: Error) => boolean;
  readonly links: (error: Error) => Iterator<Link>;
  /** True for an error whose text is its own back-reference. */
  readonly repeats: (error: Error) => boolean;
  readonly beforeMember: string;
  readonly beforeCause: string;
  /** How many places stay free for gaps: with dead ends, one gap ends at a dead end and one at the last error. */
  readonly gaps: 1 | 2;
}

const messages: View = {
  text: (error) => cut(messageText(error)),
  isSilent: (error) => messageText(error) === '',
  links: decidingLinks,
  repeats: (error) => read(error, operational) === true,
  beforeMember: '\n',
  beforeCause: ': ',
  gaps: 1,
};

const stacks: View = {
  text: stackText,
  isSilent: () => false,
  links: allLinks,
  repeats: () => false,
  beforeMember: '\nCaused by: ',
  beforeCause: '\nCaused by: ',
  gaps: 2,
};

/** The first error with a text, at or below an error: a back-reference names it. */
interface First {
  error?: Error;
}

/**
 * The text of an error graph, depth first. The links of each error are read
 * once, so the work is linear for any graph: cycles, shared errors, any depth.
 * An error with an empty text prints nothing and is no level of its own.
 */
function print(thrown: Error, view: View, deadEnds: DeadEnds): string {
  const page = new Page(view);
  const seen = new Map<Error, First>();
  const path: Level[] = [
    {
      links: [{ by: 'cause', value: thrown } as const].values(),
      depth: 0,
      beforeCause: view.beforeCause,
    },
  ];
  for (let parent = path.at(-1); parent; parent = path.at(-1)) {
    const step = parent.links.next();
    if (step.done === true) {
      path.pop();
      continue;
    }
    const { by, value } = step.value;
    const { depth, error: holder } = parent;
    const separator = by === 'cause' ? parent.beforeCause : view.beforeMember;
    if (!isError(value)) {
      const deadEnd =
        by === 'member' && holder !== undefined && deadEnds.groups.has(holder);
      page.add(depth, { separator, deadEnd, text: () => typeText(value) });
      continue;
    }
    const known = seen.get(value);
    if (known) {
      const { error } = known;
      if (error) {
        nameSilent(path, error);
        const text = view.repeats(value)
          ? () => view.text(value)
          : (printed: ReadonlySet<Error>) =>
              backReference(view.text(error), printed.has(error));
        page.addBackReference(depth, { separator, text });
      }
      continue;
    }
    const silent = view.isSilent(value);
    const first: First = silent ? {} : { error: value };
    seen.set(value, first);
    if (!silent) {
      nameSilent(path, value);
      page.add(depth, {
        separator,
        error: value,
        deadEnd: deadEnds.errors.has(value),
        text: () => view.text(value),
      });
    }
    path.push({
      error: value,
      links: view.links(value),
      depth: silent ? depth : depth + 1,
      beforeCause: silent ? separator : view.beforeCause,
      silent: silent ? first : undefined,
    });
  }
  return page.render();
}

/** One error of the path that the print pass is on. The first level holds the thrown error. */
interface Level {
  readonly error?: Error;
  readonly links: Iterator<Link>;
  readonly depth: number;
  readonly beforeCause: string;
  /** Of an error with an empty text only. */
  readonly silent?: First | undefined;
}

/**
 * Names the errors with an empty text at the end of the path by the first text
 * below them. Those above one that has a name have one too, so each is visited
 * once.
 */
function nameSilent(path: readonly Level[], error: Error): void {
  for (let index = path.length - 1; index >= 0; index -= 1) {
    const silent = path[index]?.silent;
    if (!silent || silent.error) return;
    silent.error = error;
  }
}

/** What prints at one place. */
interface Line {
  readonly separator: string;
  /** The error whose first mention this is; absent for any other line. */
  readonly error?: Error;
  /** Is called only for a line that prints, with the errors that print. */
  readonly text: (printed: ReadonlySet<Error>) => string;
}

/** The first mention of an error, or of a value that is no error. */
interface Mention extends Line {
  /** True for a value that makes the graph unexpected. */
  readonly deadEnd: boolean;
}

/**
 * A run of errors that the limits leave out. Its last one prints: a dead end,
 * or the innermost cause, which is most often the reason.
 */
class Gap {
  #leftOut = 0;
  #unexpected = 0;
  #last: Mention;

  constructor(first: Mention) {
    this.#last = first;
  }

  get last(): Mention {
    return this.#last;
  }

  add(mention: Mention): void {
    this.#leftOut += 1;
    if (this.#last.deadEnd) this.#unexpected += 1;
    this.#last = mention;
  }

  /** What prints before the last one; undefined when nothing is left out. */
  get note(): string | undefined {
    if (this.#leftOut === 0) return undefined;
    const note = `\n... ${this.#leftOut} more left out`;
    return this.#unexpected === 0
      ? note
      : `${note}, ${this.#unexpected} of them unexpected`;
  }
}

/**
 * The lines of a text, at most `maxErrors`: a gap counts for the one error that
 * it prints. While a place is free, a gap ends at a dead end and a new one
 * starts after it. So at least one dead end prints: the first one that the
 * limits reach always finds a place, as `View.gaps` keeps it.
 */
class Page {
  readonly #view: View;
  readonly #lines: (Line | Gap)[] = [];

  constructor(view: View) {
    this.#view = view;
  }

  add(depth: number, mention: Mention): void {
    const last = this.#lines.at(-1);
    if (this.#hasRoom(depth)) {
      this.#lines.push(mention);
    } else if (
      last instanceof Gap &&
      !(last.last.deadEnd && this.#lines.length < maxErrors)
    ) {
      last.add(mention);
    } else {
      this.#lines.push(new Gap(mention));
    }
  }

  /** A back-reference names no new error, so one that has no room is not counted. */
  addBackReference(depth: number, line: Line): void {
    if (this.#hasRoom(depth)) this.#lines.push(line);
  }

  render(): string {
    const printed = new Set<Error>();
    for (const item of this.#lines) {
      const { error } = item instanceof Gap ? item.last : item;
      if (error) printed.add(error);
    }
    const parts = this.#lines.flatMap((item) => {
      const line = item instanceof Gap ? item.last : item;
      const note = item instanceof Gap ? item.note : undefined;
      const text = line.text(printed);
      return note === undefined
        ? [line.separator, text]
        : [`${note}${this.#view.beforeMember}`, text];
    });
    // The first line has nothing before it to separate from.
    return parts.slice(1).join('');
  }

  #hasRoom(depth: number): boolean {
    return (
      depth <= maxDepth && this.#lines.length < maxErrors - this.#view.gaps
    );
  }
}

function backReference(text: string, printed: boolean): string {
  const [line = ''] = text.split('\n', 1);
  const name =
    line.length > maxNameCharacters
      ? `${line.slice(0, maxNameCharacters).toWellFormed()}...`
      : line;
  return `errors ${printed ? 'printed' : 'left out'} above, from "${name}"`;
}

/**
 * Joins the parts of one error's text, and keeps both ends of a long one: a
 * stack text has its message first and its frames last. Each part is cut before
 * the join, as the whole text can pass the longest string of the engine. The
 * secrets of a known shape are redacted.
 */
function cut(...parts: readonly string[]): string {
  const length = parts.reduce((sum, part) => sum + part.length, 0);
  if (length <= maxCharacters) return redactSecrets(parts.join(''));
  const half = maxCharacters / 2;
  const more = length - maxCharacters;
  // Twice what prints of each end, so a secret at the cut is read whole.
  const starts = parts.map((part) => part.slice(0, maxCharacters)).join('');
  const ends = parts.map((part) => part.slice(-maxCharacters)).join('');
  // A half can start or end inside a surrogate pair.
  const start = redactedSlice(starts.slice(0, maxCharacters), 0, half);
  const end = redactedSlice(ends.slice(-maxCharacters), half, maxCharacters);
  return `${start.toWellFormed()}\n... ${more} more characters ...\n${end.toWellFormed()}`;
}

/** `text.slice(from, to)` with its secrets redacted, also one that crosses `from` or `to`. */
function redactedSlice(text: string, from: number, to: number): string {
  let redacted = '';
  let at = from;
  for (const { 0: secret, index } of text.matchAll(anySecret)) {
    const end = index + secret.length;
    if (end <= from) continue;
    if (index >= to) break;
    redacted += text.slice(at, index) + redaction;
    at = end;
  }
  return redacted + text.slice(at, to);
}

function messageText(error: Error): string {
  const message = read(error, 'message');
  return typeof message === 'string' ? message : '';
}

function stackText(error: Error): string {
  const stack = read(error, 'stack');
  if (typeof stack === 'string' && stack !== '') return cut(stack);
  const name = read(error, 'name');
  const message = messageText(error);
  return cut(
    typeof name === 'string' && name !== '' ? name : 'Error',
    message === '' ? '' : ': ',
    message,
    '\n    (no readable stack)',
  );
}

function thrownText(value: unknown): string {
  if (
    typeof value === 'function' ||
    (typeof value === 'object' && value !== null)
  ) {
    return typeText(value);
  }
  try {
    return String(value);
  } catch {
    // The text of a symbol with a very long description is no valid string.
    return typeText(value);
  }
}

/** A value that is no error, by its type only: its contents can hold a secret. */
function typeText(value: unknown): string {
  return `a value of type ${value === null ? 'null' : typeof value}`;
}

/**
 * True for a real error of any realm, and for an object that inherits from
 * `Error` and has a stack text: the `error` event of a Node worker gives such an
 * object, with no [[ErrorData]]. This is the test of Node's `util.inspect`, and
 * the stack text, as `Object.create(Error.prototype)` alone says nothing. Not
 * for `instanceof` of a branded class (ADR 0004).
 */
function isError(value: unknown): value is Error {
  if (typeof value !== 'object' || value === null) return false;
  try {
    return (
      Error.isError(value) ||
      (value instanceof Error && typeof read(value, 'stack') === 'string')
    );
  } catch {
    // The value is a proxy.
    return false;
  }
}

/** The errors that an AggregateError or a SuppressedError holds; undefined for an error of another class. */
function readMembers(error: Error): readonly unknown[] | undefined {
  try {
    if (error instanceof AggregateError) return readErrors(error);
    if (error instanceof SuppressedError) {
      return [ownValue(error, 'error'), ownValue(error, 'suppressed')];
    }
    return undefined;
  } catch {
    // Members that cannot be read are not known to be operational.
    return [];
  }
}

/** The own `errors` array of an error; empty when it has none that can be read. */
function readErrors(error: Error): readonly unknown[] {
  try {
    const errors = ownValue(error, 'errors');
    const members: readonly unknown[] = Array.isArray(errors) ? errors : [];
    return members;
  } catch {
    // Array.isArray throws for a revoked proxy.
    return [];
  }
}

/**
 * The value of a link field, which the constructors of the language put on the
 * error itself. A getter is not called: it can make a new error at each read,
 * and such a graph has no end.
 */
function ownValue(error: Error, field: string): unknown {
  try {
    return Object.getOwnPropertyDescriptor(error, field)?.value;
  } catch {
    // The error is a proxy.
    return undefined;
  }
}

/** The value of a field, or undefined when reading it throws. */
function read(target: object, field: PropertyKey): unknown {
  try {
    return Reflect.get(target, field);
  } catch {
    return undefined;
  }
}
