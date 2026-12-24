// The api-report targets of `@zukhruf/nx/api-report` run this in the project
// root: `node run.js --temp-folder=<folder>` checks each report of the
// package, and `--update` writes them (ADR 0034). API Extractor writes each
// report to the temp folder before it compares, also in a check, so the
// plugin gives a folder outside every project, as the failed-first state of
// the test target is (ADR 0002). It reads the `exports` of the
// package.json after the build, so a subpath pattern stands for each built
// declaration file it matches.
import { glob, mkdir, readFile, rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';

import {
  Extractor,
  ExtractorConfig,
  ExtractorLogLevel,
} from '@microsoft/api-extractor';
import * as ts from 'typescript';

import {
  type Manifest,
  type TypesEntry,
  reportName,
  typesEntries,
} from './exports.ts';

const {
  values: { update, 'temp-folder': tempFolder },
} = parseArgs({
  options: {
    update: { type: 'boolean', default: false },
    'temp-folder': { type: 'string' },
  },
});
if (tempFolder === undefined) {
  throw new Error(
    'run.js needs --temp-folder=<folder>, a folder outside the project where API Extractor writes each report before it compares.',
  );
}

const projectFolder = process.cwd();
const packageJsonFullPath = join(projectFolder, 'package.json');
const parsed: unknown = JSON.parse(await readFile(packageJsonFullPath, 'utf8'));
if (typeof parsed !== 'object' || parsed === null) {
  throw new TypeError(`${packageJsonFullPath} is not a JSON object`);
}
const manifest: Manifest = parsed;
// A package with no name has no entry, so no report takes this name.
const packageName = String(manifest.name);
const reportFolder = join(projectFolder, 'etc');
const lib = projectLib();

const entries = await expand(typesEntries(manifest));
const reports = new Map<string, TypesEntry>();
for (const entry of entries) {
  const name = reportName(packageName, entry.subpath);
  const other = reports.get(name);
  if (other !== undefined) {
    throw new Error(
      `The exports ${other.subpath} and ${entry.subpath} of ${packageName} give the same API report, etc/${name}.api.md: a report replaces each / of a subpath with -. Rename one of the subpaths.`,
    );
  }
  reports.set(name, entry);
}

const failures: string[] = [];
if (update) {
  await mkdir(reportFolder, { recursive: true });
}
for (const [name, { subpath, types }] of reports) {
  const config = ExtractorConfig.prepare({
    configObject: {
      projectFolder,
      mainEntryPointFilePath: join(projectFolder, types),
      // The compiler options of a consumer that imports the package: only the
      // entry and what it imports, resolved as Node resolves an import, with
      // the globals of each @types package that the project sees and the lib
      // of the project's tsconfig.lib.json, which a consumer needs too: a
      // package whose API names WebAssembly, which only the dom lib declares,
      // has consumers that compile with dom. The TypeScript 6 of API
      // Extractor loads no @types package by default (`types` is `[]`), and
      // API Extractor then stops at a global such as Buffer or NodeJS with
      // "Unable to follow symbol" (measured on @zukhruf/git-hooks,
      // 2026-12-15), as it stops at WebAssembly with only the esnext lib
      // (@zukhruf/shell, 2026-12-16).
      compiler: {
        overrideTsconfig: {
          compilerOptions: {
            module: 'nodenext',
            target: 'esnext',
            ...(lib === undefined ? {} : { lib }),
            types: ['*'],
            skipLibCheck: true,
          },
          files: [join(projectFolder, types)],
        },
      },
      apiReport: {
        enabled: true,
        reportFileName: name,
        reportFolder,
        reportTempFolder: resolve(tempFolder),
      },
      docModel: { enabled: false },
      dtsRollup: { enabled: false },
      tsdocMetadata: { enabled: false },
      newlineKind: 'lf',
      messages: {
        compilerMessageReporting: {
          default: { logLevel: ExtractorLogLevel.Error },
        },
        // The report checks the shape of the API, not its documentation or
        // release tags; a type that the API uses but no entry exports is part
        // of that shape, so its note goes into the report.
        extractorMessageReporting: {
          default: { logLevel: ExtractorLogLevel.None },
          'ae-forgotten-export': {
            logLevel: ExtractorLogLevel.None,
            addToApiReportFile: true,
          },
        },
        tsdocMessageReporting: {
          default: { logLevel: ExtractorLogLevel.None },
        },
      },
    },
    configObjectFullPath: undefined,
    packageJsonFullPath,
  });
  const result = Extractor.invoke(config, {
    localBuild: update,
    printApiReportDiff: !update,
  });
  if (!result.succeeded) {
    failures.push(
      update
        ? `API Extractor reported errors for ${subpath} (${types}).`
        : `etc/${name}.api.md does not match ${subpath} (${types}).`,
    );
  }
}

// A report whose entry is gone describes an API that the package no longer
// has.
for await (const file of glob('*.api.md', { cwd: reportFolder })) {
  if (!reports.has(file.slice(0, -'.api.md'.length))) {
    if (update) {
      await rm(join(reportFolder, file));
      process.stdout.write(
        `Removed etc/${file}: no entry of exports gives it.\n`,
      );
    } else {
      failures.push(
        `etc/${file} has no entry in the exports of ${packageName}.`,
      );
    }
  }
}
if (failures.length > 0) {
  process.stderr.write(
    `${[...failures, ...(update ? [] : [`Run the api-report:update target of ${packageName} and commit the reports.`])].join('\n')}\n`,
  );
  process.exitCode = 1;
}

// The lib of the project's tsconfig.lib.json as TypeScript resolves it, with
// its `extends`. TypeScript gives each lib as its file, `lib.<name>.d.ts`,
// and a tsconfig takes the name. With no tsconfig.lib.json or no lib in it,
// the compiler takes its default lib for the target, as tsc does.
function projectLib() {
  const path = join(projectFolder, 'tsconfig.lib.json');
  const read = ts.readConfigFile(path, (file) => ts.sys.readFile(file));
  const config: unknown = read.config;
  const { error } = read;
  // TypeScript's "Cannot read file" diagnostic.
  if (error?.code === 5083) {
    return undefined;
  }
  if (error !== undefined) {
    throw new Error(ts.flattenDiagnosticMessageText(error.messageText, '\n'));
  }
  return ts
    .parseJsonConfigFileContent(config, ts.sys, projectFolder, undefined, path)
    .options.lib?.map((file) => file.replace(/^lib\.(.+)\.d\.ts$/, '$1'));
}

// Node's subpath patterns: a `*` stands for any string, `/` included, and of
// two keys that match a subpath, the exact key or else the pattern with the
// longer prefix wins, so a `null` entry hides the subpaths it matches.
async function expand(found: TypesEntry[]) {
  const keys = Object.keys(
    typeof manifest.exports === 'object' && manifest.exports !== null
      ? manifest.exports
      : {},
  );
  const owner = (subpath: string) =>
    keys.includes(subpath)
      ? subpath
      : keys
          .filter((key) => {
            const [prefix = '', suffix = ''] = key.split('*');
            return (
              key.includes('*') &&
              subpath.length >= prefix.length + suffix.length &&
              subpath.startsWith(prefix) &&
              subpath.endsWith(suffix)
            );
          })
          .toSorted((a, b) => b.indexOf('*') - a.indexOf('*'))[0];
  const expanded: TypesEntry[] = [];
  for (const entry of found) {
    if (!entry.subpath.includes('*')) {
      expanded.push(entry);
      continue;
    }
    const [prefix = '', suffix = ''] = entry.types.split('*');
    const base = prefix.slice(0, prefix.lastIndexOf('/') + 1);
    for await (const file of glob('**/*', {
      cwd: join(projectFolder, base),
    })) {
      const path = `${base}${file.split(sep).join('/')}`;
      if (
        path.length > prefix.length + suffix.length &&
        path.startsWith(prefix) &&
        path.endsWith(suffix)
      ) {
        const match = path.slice(prefix.length, path.length - suffix.length);
        const subpath = entry.subpath.replace('*', match);
        if (owner(subpath) === entry.subpath) {
          expanded.push({ subpath, types: path });
        }
      }
    }
  }
  return expanded.toSorted((a, b) => a.subpath.localeCompare(b.subpath));
}
