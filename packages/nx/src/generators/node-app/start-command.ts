/**
 * The modules of src that Node loads before the server, in this order: env.ts
 * checks the variables that instrumentation.ts reads, and OpenTelemetry traces
 * only a library that loads after instrumentation.ts (ADR 0042).
 */
export const preloads = ['env', 'instrumentation'];

/** The arguments of `node` that load them from a folder below the working directory. Each start of the server takes them from here. */
export function preloadArguments(
  folder: string,
  extension: 'ts' | 'js',
): string[] {
  return preloads.flatMap((module) => [
    '--import',
    `./${folder}/${module}.${extension}`,
  ]);
}

/** The arguments of `node` that run the TypeScript source of an app, from the workspace root. */
export function sourceArguments(projectRoot: string): string[] {
  return [
    ...preloadArguments(`${projectRoot}/src`, 'ts'),
    `${projectRoot}/src/server.ts`,
  ];
}
