/** The keys of the service `database` that prisma 0.8.844 wrote. `name` is its POSTGRES_DB, as the file has it. */
export const databaseBefore = (name: string) => ({
  image: 'postgres:18-alpine',
  environment: {
    POSTGRES_USER: 'postgres',
    POSTGRES_PASSWORD: '${POSTGRES_PASSWORD:-postgres}',
    POSTGRES_DB: name,
  },
  ports: ['127.0.0.1:${DATABASE_PORT:-0}:5432'],
  volumes: ['database:/var/lib/postgresql'],
  healthcheck: {
    test: [
      'CMD',
      'pg_isready',
      '-h',
      '127.0.0.1',
      '-U',
      'postgres',
      '-d',
      name,
    ],
    interval: '2s',
    timeout: '5s',
    retries: 15,
  },
  restart: 'unless-stopped',
});

/** The image of an app, by `--bundler`, as node-app 0.8.844 wrote it. `variable` starts the names of its variables. */
export const appImagesBefore = (variable: string, tag: string) =>
  [
    `\${${variable}_IMAGE:-${tag}\${${variable}_WATCH:+-watch}}`,
    `\${${variable}_IMAGE:-${tag}}`,
  ] as const;

/** The keys of `migrate-build-off` that prisma 0.8.844 wrote. */
export const pulledMigrateBefore = (tag: string) => ({
  image: `\${MIGRATE_IMAGE:-${tag}-migrate}`,
  environment: ['CONNECTION_STRING'],
});

/** The end of the comment of `migrate-build-off`, up to 0.8.844. */
export const environmentCommentBefore =
  'up --build pulls it. The environment gives CONNECTION_STRING.';
