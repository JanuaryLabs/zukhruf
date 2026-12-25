import { access, realpath } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';

import {
  API,
  ModuleKind,
  ScriptTarget,
  flattenDiagnosticMessage,
  sortAndDeduplicateDiagnostics,
} from '@typescript/native/async';
import { createFileSystemLayer } from '@typescript/native/fs';

export interface ConsumerProjectOptions {
  /** The absolute path of the `node_modules` whose packages the consumer has installed. */
  readonly modules: string;
  /** The packages of `modules` that the consumer did not install. A name that `modules` does not have rejects with ENOENT. */
  readonly notInstalled?: readonly string[];
  /** The TypeScript files of the consumer: a relative path, with `/` between its folders, to its content. */
  readonly files: Readonly<Record<string, string>> & {
    readonly 'package.json'?: never;
    readonly 'tsconfig.json'?: never;
  };
}

/** One error of the compiler, in a file. */
export interface Diagnostic {
  /** The path beside `modules`, such as `host.ts` or `node_modules/@zukhruf/sql/dist/index.d.ts`. */
  readonly file: string;
  /** The first line is 1. */
  readonly line: number;
  /** 2307 for the error that tsc prints as `TS2307`. */
  readonly code: number;
  /** The message, with its next lines when it has them. */
  readonly message: string;
}

/** A project in memory that uses packages as a project that installed them does. */
export interface ConsumerProject extends AsyncDisposable {
  /**
   * The errors in the files of the project and in the declarations of the
   * packages of the workspace. The errors in third-party declarations are left
   * out, because no change of the workspace can fix them.
   */
  diagnostics(): Promise<Diagnostic[]>;
}

/**
 * Type-checks code against built packages as a consumer that installed them
 * does, with the API of TypeScript 7 and one configuration. The type-checking is
 * strict and includes the declarations, by the defaults of TypeScript 7.
 */
export class TypeScriptConsumer {
  /** Opens the project beside `modules`, in memory, without the packages of `notInstalled`. */
  async project({
    modules,
    notInstalled = [],
    files,
  }: ConsumerProjectOptions): Promise<ConsumerProject> {
    // The compiler ignores a removed path that is not there, so a misspelled
    // name would hide nothing.
    const removedPaths = notInstalled.map((name) => join(modules, name));
    await Promise.all(removedPaths.map((path) => access(path)));

    const root = dirname(modules);
    const sources = new Map(
      Object.entries(files).map(([file, content]) => [
        join(root, file),
        content,
      ]),
    );
    await using resources = new AsyncDisposableStack();
    const api = resources.use(new API({ cwd: root }));
    const {
      operation: {
        createdPrograms: [program],
      },
    } = await api.createSnapshot({
      fileSystem: createFileSystemLayer(
        [...sources, [join(root, 'package.json'), '{ "type": "module" }']],
        { removedPaths },
      ),
      createPrograms: [
        {
          rootFiles: [...sources.keys()],
          compilerOptions: {
            target: ScriptTarget.ESNext,
            module: ModuleKind.NodeNext,
            lib: ['lib.esnext.d.ts'],
            types: ['node'],
            // Each package keeps its path in node_modules, as in an installed
            // copy, so a lookup from its declarations goes to `modules`, and a
            // type that no entry exports has no name (TS2883).
            preserveSymlinks: true,
            declaration: true,
            // Not in `strict`. A consumer that sets it, as this repository
            // does, finds errors in declarations that no other option gives.
            exactOptionalPropertyTypes: true,
          },
        },
      ] as const,
    });
    const owned = resources.move();

    return {
      async diagnostics() {
        // The lists that tsc prints; one error can be in two of them.
        const found = await Promise.all([
          program.getProgramDiagnostics(),
          program.getSyntacticDiagnostics(),
          program.getGlobalDiagnostics(),
          program.getSemanticDiagnostics(),
          program.getDeclarationDiagnostics(),
        ]);
        const diagnostics: Diagnostic[] = [];
        for (const diagnostic of sortAndDeduplicateDiagnostics(found.flat())) {
          const { fileName, startPosition, code } = diagnostic;
          const message = flattenDiagnosticMessage(diagnostic, '\n');
          // An error at no place, such as types that are not installed: the
          // compiler then did not check the files as asked.
          if (fileName === undefined || startPosition === undefined)
            throw new Error(`TS${code}: ${message}`);
          if (!sources.has(fileName) && (await isThirdParty(root, fileName)))
            continue;
          diagnostics.push({
            file: relative(root, fileName),
            line: startPosition.line + 1,
            code,
            message,
          });
        }
        return diagnostics;
      },
      [Symbol.asyncDispose]: () => owned.disposeAsync(),
    };
  }
}

/**
 * A package of the workspace is a link in `modules` to its folder, so its real
 * path goes through no node_modules; that of an installed package does. The
 * path starts at `root`, because the repository can be below a node_modules.
 */
async function isThirdParty(root: string, file: string): Promise<boolean> {
  const path = relative(await realpath(root), await realpath(file));
  return path.split(sep).includes('node_modules');
}
