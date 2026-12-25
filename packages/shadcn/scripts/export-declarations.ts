// Adds `export` to each top-level declaration of the generated components and hooks that
// has none, so the entry names every type that its declarations use (docs/adr/0001). A name
// that a hand-written module exports stays private in the generated source (docs/adr/0002).
import { globSync, readFileSync, writeFileSync } from 'node:fs';

import { transformStyle } from 'shadcn/utils';

const handWritten: string[] = [];
for (const path of globSync('src/hand-written/*.ts')) {
  await transformStyle(readFileSync(path, 'utf8'), {
    styleMap: {},
    transformers: [
      async ({ sourceFile }) => {
        for (const symbol of sourceFile.getExportSymbols()) {
          handWritten.push(symbol.getName());
        }
        return sourceFile;
      },
    ],
  });
}

const needsExport = (declaration: {
  isExported(): boolean;
  getName(): string | undefined;
}) =>
  !declaration.isExported() &&
  !handWritten.some((name) => name === declaration.getName());

for (const path of globSync('src/{components,hooks}/*.{ts,tsx}')) {
  const source = await transformStyle(readFileSync(path, 'utf8'), {
    styleMap: {},
    transformers: [
      async ({ sourceFile }) => {
        for (const declaration of [
          ...sourceFile.getFunctions(),
          ...sourceFile.getClasses(),
          ...sourceFile.getInterfaces(),
          ...sourceFile.getTypeAliases(),
          ...sourceFile.getEnums(),
          ...sourceFile.getModules(),
        ]) {
          if (needsExport(declaration)) declaration.setIsExported(true);
        }
        for (const statement of sourceFile.getVariableStatements()) {
          const declarations = statement.getDeclarations();
          const unexported = declarations.filter(needsExport);
          if (unexported.length === declarations.length) {
            statement.setIsExported(true);
          } else if (unexported.length > 0) {
            const names = unexported.map((declaration) =>
              declaration.getName(),
            );
            throw new Error(
              `${path}: ${names.join(', ')} stays private: its statement also declares a name that must not get a second export`,
            );
          }
        }
        return sourceFile;
      },
    ],
  });
  writeFileSync(path, source);
}
