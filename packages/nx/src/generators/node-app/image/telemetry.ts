import { hash } from 'node:crypto';

import { type Tree, parseJson, readJson } from '@nx/devkit';
import { applyEdits, modify } from 'jsonc-parser';

import {
  type ComposeService,
  addComposeService,
  addToComposeServices,
  asRecord,
  composePath,
} from '../../compose.ts';
import type { App } from '../node-app.ts';
import { isWrittenService } from './compose-service.ts';
import { addSwitches, laptopSwitches } from './stack-switches.ts';

const profile = 'telemetry';
const database = 'telemetry-clickhouse';
const collector = 'telemetry-collector';
const mcp = 'telemetry-mcp';

const portVariable = 'TELEMETRY_MCP_PORT';
const firstPort = 28500;

/** The OTLP endpoint of the collector for a container of the stack. */
export const collectorEndpoint = `http://${collector}:4318`;

/** The names by which a laptop and a test reach the MCP server. */
export const allowedHosts = `127.0.0.1:*,localhost:*,${mcp}:*`;

const credentials = { CLICKHOUSE_USER: 'otel', CLICKHOUSE_PASSWORD: 'otel' };

/** The tables in which ClickHouse logs its own work. */
const ownLogs = [
  'query_log',
  'query_thread_log',
  'query_views_log',
  'trace_log',
  'metric_log',
  'asynchronous_metric_log',
  'text_log',
  'part_log',
  'processors_profile_log',
  'latency_log',
  'error_log',
  'query_metric_log',
  'session_log',
  'opentelemetry_span_log',
  'asynchronous_insert_log',
  'backup_log',
  'blob_storage_log',
  'background_schedule_pool_log',
];

const serverConfig = `<clickhouse>
  <max_server_memory_usage>450000000</max_server_memory_usage>
  <mark_cache_size>67108864</mark_cache_size>
  <uncompressed_cache_size>0</uncompressed_cache_size>
${ownLogs.map((table) => `  <${table} remove="1"/>\n`).join('')}</clickhouse>
`;

const usersConfig = `<clickhouse>
  <profiles>
    <default>
      <max_threads>2</max_threads>
      <max_block_size>8192</max_block_size>
    </default>
  </profiles>
</clickhouse>
`;

const healthcheck = (
  test: string[],
  start_interval: string,
): Record<string, unknown> => ({
  test: ['CMD', ...test],
  interval: '5s',
  start_period: '60s',
  start_interval,
});

const afterDatabase = {
  depends_on: { [database]: { condition: 'service_healthy' } },
};

/** ClickStack without its UI (ADR 0043 decision 9): the settings are those of the probe that measured it. */
const services: ComposeService[] = [
  {
    name: database,
    generator: 'node-app',
    profile,
    comment:
      'Never lower mem_limit: at 256m ClickHouse loses data while its health check passes.',
    volumes: [database],
    configs: {
      [`${database}-server`]: serverConfig,
      [`${database}-users`]: usersConfig,
    },
    definition: {
      image: 'clickhouse/clickhouse-server:latest-alpine',
      mem_limit: '512m',
      environment: credentials,
      configs: [
        {
          source: `${database}-server`,
          target: '/etc/clickhouse-server/config.d/telemetry.xml',
        },
        {
          source: `${database}-users`,
          target: '/etc/clickhouse-server/users.d/telemetry.xml',
        },
      ],
      volumes: [`${database}:/var/lib/clickhouse`],
      healthcheck: healthcheck(
        ['wget', '-qO-', 'http://127.0.0.1:8123/ping'],
        '500ms',
      ),
    },
  },
  {
    name: collector,
    generator: 'node-app',
    profile,
    definition: {
      image: 'clickhouse/clickstack-otel-collector:2',
      mem_limit: '256m',
      environment: {
        CLICKHOUSE_ENDPOINT: `tcp://${database}:9000?dial_timeout=10s`,
        ...credentials,
        HYPERDX_OTEL_EXPORTER_CLICKHOUSE_DATABASE: 'default',
        HYPERDX_OTEL_EXPORTER_LOGS_TTL: '168h',
        HYPERDX_OTEL_EXPORTER_TRACES_TTL: '168h',
        HYPERDX_OTEL_BATCH_TIMEOUT: '1s',
        HYPERDX_LOG_LEVEL: 'warn',
      },
      ...afterDatabase,
      healthcheck: healthcheck(
        ['wget', '-q', '--spider', 'http://127.0.0.1:13133/'],
        '500ms',
      ),
    },
  },
  {
    name: mcp,
    generator: 'node-app',
    profile,
    comment:
      'It has no sign-in, so it stays on 127.0.0.1, and CLICKHOUSE_MCP_ALLOWED_HOSTS keeps web pages out.',
    definition: {
      image: 'ghcr.io/clickhouse/mcp-clickhouse:latest',
      mem_limit: '256m',
      environment: {
        CLICKHOUSE_HOST: database,
        CLICKHOUSE_PORT: '8123',
        CLICKHOUSE_SECURE: 'false',
        ...credentials,
        CLICKHOUSE_MCP_SERVER_TRANSPORT: 'http',
        CLICKHOUSE_MCP_BIND_HOST: '0.0.0.0',
        CLICKHOUSE_MCP_AUTH_DISABLED: 'true',
        CLICKHOUSE_MCP_ALLOWED_HOSTS: allowedHosts,
        CLICKHOUSE_MCP_MAX_RESULT_BYTES: '65536',
      },
      ports: [`127.0.0.1:\${${portVariable}:-0}:8000`],
      ...afterDatabase,
      healthcheck: healthcheck(
        [
          'python',
          '-c',
          "import urllib.request as u; u.urlopen('http://127.0.0.1:8000/health')",
        ],
        '1s',
      ),
    },
  },
];

/** Adds the telemetry of the workspace, its switches and the MCP entry of an agent. Returns what to do by hand. */
export function addTelemetry(tree: Tree): string[] {
  for (const service of services) addComposeService(tree, service);
  const port = mcpPort(tree);
  addSwitches(tree, profile, `${portVariable}=${port}\n`);
  return addMcpEntry(tree, port);
}

/**
 * The port that the root env files have, or a first one from the name of the
 * root package, which every clone has: two workspaces can run at once.
 */
function mcpPort(tree: Tree): string {
  const { [portVariable]: port = '' } = laptopSwitches(tree);
  if (port !== '') return port;
  const { name = '' } = readJson<{ name?: string }>(tree, 'package.json');
  const number = Number.parseInt(hash('sha256', name).slice(0, 8), 16);
  return String(firstPort + (number % 1000));
}

const mcpPath = '.mcp.json';

function addMcpEntry(tree: Tree, port: string): string[] {
  const entry = { type: 'http', url: `http://127.0.0.1:${port}/mcp` };
  const config = readMcpConfig(tree);
  const { mcpServers = {} } = config ?? {};
  const entries = asRecord(mcpServers);
  if (config === undefined || entries === undefined) {
    return [
      `${mcpPath} is no JSON object with a map of mcpServers, so it stays. By hand: give its mcpServers ${JSON.stringify({ [profile]: entry })}`,
    ];
  }
  if (Object.hasOwn(entries, profile)) return [];
  const text = tree.read(mcpPath, 'utf-8') ?? '';
  const edits = modify(text, ['mcpServers', profile], entry, {
    formattingOptions: { insertSpaces: true, tabSize: 2 },
    // A key at the end would take the comment of the last line.
    getInsertionIndex: () => 0,
  });
  tree.write(mcpPath, applyEdits(text, edits));
  return [];
}

function readMcpConfig(tree: Tree): Record<string, unknown> | undefined {
  const text = tree.read(mcpPath, 'utf-8') ?? '';
  if (text.trim() === '') return {};
  try {
    return asRecord(parseJson<object>(text));
  } catch {
    // parseJson throws a plain Error, for text that is not JSON only.
    return undefined;
  }
}

/**
 * Lets the service of an app start the telemetry: `serve` starts the service
 * that it names and what that depends on. Returns what to do by hand when
 * compose.yml has no place for it.
 */
export function connectTelemetry(
  tree: Tree,
  app: Pick<App, 'projectRoot' | 'name'>,
): string | undefined {
  const additions = {
    [app.name]: {
      depends_on: {
        [collector]: { condition: 'service_healthy', required: false },
        [mcp]: { condition: 'service_started', required: false },
      },
    },
  };
  if (isWrittenService(tree, app) && addToComposeServices(tree, additions)) {
    return undefined;
  }
  return `${composePath} has no service ${app.name} as node-app writes it for ${app.projectRoot}, so serve does not start the telemetry. By hand: give the service these keys: ${JSON.stringify(additions)}`;
}
