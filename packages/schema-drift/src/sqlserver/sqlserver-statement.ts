import { createHash } from 'node:crypto';

import type { ObjectKind } from '../drift.ts';

type Token = {
  readonly type:
    'word' | 'quoted' | 'string' | 'number' | 'operator' | 'symbol';
  readonly text: string;
};

/** A name of the catalog: its schema and its own name, as the statement writes them. */
export type CatalogName = { readonly schema: string; readonly name: string };

type Kind = Exclude<
  ObjectKind,
  'virtual table' | 'comment' | 'fulltext catalog' | 'fulltext index'
>;

/** One element of a declaration, read: what it makes, and the checksum of its tokens. */
export type DeclaredStatement = TransactionalStatement | FullTextStatement;

/** An element that apply runs inside its transaction. */
export type TransactionalStatement =
  | {
      readonly statement: string;
      readonly kind: Exclude<Kind, 'index' | 'table' | 'trigger'>;
      readonly object: CatalogName;
      /** The qualified name of the report and the ledger: 'dbo.runs'. */
      readonly qualified: string;
      readonly checksum: string;
    }
  | {
      readonly statement: string;
      readonly kind: 'table';
      readonly object: CatalogName;
      /** The qualified name of the report and the ledger: 'dbo.runs'. */
      readonly qualified: string;
      /** The names of the indexes that the CREATE TABLE makes with INDEX <name>. */
      readonly indexes: readonly string[];
      readonly checksum: string;
    }
  | {
      readonly statement: string;
      readonly kind: 'index';
      /** The schema of its table, and its own name. */
      readonly object: CatalogName;
      /** The qualified name of the report and the ledger: 'dbo.runs.runs_by_name'. */
      readonly qualified: string;
      /** The table of the index, from the head after ON. */
      readonly table: CatalogName;
      readonly checksum: string;
    }
  | {
      readonly statement: string;
      readonly kind: 'trigger';
      /** The schema of its table, and its own name, which is unique in that schema. */
      readonly object: CatalogName;
      /** The qualified name of the report and the ledger: 'dbo.runs_audited'. */
      readonly qualified: string;
      /** The table or the view of the DML trigger, from the head after ON. */
      readonly table: CatalogName;
      readonly checksum: string;
    };

/**
 * An element whose statement cannot run inside a user transaction (error
 * 574), so apply runs it outside its transaction (ADR 0019).
 */
export type FullTextStatement =
  | {
      readonly statement: string;
      readonly kind: 'fulltext catalog';
      /** A catalog has no schema: its name is unique in the database. */
      readonly name: string;
      /** The name of the report and the ledger: 'docs_catalog'. */
      readonly qualified: string;
      readonly checksum: string;
    }
  | {
      readonly statement: string;
      readonly kind: 'fulltext index';
      /** The table of the index, from the head after ON. A table has at most one full-text index, and the index has no name of its own. */
      readonly table: CatalogName;
      /** The qualified name of the report and the ledger, the name of its table: 'dbo.docs'. */
      readonly qualified: string;
      /** The unique index after KEY INDEX, which the index uses as the key of its rows. */
      readonly keyIndex: string;
      /** The catalog after ON, or null: the index is in the default catalog of the database. */
      readonly catalog: string | null;
      readonly checksum: string;
    };

const OPERATOR = /[+\-*/%&|^~=<>!]/;
const WORD_START = /[A-Za-z_@#\u0080-￿]/;
const WORD = /[A-Za-z0-9_@#$\u0080-￿]/;
const NUMBER =
  /(?:0[xX][0-9a-fA-F]*|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)/y;
// The rest of a line after GO: a count and a comment, as sqlcmd reads it.
const BATCH_END = /[ \t]*(?:\d+)?[ \t]*(?:--[^\n]*)?(?:\r?\n|$)/y;

// The tokens of a statement by the lexical rules of SQL Server (ADR 0010): a
// string, an N'' string, a "quoted" name and a [bracketed] name are each one
// token, kept as written; comments (nested /* */ too) and the spaces between
// tokens are not tokens. A GO on its own line ends a batch of sqlcmd, so the
// element would hold two statements.
function tokens(statement: string): Token[] {
  const found: Token[] = [];
  let at = 0;
  let lineStart = true;
  const unclosed = (what: string): never => {
    throw new Error(
      `A statement of a declaration must close each ${what}: ${statement}`,
    );
  };
  const delimited = (open: number, close: string): number => {
    let end = open;
    for (;;) {
      if (end >= statement.length) return -1;
      if (statement[end] === close && statement[end + 1] === close) end += 2;
      else if (statement[end] === close) return end;
      else end += 1;
    }
  };
  while (at < statement.length) {
    const char = statement[at] ?? '';
    const next = statement[at + 1] ?? '';
    if (/\s/.test(char)) {
      if (char === '\n') lineStart = true;
      at += 1;
      continue;
    }
    const first = lineStart;
    lineStart = false;
    if (char === '-' && next === '-') {
      const end = statement.indexOf('\n', at);
      at = end === -1 ? statement.length : end;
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
      ((char === 'N' || char === 'n') && next === "'")
    ) {
      const open = char === "'" ? at + 1 : at + 2;
      const end = delimited(open, "'");
      if (end === -1) unclosed('string');
      found.push({ type: 'string', text: statement.slice(at, end + 1) });
      at = end + 1;
    } else if (char === '"' || char === '[') {
      const end = delimited(at + 1, char === '"' ? '"' : ']');
      if (end === -1) unclosed('quoted name');
      found.push({ type: 'quoted', text: statement.slice(at, end + 1) });
      at = end + 1;
    } else if (/\d/.test(char) || (char === '.' && /\d/.test(next))) {
      NUMBER.lastIndex = at;
      const number = NUMBER.exec(statement)?.[0] ?? char;
      found.push({ type: 'number', text: number });
      at += number.length;
    } else if (WORD_START.test(char)) {
      let end = at + 1;
      while (WORD.test(statement[end] ?? '')) end += 1;
      const text = statement.slice(at, end);
      BATCH_END.lastIndex = end;
      if (first && text.toUpperCase() === 'GO' && BATCH_END.test(statement))
        throw new Error(
          `An element of a declaration holds one statement: ${statement}`,
        );
      found.push({ type: 'word', text });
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
  return found;
}

// The SHA-256 of the tokens, each followed by a byte that no token holds (ADR 0010).
function checksum(found: readonly Token[]): string {
  const hash = createHash('sha256');
  for (const { text } of found) hash.update(`${text}\0`);
  return hash.digest('hex');
}

const KINDS = new Map<string, Kind>([
  ['TABLE', 'table'],
  ['INDEX', 'index'],
  ['VIEW', 'view'],
  ['SEQUENCE', 'sequence'],
  ['FUNCTION', 'function'],
  ['PROCEDURE', 'procedure'],
  ['PROC', 'procedure'],
  ['TRIGGER', 'trigger'],
  ['SCHEMA', 'schema'],
]);

// The body of a function, a procedure or a trigger runs to the end of its
// batch, so it can hold statements of its own; each other kind is one
// statement.
const MODULES: ReadonlySet<Kind> = new Set([
  'function',
  'procedure',
  'trigger',
]);

// Reads the kind and the qualified name from the head of a statement, and
// refuses a head it cannot read (ADR 0011).
export function declared(statement: string): DeclaredStatement {
  const found = tokens(statement);
  let at = 0;
  const unreadable = (): never => {
    throw new Error(
      `A statement of a declaration must start with CREATE, a kind (TABLE, INDEX, VIEW, SEQUENCE, FUNCTION, PROCEDURE, TRIGGER, SCHEMA, FULLTEXT CATALOG or FULLTEXT INDEX) and its name: ${statement}`,
    );
  };
  const notExists = (): never => {
    throw new Error(`A declaration does not use IF NOT EXISTS: ${statement}`);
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
      return token.text;
    }
    if (token?.type === 'quoted') {
      at += 1;
      const close = token.text.startsWith('[') ? ']' : '"';
      return token.text.slice(1, -1).replaceAll(close + close, close);
    }
    return unreadable();
  };
  const symbol = (text: string): boolean => {
    const token = found[at];
    if (token?.type !== 'symbol' || token.text !== text) return false;
    at += 1;
    return true;
  };
  const dot = (): boolean => symbol('.');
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

  // IF NOT EXISTS (…) CREATE …, IF OBJECT_ID(…) IS NULL CREATE …: a guard
  // hides a stale object behind its name, as IF NOT EXISTS does.
  if (word() === 'IF') notExists();
  if (!take('CREATE')) unreadable();
  const sum = checksum(found);
  const oneStatement = (): void => {
    if (found.some(({ type, text }) => type === 'symbol' && text === ';'))
      throw new Error(
        `An element of a declaration holds one statement: ${statement}`,
      );
  };
  if (take('FULLTEXT')) {
    oneStatement();
    if (take('CATALOG')) {
      // CREATE FULLTEXT CATALOG <name>: a catalog belongs to the database,
      // not to a schema (error 102 for a name with one).
      const name = identifier();
      if (dot())
        throw new Error(
          `A full-text catalog has no schema in its name: ${statement}`,
        );
      return {
        statement,
        kind: 'fulltext catalog',
        name,
        qualified: name,
        checksum: sum,
      };
    }
    // CREATE FULLTEXT INDEX ON <schema>.<table> [(<columns>)] KEY INDEX
    // <index> [ON <catalog> | ON (<catalog>, FILEGROUP <filegroup>)] …
    if (!take('INDEX') || !take('ON')) unreadable();
    const table = qualifiedName();
    if (symbol('('))
      for (let depth = 1; depth > 0;) {
        const token = found[at] ?? unreadable();
        at += 1;
        if (token.type === 'symbol' && token.text === '(') depth += 1;
        else if (token.type === 'symbol' && token.text === ')') depth -= 1;
      }
    if (!take('KEY') || !take('INDEX')) unreadable();
    const keyIndex = identifier();
    let catalog: string | null = null;
    if (take('ON')) {
      const grouped = symbol('(');
      do {
        if (take('FILEGROUP')) identifier();
        else catalog = identifier();
      } while (grouped && symbol(','));
      if (grouped && !symbol(')')) unreadable();
    }
    return {
      statement,
      kind: 'fulltext index',
      table,
      qualified: `${table.schema}.${table.name}`,
      keyIndex,
      catalog,
      checksum: sum,
    };
  }
  const orAlter = take('OR') ? take('ALTER') || unreadable() : false;
  const unique = take('UNIQUE');
  const clustering = take('CLUSTERED') || take('NONCLUSTERED');
  const kind = KINDS.get(word() ?? '');
  if (kind === undefined) return unreadable();
  at += 1;
  if ((unique || clustering) && kind !== 'index') unreadable();
  if (orAlter && !['view', 'function', 'procedure', 'trigger'].includes(kind))
    unreadable();
  if (word() === 'IF' && word(1) === 'NOT' && word(2) === 'EXISTS') notExists();
  if (!MODULES.has(kind)) oneStatement();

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
    const name = identifier();
    if (dot()) unreadable();
    if (!take('ON')) unreadable();
    const table = qualifiedName();
    return {
      statement,
      kind,
      object: { schema: table.schema, name },
      qualified: `${table.schema}.${table.name}.${name}`,
      table,
      checksum: sum,
    };
  }
  const object = qualifiedName();
  const qualified = `${object.schema}.${object.name}`;
  if (kind === 'trigger') {
    // CREATE TRIGGER <schema>.<name> ON <schema>.<table or view>: a DML
    // trigger, in the schema of its table (error 2108 otherwise). A DDL or
    // a logon trigger, ON DATABASE or ON ALL SERVER, is not a schema object.
    if (!take('ON')) unreadable();
    if (word() === 'DATABASE' || word() === 'ALL')
      throw new Error(
        `A declared trigger is a DML trigger on a table or a view: ${statement}`,
      );
    const table = qualifiedName();
    if (table.schema !== object.schema)
      throw new Error(`A trigger is in the schema of its table: ${statement}`);
    return { statement, kind, object, qualified, table, checksum: sum };
  }
  if (kind === 'table') {
    // An index of the table, INDEX and its name, is one the table makes.
    const indexes: string[] = [];
    for (; at < found.length; at += 1)
      if (word() === 'INDEX') {
        at += 1;
        indexes.push(identifier());
      }
    return { statement, kind, object, qualified, indexes, checksum: sum };
  }
  return { statement, kind, object, qualified, checksum: sum };
}
