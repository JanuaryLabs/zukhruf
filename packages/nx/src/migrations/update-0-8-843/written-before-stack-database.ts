import { stringify } from 'yaml';

import {
  type LocalDatabase,
  localConnectionString,
} from '../../generators/prisma/files.ts';

const postgresImage = 'postgres:18-alpine';

/** The file of the local Postgres, as prisma wrote it up to 0.8.842. */
export function composeDevYml(
  database: LocalDatabase,
  packageName: string,
): string {
  // Compose reads $$ as one $. The quotes let YAML read the name null as a string.
  const name = stringify(
    database.name.replaceAll('$', () => '$$'),
    {
      defaultStringType: 'QUOTE_SINGLE',
      lineWidth: 0,
    },
  ).trimEnd();
  return `# The local Postgres of development, which @zukhruf/nx:prisma writes. \`nx run
# ${packageName}:up\` starts it and applies the migrations, and the serve
# target of a wired backend runs up first. It listens on 127.0.0.1 only; the
# deployed stack runs its own Postgres, of the same image.
services:
  database:
    image: ${postgresImage}
    ports:
      - '127.0.0.1:${database.port}:5432'
    environment:
      POSTGRES_USER: postgres
      POSTGRES_PASSWORD: postgres
      POSTGRES_DB: ${name}
    # Postgres 18 keeps its data in a folder of its major version under
    # /var/lib/postgresql, so the volume holds the parent folder.
    volumes:
      - database:/var/lib/postgresql
    # up waits for this check before it applies the migrations.
    healthcheck:
      test: ['CMD', 'pg_isready', '-U', 'postgres', '-d', ${name}]
      interval: 2s
      timeout: 5s
      retries: 15
    restart: unless-stopped

volumes:
  database:
`;
}

/** The targets of a db package that start and stop the Postgres of compose.dev.yml. */
export function composeDevTargets(rootOffset: string, database: LocalDatabase) {
  const compose = `docker compose --file ${rootOffset}compose.dev.yml`;
  return {
    up: {
      executor: 'nx:run-commands',
      options: {
        commands: [
          `${compose} up --detach --wait database`,
          'prisma migrate deploy',
        ],
        parallel: false,
        cwd: '{projectRoot}',
        env: {
          NODE_ENV: 'production',
          CONNECTION_STRING: localConnectionString(database),
        },
      },
    },
    down: {
      command: `${compose} down`,
      options: { cwd: '{projectRoot}' },
    },
  };
}

/** The comment of the db package's .env.example that named the file. */
export const envCommentBefore = `The URL is the local
# Postgres of compose.dev.yml, which the up target starts.`;
