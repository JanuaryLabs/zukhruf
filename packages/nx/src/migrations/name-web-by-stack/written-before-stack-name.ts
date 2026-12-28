import { consoleCommentTs } from '../../generators/react-app/files.ts';

/** The head of the last build stage in a Dockerfile of `--bundler=none` up to 0.8.857. */
export const buildStageBefore = `FROM manifests AS build
ENV NX_DAEMON=false
RUN npm ci --ignore-scripts
`;

/** The end of its copy of the source, and the start of the build. */
export const copyBefore = `COPY . .
RUN NODE_ENV=production npx nx run-many --targets build`;

/** The import of Vite in the vite.config.ts of react-app up to 0.8.857. */
export const viteImportBefore = "import { defineConfig } from 'vite';\n";

/** The start of a dev server or a backend with portless, up to 0.8.857: its name is `<app>.<scope>`. */
export function portlessBefore(
  app: { name: string; projectName: string },
  target: 'dev' | 'serve',
): RegExp {
  const port = target === 'serve' ? String.raw` --app-port \d+` : '';
  return new RegExp(
    `^portless --name (${RegExp.escape(app.name)}\\.[^ ]+)${port} -- nx run ${RegExp.escape(app.projectName)}:${target} --output-style=stream-without-prefixes$`,
  );
}

/** The port of the dev server in the vite.config.ts of react-app up to 0.8.857, the one that react-app wrote or the one of a person. */
export const devPortBefore =
  /^ {6}port:\n {8}underPortless && \(process\.env\.PORT \?\? ''\) !== ''\n {10}\? Number\(process\.env\.PORT\)\n {10}: (\d+),\n/m;

/** The other lines of that file for a dev server that portless starts, and the ones of today. */
export const underPortlessBefore: readonly (readonly [string, string])[] = [
  [
    `  // Set by portless only when it launches the dev server; unlike PORT it
  // cannot be set by a stray shell env.
  const underPortless = Boolean(process.env.PORTLESS_URL);
`,
    '',
  ],
  [
    `      // portless dials 127.0.0.1; 'localhost' binds ::1-only on macOS (IPv6
      // first) so the proxy can't reach it. Bind IPv4 explicitly under
      // portless.
      host: underPortless ? '127.0.0.1' : 'localhost',
`,
    '',
  ],
  [
    `      ws: underPortless ? { clientPort: 443, protocol: 'wss' } : undefined,
      // Forward browser console output and uncaught errors over the HMR socket
      // into this process's stdout, so a transcript of the dev server (see the
      // portless target) is enough to read what the page logged. Vite's default
      // only turns this on when it detects an agent in the environment.
`,
    consoleCommentTs,
  ],
];
