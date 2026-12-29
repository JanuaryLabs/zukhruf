import { type Tree, parseJson } from '@nx/devkit';
import { applyEdits, modify } from 'jsonc-parser';

import {
  type ComposeService,
  addComposeService,
  addToComposeServices,
  asRecord,
  composePath,
  readComposeServices,
} from '../../compose.ts';
import { hostPort } from '../../host-port.ts';
import type { App } from '../node-app.ts';
import { isWrittenService } from './compose-service.ts';
import { addSwitches } from './stack-switches.ts';

const profile = 'telemetry';
const database = 'telemetry-clickhouse';
const collector = 'telemetry-collector';
const mcp = 'telemetry-mcp';

export const mcpPortVariable = 'TELEMETRY_MCP_PORT';
export const uiPortVariable = 'TELEMETRY_UI_PORT';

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

type SourceId = 'traces' | 'logs' | 'metrics';

/** What ClickStack stores of a source: a column or an SQL expression for each part of a row. */
interface ViewerSource {
  name: string;
  kind: 'trace' | 'log' | 'metric';
  from: { databaseName: string; tableName: string };
  logSourceId?: SourceId;
  traceSourceId?: SourceId;
  metricSourceId?: SourceId;
  [setting: string]: unknown;
}

/** The tables of the collector, as the form of ClickStack saves them. */
const viewerSources: Record<SourceId, ViewerSource> = {
  traces: {
    name: 'Traces',
    kind: 'trace',
    from: { databaseName: 'default', tableName: 'otel_traces' },
    timestampValueExpression: 'Timestamp',
    displayedTimestampValueExpression: 'Timestamp',
    implicitColumnExpression: 'SpanName',
    defaultTableSelectExpression:
      'Timestamp, ServiceName as service, StatusCode as level, round(Duration / 1e6) as duration, SpanName',
    eventAttributesExpression: 'SpanAttributes',
    serviceNameExpression: 'ServiceName',
    resourceAttributesExpression: 'ResourceAttributes',
    durationExpression: 'Duration',
    durationPrecision: 9,
    parentSpanIdExpression: 'ParentSpanId',
    spanIdExpression: 'SpanId',
    spanKindExpression: 'SpanKind',
    spanNameExpression: 'SpanName',
    traceIdExpression: 'TraceId',
    statusCodeExpression: 'StatusCode',
    statusMessageExpression: 'StatusMessage',
    spanEventsValueExpression: 'Events',
    logSourceId: 'logs',
    metricSourceId: 'metrics',
  },
  logs: {
    name: 'Logs',
    kind: 'log',
    from: { databaseName: 'default', tableName: 'otel_logs' },
    timestampValueExpression: 'Timestamp',
    displayedTimestampValueExpression: 'Timestamp',
    implicitColumnExpression: 'Body',
    defaultTableSelectExpression:
      'Timestamp, ServiceName as service, SeverityText as level, Body',
    eventAttributesExpression: 'LogAttributes',
    serviceNameExpression: 'ServiceName',
    resourceAttributesExpression: 'ResourceAttributes',
    bodyExpression: 'Body',
    severityTextExpression: 'SeverityText',
    spanIdExpression: 'SpanId',
    traceIdExpression: 'TraceId',
    traceSourceId: 'traces',
    metricSourceId: 'metrics',
  },
  metrics: {
    name: 'Metrics',
    kind: 'metric',
    from: { databaseName: 'default', tableName: '' },
    timestampValueExpression: 'TimeUnix',
    resourceAttributesExpression: 'ResourceAttributes',
    metricTables: {
      gauge: 'otel_metrics_gauge',
      histogram: 'otel_metrics_histogram',
      sum: 'otel_metrics_sum',
      summary: 'otel_metrics_summary',
      'exponential histogram': '',
    },
  },
};

const viewerConnection = {
  id: 'local',
  name: 'Local',
  username: credentials.CLICKHOUSE_USER,
  password: credentials.CLICKHOUSE_PASSWORD,
};

/** The script from which the page of ClickStack reads its settings. */
const viewerSettings = `window.__ENV = {
  NEXT_PUBLIC_HDX_LOCAL_DEFAULT_CONNECTIONS: JSON.stringify([
    { ...${JSON.stringify(viewerConnection)}, host: location.origin },
  ]),
  NEXT_PUBLIC_HDX_LOCAL_DEFAULT_SOURCES: JSON.stringify(${JSON.stringify(
    Object.entries(viewerSources).map(([id, source]) => ({
      id,
      connection: viewerConnection.id,
      ...source,
    })),
    null,
    2,
  )}),
};`;

const refusal = (header: string, value: string, answer: string) => `    <rule>
      <headers><${header}>${value}</${header}></headers>
      <handler>
        <type>static</type>
        <status>403</status>
        <response_content>${answer}</response_content>
      </handler>
    </rule>
`;

/** ClickHouse takes the first rule that matches. */
const refusals = [
  refusal('Sec-Fetch-Site', 'cross-site', 'Another site may not read this.'),
  // A domain name that leads to 127.0.0.1 is DNS rebinding.
  refusal(
    'Host',
    String.raw`regex:.*([A-Za-z].*\.|\..*[A-Za-z]).*`,
    'Open it at 127.0.0.1.',
  ),
].join('');

/** Compose interpolates a $ in this text. */
const viewerConfig = `<clickhouse>
  <http_handlers>
${refusals}    <rule>
      <url>/__ENV.js</url>
      <methods>GET</methods>
      <handler>
        <type>static</type>
        <content_type>application/javascript</content_type>
        <response_content><![CDATA[${viewerSettings}]]></response_content>
      </handler>
    </rule>
    <defaults/>
  </http_handlers>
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

/** portless compose moves the port of each service that it routes, and .mcp.json and the address of the viewer name a fixed one. */
const notRouted = { 'portless.enable': 'false' };

/** What gives the database of the telemetry its UI. */
export const viewer = {
  service: database,
  comment:
    'Never lower mem_limit: at 256m ClickHouse loses data while its health check passes. Its password is public, so the port stays on 127.0.0.1, and viewer.xml keeps web pages out.',
  config: { name: `${database}-viewer`, content: viewerConfig },
  mount: {
    source: `${database}-viewer`,
    target: '/etc/clickhouse-server/config.d/viewer.xml',
  },
  port: `127.0.0.1:\${${uiPortVariable}:-0}:8123`,
  labels: notRouted,
};

const afterDatabase = {
  depends_on: { [database]: { condition: 'service_healthy' } },
};

/** ClickStack, whose UI ClickHouse serves at /clickstack (ADR 0043 decision 9): the settings are those of the probes that measured it. */
const services: ComposeService[] = [
  {
    name: database,
    generator: 'node-app',
    profile,
    comment: viewer.comment,
    volumes: [database],
    configs: {
      [`${database}-server`]: serverConfig,
      [`${database}-users`]: usersConfig,
      [viewer.config.name]: viewer.config.content,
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
        viewer.mount,
      ],
      ports: [viewer.port],
      labels: viewer.labels,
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
        HYPERDX_OTEL_EXPORTER_METRICS_TTL: '168h',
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
      ports: [`127.0.0.1:\${${mcpPortVariable}:-0}:8000`],
      labels: notRouted,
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

/** Adds the services of the telemetry and turns them on. The list is empty: the released migration add-local-telemetry spreads it. */
export function addTelemetry(tree: Tree): string[] {
  for (const service of services) addComposeService(tree, service);
  addSwitches(tree, profile, '');
  return [];
}

/** Gives the MCP server and the viewer their ports of this machine, and an agent the entry that names the first. Returns what to do by hand. */
export async function publishTelemetry(tree: Tree): Promise<string[]> {
  const port = await hostPort(tree, {
    variable: mcpPortVariable,
    written: mcpEntryPort(tree),
    project: 'the MCP server of the telemetry',
  });
  addSwitches(tree, profile, `${mcpPortVariable}=${port}\n`);
  // After the switch above, because a draw leaves out the ports of the root env files.
  addSwitches(tree, profile, `${uiPortVariable}=${await viewerPort(tree)}\n`);
  return addMcpEntry(tree, port);
}

/** The port of this machine that the viewer has or gets. */
export const viewerPort = (tree: Tree): Promise<number> =>
  hostPort(tree, {
    variable: uiPortVariable,
    project: 'the viewer of the telemetry',
  });

/** Keeps portless compose off the MCP server that is there. Returns what to do by hand. */
export function keepMcpPort(tree: Tree): string | undefined {
  const service = asRecord(readComposeServices(tree)[mcp]);
  if (
    service === undefined ||
    addToComposeServices(tree, { [mcp]: { labels: notRouted } })
  )
    return undefined;
  const { labels } = service;
  if (
    Array.isArray(labels) &&
    labels.some((label) => String(label).startsWith('portless.enable='))
  )
    return undefined;
  return `${mcp} in ${composePath} has an anchor or labels that are no map, so it stays, and portless compose moves the port that ${mcpPath} names. By hand: give it the label portless.enable=false`;
}

const mcpPath = '.mcp.json';

/** The port of this machine that the entry of an agent names, or undefined when it names none. */
function mcpEntryPort(tree: Tree): number | undefined {
  const { url } =
    asRecord(asRecord(readMcpConfig(tree)?.['mcpServers'])?.[profile]) ?? {};
  const port = /^http:\/\/(?:127\.0\.0\.1|localhost):(\d+)\/mcp$/.exec(
    String(url),
  );
  return port ? Number(port[1]) : undefined;
}

function addMcpEntry(tree: Tree, port: number): string[] {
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
