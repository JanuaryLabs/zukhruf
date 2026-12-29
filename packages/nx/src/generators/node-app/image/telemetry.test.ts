import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';

import { parseJson } from '@nx/devkit';
import { parse } from 'yaml';

import { test } from '@zukhruf/parameterized-test';

import { readComposeConfig } from '../../../testing/compose-config.ts';
import {
  fileContents,
  generatedFile,
  generatorTree,
} from '../../../testing/generator-tree.ts';
import { captureLogs } from '../../../testing/logger.ts';
import { asRecord } from '../../compose.ts';
import nodeAppGenerator from '../generator.ts';

const directory = 'apps/backend';
const telemetry = [
  'telemetry-clickhouse',
  'telemetry-collector',
  'telemetry-mcp',
];

interface Service {
  profiles?: string[];
  mem_limit?: string;
  labels?: Record<string, string>;
  environment: Record<string, string>;
  volumes?: { type: string; source: string; target: string }[];
  ports?: { host_ip: string; published: string; target: number }[];
  depends_on?: Record<string, { condition: string; required: boolean }>;
}

interface ComposeConfig {
  services: Record<string, Service>;
  configs: Record<string, { content: string }>;
}

interface ViewerSource {
  id: string;
  name: string;
  connection: string;
  logSourceId?: string;
  traceSourceId?: string;
  metricSourceId?: string;
}

/** What the page of the viewer reads after its script /__ENV.js of the config ran. */
function viewerSettings(config: string): {
  connections: { id: string; host: string }[];
  sources: ViewerSource[];
} {
  const script = /<!\[CDATA\[(.*)\]\]>/s.exec(config)?.[1] ?? '';
  const window: { __ENV?: Record<string, string> } = {};
  runInNewContext(script, {
    window,
    location: { origin: 'http://127.0.0.1:29001' },
  });
  const setting = (name: string) =>
    window.__ENV?.[`NEXT_PUBLIC_HDX_LOCAL_DEFAULT_${name}`] ?? '';
  return {
    connections: parseJson(setting('CONNECTIONS')),
    sources: parseJson(setting('SOURCES')),
  };
}

/** What Docker Compose starts from the files, with no variable of the shell. */
async function composeConfig(
  files: Record<string, string>,
  signal: AbortSignal,
): Promise<ComposeConfig> {
  const { json } = await readComposeConfig(files, signal);
  return parseJson<ComposeConfig>(json);
}

test('a laptop starts the telemetry, and the backend sends to its collector', async (t) => {
  const tree = generatorTree();
  tree.write(
    '.env.example',
    'TELEMETRY_MCP_PORT=29000\nTELEMETRY_UI_PORT=29001\n',
  );
  await nodeAppGenerator(tree, { directory });

  const { services, configs } = await composeConfig(
    {
      'compose.yml': generatedFile(tree, 'compose.yml'),
      '.env': generatedFile(tree, '.env'),
      [`${directory}/.env`]: generatedFile(tree, `${directory}/.env`),
    },
    t.signal,
  );

  assert.deepEqual(Object.keys(services).toSorted(), ['backend', ...telemetry]);
  for (const name of telemetry)
    assert.deepEqual(services[name]?.profiles, ['telemetry'], name);
  const { backend } = services;
  assert.equal(
    backend?.environment['OTEL_EXPORTER_OTLP_ENDPOINT'],
    'http://telemetry-collector:4318',
  );
  assert.deepEqual(backend.depends_on, {
    'telemetry-collector': { condition: 'service_healthy', required: false },
    'telemetry-mcp': { condition: 'service_started', required: false },
  });

  const clickhouse = services['telemetry-clickhouse'];
  assert.equal(Number(clickhouse?.mem_limit), 512 * 1024 * 1024);
  const maximum = /<max_server_memory_usage>(\d+)</.exec(
    configs['telemetry-clickhouse-server']?.content ?? '',
  );
  assert.ok(Number(maximum?.[1]) < Number(clickhouse?.mem_limit));
  assert.partialDeepStrictEqual(clickhouse?.volumes, [
    {
      type: 'volume',
      source: 'telemetry-clickhouse',
      target: '/var/lib/clickhouse',
    },
  ]);

  assert.partialDeepStrictEqual(clickhouse?.ports, [
    { host_ip: '127.0.0.1', published: '29001', target: 8123 },
  ]);
  assert.deepEqual(clickhouse?.labels, { 'portless.enable': 'false' });
  const { connections, sources } = viewerSettings(
    configs['telemetry-clickhouse-viewer']?.content ?? '',
  );
  assert.partialDeepStrictEqual(connections, [
    {
      host: 'http://127.0.0.1:29001',
      username: clickhouse.environment['CLICKHOUSE_USER'],
      password: clickhouse.environment['CLICKHOUSE_PASSWORD'],
    },
  ]);
  assert.deepEqual(
    sources.map(({ name }) => name),
    ['Traces', 'Logs', 'Metrics'],
  );
  const ids = new Set(sources.map(({ id }) => id));
  for (const source of sources) {
    assert.equal(source.connection, connections[0]?.id);
    const { logSourceId, traceSourceId, metricSourceId } = source;
    for (const id of [logSourceId, traceSourceId, metricSourceId])
      if (id !== undefined) assert.ok(ids.has(id), `${source.name}: ${id}`);
  }
  const collector = services['telemetry-collector'];
  assert.equal(collector?.ports, undefined);
  assert.partialDeepStrictEqual(collector?.environment, {
    HYPERDX_OTEL_EXPORTER_LOGS_TTL: '168h',
    HYPERDX_OTEL_EXPORTER_TRACES_TTL: '168h',
    HYPERDX_OTEL_EXPORTER_METRICS_TTL: '168h',
  });
  const mcp = services['telemetry-mcp'];
  assert.partialDeepStrictEqual(mcp?.ports, [
    { host_ip: '127.0.0.1', published: '29000', target: 8000 },
  ]);
  assert.deepEqual(mcp?.labels, { 'portless.enable': 'false' });
  assert.equal(mcp.environment['CLICKHOUSE_MCP_MAX_RESULT_BYTES'], '65536');
  // The server reads only, unless this variable is there.
  assert.equal(mcp.environment['CLICKHOUSE_ALLOW_WRITE_ACCESS'], undefined);
});

test('a stack without the profile telemetry starts none of it, and compose.yml names no endpoint', async (t) => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory });

  const { services } = await composeConfig(
    {
      'compose.yml': generatedFile(tree, 'compose.yml'),
      '.env': 'COMPOSE_PROFILES=backend\n',
    },
    t.signal,
  );

  assert.deepEqual(Object.keys(services), ['backend']);
  assert.equal(
    services['backend']?.environment['OTEL_EXPORTER_OTLP_ENDPOINT'],
    undefined,
  );
});

test('production keeps the endpoint of its env file, and starts no telemetry', async (t) => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory });

  const { services } = await composeConfig(
    {
      'compose.yml': generatedFile(tree, 'compose.yml'),
      '.env': `COMPOSE_PROFILES=backend
BACKEND_IMAGE=ghcr.io/acme/backend:1
BACKEND_ENV_FILE=.env
OTEL_EXPORTER_OTLP_ENDPOINT=https://otlp.example.com
`,
    },
    t.signal,
  );

  assert.deepEqual(Object.keys(services), ['backend']);
  assert.equal(
    services['backend']?.environment['OTEL_EXPORTER_OTLP_ENDPOINT'],
    'https://otlp.example.com',
  );
});

test('a second app shares the telemetry of the first, and a second run changes nothing', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory });
  await nodeAppGenerator(tree, { directory: 'apps/worker' });
  const written = fileContents(tree);

  await nodeAppGenerator(tree, { directory: 'apps/worker' });

  assert.deepEqual(fileContents(tree), written);
  const services =
    asRecord(
      asRecord(parse(generatedFile(tree, 'compose.yml')))?.['services'],
    ) ?? {};
  assert.deepEqual(
    Object.keys(services).filter((name) => name.startsWith('telemetry')),
    telemetry,
  );
  assert.deepEqual(
    asRecord(services['worker'])?.['depends_on'],
    asRecord(services['backend'])?.['depends_on'],
  );
});

test('the telemetry that a person changed stays, and a service that he removed comes back', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory });
  const whole = generatedFile(tree, 'compose.yml');
  const mine = whole.replace('mem_limit: 512m', 'mem_limit: 2g # ours');
  const [start, end] = ['  # @zukhruf/nx', '\nvolumes:\n'].map((text) =>
    mine.lastIndexOf(text),
  );
  tree.write('compose.yml', mine.slice(0, start) + mine.slice(end));

  await nodeAppGenerator(tree, { directory });

  assert.deepEqual(parse(generatedFile(tree, 'compose.yml')), parse(mine));
  assert.match(generatedFile(tree, 'compose.yml'), /mem_limit: 2g # ours$/m);
});

test('a new workspace gets the MCP server of the telemetry for an agent', async () => {
  const tree = generatorTree();
  tree.write('.env.example', 'TELEMETRY_MCP_PORT=29000\n');

  await nodeAppGenerator(tree, { directory });

  assert.deepEqual(parseJson(generatedFile(tree, '.mcp.json')), {
    mcpServers: {
      telemetry: { type: 'http', url: 'http://127.0.0.1:29000/mcp' },
    },
  });
});

void test.each(
  [
    {
      volume: 'that another service mounts',
      own: 'services:\n  grafana:\n    image: grafana/otel-lgtm\n    volumes:\n      - telemetry-clickhouse:/data\nvolumes:\n  telemetry-clickhouse:\n',
    },
    {
      volume: 'that another service mounts in the long form',
      own: 'services:\n  grafana:\n    image: grafana/otel-lgtm\n    volumes:\n      - { type: volume, source: telemetry-clickhouse, target: /data }\nvolumes:\n  telemetry-clickhouse: {}\n',
    },
    {
      volume: 'with a name of its own',
      own: 'volumes:\n  telemetry-clickhouse:\n    name: my-clickhouse\n',
    },
  ],
  ({ volume, own }) =>
    test(`a volume telemetry-clickhouse ${volume} stops node-app, with what to do by hand`, async () => {
      const tree = generatorTree();
      tree.write('compose.yml', own);

      await assert.rejects(nodeAppGenerator(tree, { directory }), {
        message:
          'compose.yml cannot get the service telemetry-clickhouse, because it has a volume telemetry-clickhouse that node-app did not write. Add the service by hand, with a volume of another name.',
      });
    }),
);

test('the comments of an .mcp.json stay with their servers', async () => {
  const tree = generatorTree();
  tree.write('.env.example', 'TELEMETRY_MCP_PORT=29000\n');
  tree.write(
    '.mcp.json',
    '{\n  // Our servers.\n  "mcpServers": {\n    "docs": { "command": "docs-mcp" } // Read only.\n  }\n}\n',
  );

  await nodeAppGenerator(tree, { directory });

  const config = generatedFile(tree, '.mcp.json');
  assert.match(config, /\/\/ Our servers\.\n\s*"mcpServers"/);
  assert.match(config, /"docs-mcp" \} \/\/ Read only\./);
  assert.deepEqual(parseJson(config), {
    mcpServers: {
      docs: { command: 'docs-mcp' },
      telemetry: { type: 'http', url: 'http://127.0.0.1:29000/mcp' },
    },
  });
});

test('an .mcp.json keeps its other servers and keys, and gets the port of the committed switches', async () => {
  const tree = generatorTree();
  const own = {
    $schema: './mcp.schema.json',
    mcpServers: { docs: { command: 'npx', args: ['-y', 'docs-mcp'] } },
  };
  tree.write('.mcp.json', JSON.stringify(own));
  tree.write('.env.example', 'TELEMETRY_MCP_PORT=29000\n');

  await nodeAppGenerator(tree, { directory });

  assert.deepEqual(parseJson(generatedFile(tree, '.mcp.json')), {
    ...own,
    mcpServers: {
      ...own.mcpServers,
      telemetry: { type: 'http', url: 'http://127.0.0.1:29000/mcp' },
    },
  });
});

test('a server telemetry that a person wrote in .mcp.json stays', async () => {
  const tree = generatorTree();
  const own = '{ "mcpServers": { "telemetry": { "command": "ours" } } }\n';
  tree.write('.mcp.json', own);

  await nodeAppGenerator(tree, { directory });

  assert.deepEqual(parseJson(generatedFile(tree, '.mcp.json')), parseJson(own));
});

void test.each(['{ "mcpServers": ', '[]', '{ "mcpServers": [] }'], (own) =>
  test(`an .mcp.json with ${own} stays, and a warning has the entry`, async () => {
    const tree = generatorTree();
    tree.write('.env.example', 'TELEMETRY_MCP_PORT=29000\n');
    tree.write('.mcp.json', own);

    const { warn } = await captureLogs(() =>
      nodeAppGenerator(tree, { directory }),
    );

    assert.equal(generatedFile(tree, '.mcp.json').trim(), own.trim());
    assert.deepEqual(warn.flat(), [
      '.mcp.json is no JSON object with a map of mcpServers, so it stays. By hand: give its mcpServers {"telemetry":{"type":"http","url":"http://127.0.0.1:29000/mcp"}}',
    ]);
  }),
);

test('a clone with no root .env gets every switch of the example, not only the added one', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory });
  tree.delete('.env');

  await nodeAppGenerator(tree, { directory: 'apps/worker' });

  assert.equal(
    generatedFile(tree, '.env'),
    generatedFile(tree, '.env.example'),
  );
});
