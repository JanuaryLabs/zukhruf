import { createHash } from 'node:crypto';

import type { ObjectKind } from '../drift.ts';

type Token = {
  readonly type:
    | 'word'
    | 'quoted'
    | 'string'
    | 'dollar'
    | 'number'
    | 'parameter'
    | 'operator'
    | 'symbol';
  readonly text: string;
};

/** A name of the catalog: its schema and its own name, as Postgres keeps them. */
export type CatalogName = { readonly schema: string; readonly name: string };

/** One element of a declaration that makes an object, read: what it makes, and the checksum of its tokens. */
export type DeclaredObject = {
  readonly statement: string;
  readonly kind: Exclude<
    ObjectKind,
    | 'virtual table'
    | 'trigger'
    | 'comment'
    | 'fulltext catalog'
    | 'fulltext index'
  >;
  readonly object: CatalogName;
  /** The qualified name of the report and the ledger: '_warehouse.extraction_coverage'. */
  readonly qualified: string;
  /** The table of an index, from the head after ON. */
  readonly table?: CatalogName;
  readonly checksum: string;
};

/** What a COMMENT describes: an object of a kind, or a column of a table or a view. */
export type CommentTarget =
  | { readonly kind: DeclaredObject['kind']; readonly object: CatalogName }
  | {
      readonly kind: 'column';
      readonly object: CatalogName;
      readonly column: string;
    };

/** One element of a declaration that describes an object, read (ADR 0017). */
export type DeclaredComment = {
  readonly statement: string;
  readonly kind: 'comment';
  readonly on: CommentTarget;
  /** The name of the report and the ledger: the kind of the target and its qualified name, 'column _warehouse.extraction_coverage.stream'. */
  readonly qualified: string;
  readonly checksum: string;
};

/** One element of a declaration that makes a trigger on a table or a view of the declaration, read. */
export type DeclaredTrigger = {
  readonly statement: string;
  readonly kind: 'trigger';
  /** The schema of its table, and its own name, which is unique only in its table. */
  readonly object: CatalogName;
  /** The table or the view of the trigger, from the head after ON. */
  readonly table: CatalogName;
  /** The function after EXECUTE FUNCTION or PROCEDURE, when the head names its schema. */
  readonly function?: CatalogName;
  /** The name of the report and the ledger: 'app.runs.runs_audited'. */
  readonly qualified: string;
  readonly checksum: string;
};

export type DeclaredStatement =
  DeclaredObject | DeclaredTrigger | DeclaredComment;

const OPERATOR = /[+\-*/<>=~!@#%^&|`?]/;
const WORD_START = /[A-Za-z_\u0080-￿]/;
const WORD = /[A-Za-z0-9_$\u0080-￿]/;
const NUMBER =
  /(?:0[xXoObB][0-9a-fA-F_]+|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d+)?)/y;
const DOLLAR_TAG = /\$(?:[A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$/y;

// The tokens of a statement by the lexical rules of Postgres (ADR 0010): a
// string, an escape string, a quoted name and a dollar-quoted body are each one
// token, kept as written; comments (nested /* */ too) and the spaces between
// tokens are not tokens.
function tokens(statement: string): Token[] {
  const found: Token[] = [];
  let at = 0;
  const unclosed = (what: string): never => {
    throw new Error(
      `A statement of a declaration must close each ${what}: ${statement}`,
    );
  };
  while (at < statement.length) {
    const char = statement[at] ?? '';
    const next = statement[at + 1] ?? '';
    if (/\s/.test(char)) {
      at += 1;
    } else if (char === '-' && next === '-') {
      const end = statement.indexOf('\n', at);
      at = end === -1 ? statement.length : end + 1;
    } else if (char === '/' && next === '*') {
      let depth = 0;
      do {
        if (at >= statement.length) unclosed('comment');
        if (statement.startsWith('/*', at)) {
          depth += 1;
          at += 2;
        } else if (statement.startsWith('*/', at)) {
          depth -= 1;
          at += 2;
        } else at += 1;
      } while (depth > 0);
    } else if (
      char === "'" ||
      ((char === 'E' || char === 'e') && next === "'")
    ) {
      const escapes = char !== "'";
      let end = at + (escapes ? 2 : 1);
      for (;;) {
        if (end >= statement.length) unclosed('string');
        const inside = statement[end];
        if (escapes && inside === '\\') end += 2;
        else if (inside === "'" && statement[end + 1] === "'") end += 2;
        else if (inside === "'") break;
        else end += 1;
      }
      found.push({ type: 'string', text: statement.slice(at, end + 1) });
      at = end + 1;
    } else if (char === '"') {
      let end = at + 1;
      for (;;) {
        if (end >= statement.length) unclosed('quoted name');
        if (statement[end] === '"' && statement[end + 1] === '"') end += 2;
        else if (statement[end] === '"') break;
        else end += 1;
      }
      found.push({ type: 'quoted', text: statement.slice(at, end + 1) });
      at = end + 1;
    } else if (char === '$') {
      DOLLAR_TAG.lastIndex = at;
      const tag = DOLLAR_TAG.exec(statement)?.[0];
      if (tag !== undefined) {
        const close = statement.indexOf(tag, at + tag.length);
        if (close === -1) unclosed('dollar-quoted body');
        found.push({
          type: 'dollar',
          text: statement.slice(at, close + tag.length),
        });
        at = close + tag.length;
      } else {
        let end = at + 1;
        while (/\d/.test(statement[end] ?? '')) end += 1;
        found.push({ type: 'parameter', text: statement.slice(at, end) });
        at = end;
      }
    } else if (/\d/.test(char) || (char === '.' && /\d/.test(next))) {
      NUMBER.lastIndex = at;
      const number = NUMBER.exec(statement)?.[0] ?? char;
      found.push({ type: 'number', text: number });
      at += number.length;
    } else if (WORD_START.test(char)) {
      let end = at + 1;
      while (WORD.test(statement[end] ?? '')) end += 1;
      found.push({ type: 'word', text: statement.slice(at, end) });
      at = end;
    } else if (OPERATOR.test(char)) {
      let end = at + 1;
      while (
        OPERATOR.test(statement[end] ?? '') &&
        !statement.startsWith('--', end) &&
        !statement.startsWith('/*', end)
      )
        end += 1;
      found.push({ type: 'operator', text: statement.slice(at, end) });
      at = end;
    } else {
      found.push({ type: 'symbol', text: char });
      at += 1;
    }
  }
  if (found.at(-1)?.text === ';') found.pop();
  if (found.some(({ type, text }) => type === 'symbol' && text === ';'))
    throw new Error(
      `An element of a declaration holds one statement: ${statement}`,
    );
  return found;
}

// The SHA-256 of the tokens, each followed by a byte that no token holds (ADR 0010).
function checksum(found: readonly Token[]): string {
  const hash = createHash('sha256');
  for (const { text } of found) hash.update(`${text}\0`);
  return hash.digest('hex');
}

const KINDS = new Map<string, DeclaredObject['kind'] | 'trigger'>([
  ['TABLE', 'table'],
  ['INDEX', 'index'],
  ['VIEW', 'view'],
  ['SEQUENCE', 'sequence'],
  ['FUNCTION', 'function'],
  ['PROCEDURE', 'procedure'],
  ['TRIGGER', 'trigger'],
  ['SCHEMA', 'schema'],
]);

// Reads the kind and the qualified name from the head of a statement, and
// refuses a head it cannot read (ADR 0011).
export function declared(statement: string): DeclaredStatement {
  const found = tokens(statement);
  let at = 0;
  const unreadable = (): never => {
    throw new Error(
      `A statement of a declaration must start with CREATE, a kind (TABLE, INDEX, VIEW, SEQUENCE, FUNCTION, PROCEDURE, TRIGGER or SCHEMA) and its name, or with COMMENT ON: ${statement}`,
    );
  };
  const word = (offset = 0): string | undefined => {
    const token = found[at + offset];
    return token?.type === 'word' ? token.text.toUpperCase() : undefined;
  };
  const take = (expected: string): boolean => {
    if (word() !== expected) return false;
    at += 1;
    return true;
  };
  const identifier = (): string => {
    const token = found[at];
    if (token?.type === 'word') {
      at += 1;
      return token.text.replaceAll(/[A-Z]+/g, (upper) => upper.toLowerCase());
    }
    if (token?.type === 'quoted') {
      at += 1;
      return token.text.slice(1, -1).replaceAll('""', '"');
    }
    return unreadable();
  };
  const dot = (): boolean => {
    const token = found[at];
    if (token?.type !== 'symbol' || token.text !== '.') return false;
    at += 1;
    return true;
  };
  const qualifiedName = (): CatalogName => {
    const first = identifier();
    if (!dot())
      throw new Error(
        `A declared object needs a schema in its name: ${statement}`,
      );
    const name = identifier();
    if (dot()) unreadable();
    return { schema: first, name };
  };
  // COMMENT ON <kind> <name> IS '<text>': the target, with its schema, and
  // a text; IS NULL is refused, since a declaration states the comments
  // that its objects have (ADR 0017).
  const comment = (): DeclaredComment => {
    const unreadableComment = (): never => {
      throw new Error(
        `A comment of a declaration must be COMMENT ON, a kind (TABLE, VIEW, COLUMN, INDEX, SEQUENCE, FUNCTION, PROCEDURE or SCHEMA), its name with its schema, IS and a text: ${statement}`,
      );
    };
    if (!take('ON')) unreadableComment();
    const targetKind = word();
    at += 1;
    let on: CommentTarget;
    if (targetKind === 'SCHEMA') {
      const name = identifier();
      on = { kind: 'schema', object: { schema: name, name } };
    } else if (targetKind === 'COLUMN') {
      const first = identifier();
      if (!dot()) unreadableComment();
      const second = identifier();
      if (!dot())
        throw new Error(
          `A declared object needs a schema in its name: ${statement}`,
        );
      const column = identifier();
      if (dot()) unreadableComment();
      on = { kind: 'column', object: { schema: first, name: second }, column };
    } else {
      // COMMENT ON TRIGGER names its trigger with ON and its table, a grammar
      // of its own, so a declaration does not describe a trigger.
      const kind = KINDS.get(targetKind ?? '');
      if (kind === undefined || kind === 'schema' || kind === 'trigger')
        return unreadableComment();
      on = { kind, object: qualifiedName() };
      if (
        (kind === 'function' || kind === 'procedure') &&
        found[at]?.text === '('
      ) {
        // The arguments: a declaration has no overloads, so the name alone
        // names the routine (ADR 0011).
        let depth = 0;
        do {
          const text = found[at]?.text;
          if (text === undefined) unreadableComment();
          if (text === '(') depth += 1;
          else if (text === ')') depth -= 1;
          at += 1;
        } while (depth > 0);
      }
    }
    if (!take('IS')) unreadableComment();
    if (word() === 'NULL')
      throw new Error(`A declared comment has a text: ${statement}`);
    const text = found[at];
    if (text?.type !== 'string' && text?.type !== 'dollar') unreadableComment();
    at += 1;
    if (at !== found.length) unreadableComment();
    const target =
      on.kind === 'column'
        ? `${on.object.schema}.${on.object.name}.${on.column}`
        : on.kind === 'schema'
          ? on.object.name
          : `${on.object.schema}.${on.object.name}`;
    return {
      statement,
      kind: 'comment',
      on,
      qualified: `${on.kind} ${target}`,
      checksum: checksum(found),
    };
  };

  // CREATE TRIGGER <name> <timing and events> ON <schema>.<table> …: the
  // trigger takes the schema of its table, and its name is unique only in
  // that table. The table follows the first ON at depth 0: a column of
  // UPDATE OF is never a bare ON, since ON is reserved.
  const trigger = (sum: string): DeclaredTrigger => {
    const name = identifier();
    if (dot())
      throw new Error(
        `A trigger takes the schema of its table, so its name has none: ${statement}`,
      );
    let depth = 0;
    while (depth > 0 || word() !== 'ON') {
      const text = found[at]?.text;
      if (text === undefined) return unreadable();
      if (text === '(') depth += 1;
      else if (text === ')') depth -= 1;
      at += 1;
    }
    at += 1;
    const table = qualifiedName();
    let routine: CatalogName | undefined;
    for (; at < found.length; at += 1)
      if (
        word() === 'EXECUTE' &&
        ['FUNCTION', 'PROCEDURE'].includes(word(1) ?? '')
      ) {
        at += 2;
        const first = identifier();
        if (dot()) routine = { schema: first, name: identifier() };
        break;
      }
    return {
      statement,
      kind: 'trigger',
      object: { schema: table.schema, name },
      table,
      ...(routine === undefined ? {} : { function: routine }),
      qualified: `${table.schema}.${table.name}.${name}`,
      checksum: sum,
    };
  };

  const ifNotExists = (): void => {
    if (word() === 'IF' && word(1) === 'NOT' && word(2) === 'EXISTS')
      throw new Error(`A declaration does not use IF NOT EXISTS: ${statement}`);
  };

  if (take('COMMENT')) return comment();
  if (!take('CREATE')) unreadable();
  const orReplace = take('OR') ? take('REPLACE') || unreadable() : false;
  const unique = take('UNIQUE');
  // A user's constraint trigger is a trigger too; Postgres refuses OR REPLACE
  // for one.
  const constraint = take('CONSTRAINT');
  const kind = KINDS.get(word() ?? '');
  if (kind === undefined) return unreadable();
  at += 1;
  if (unique && kind !== 'index') unreadable();
  if (constraint && (kind !== 'trigger' || orReplace)) unreadable();
  if (orReplace && !['view', 'function', 'procedure', 'trigger'].includes(kind))
    unreadable();
  ifNotExists();
  const sum = checksum(found);

  if (kind === 'schema') {
    const name = identifier();
    if (at !== found.length)
      throw new Error(`A declared schema has only its name: ${statement}`);
    return {
      statement,
      kind,
      object: { schema: name, name },
      qualified: name,
      checksum: sum,
    };
  }
  if (kind === 'index') {
    if (word() === 'CONCURRENTLY') unreadable();
    const name = identifier();
    if (dot()) unreadable();
    if (!take('ON')) unreadable();
    take('ONLY');
    const table = qualifiedName();
    return {
      statement,
      kind,
      object: { schema: table.schema, name },
      qualified: `${table.schema}.${name}`,
      table,
      checksum: sum,
    };
  }
  if (kind === 'trigger') return trigger(sum);
  const object = qualifiedName();
  return {
    statement,
    kind,
    object,
    qualified: `${object.schema}.${object.name}`,
    checksum: sum,
  };
}
