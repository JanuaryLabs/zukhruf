import { type Tree, formatFiles } from '@nx/devkit';
import { YAMLMap, isMap, isSeq, parseDocument, stringify } from 'yaml';

import {
  ComposeFileError,
  addToComposeServices,
  asRecord,
  composePath,
  readComposeServices,
} from '../../generators/compose.ts';
import { addEnvEntry } from '../../generators/env-file.ts';
import {
  uiPortVariable,
  viewer,
  viewerPort,
} from '../../generators/node-app/image/telemetry.ts';
import { commentBefore } from './written-before-viewer.ts';

const name = 'add-trace-viewer';

const asWritten = { schema: 'failsafe' } as const;

/**
 * #11951, ADR 0043 decision 9: ClickHouse of the local telemetry serves the UI
 * of ClickStack on a drawn port of this machine.
 */
export default async function addTraceViewer(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const text = tree.read(composePath, 'utf-8') ?? '';
  if (!text.includes(viewer.service)) return { nextSteps: [] };
  let service: Record<string, unknown> | undefined;
  try {
    service = asRecord(readComposeServices(tree)[viewer.service]);
  } catch (error) {
    if (!(error instanceof ComposeFileError)) throw error;
    return { nextSteps: [byHand(error.message)] };
  }
  if (service === undefined || mountsViewer(service)) return { nextSteps: [] };

  const next = withViewer(tree, text);
  if (next === undefined)
    return {
      nextSteps: [
        byHand(
          `${viewer.service} in ${composePath} is not as node-app wrote it (its configs, ports or labels, or an anchor), so it stays`,
        ),
      ],
    };
  tree.write(composePath, next);
  // Not addSwitches: it would turn on a telemetry that a person turned off.
  const port = await viewerPort(tree);
  for (const path of ['.env.example', '.env'])
    if (tree.exists(path))
      addEnvEntry(tree, path, uiPortVariable, String(port));
  await formatFiles(tree);
  return { nextSteps: [] };
}

const mountsViewer = ({ configs }: Record<string, unknown>): boolean =>
  Array.isArray(configs) &&
  configs.some(
    (mount) =>
      mount === viewer.config.name ||
      asRecord(mount)?.['source'] === viewer.config.name,
  );

const byHand = (cause: string): string =>
  `${name}: ${cause}. To read the traces in a browser, merge these keys into ${composePath}, and give ${uiPortVariable} a free port in the root .env.example and .env: ${JSON.stringify(
    {
      services: {
        [viewer.service]: {
          configs: [viewer.mount],
          ports: [viewer.port],
          labels: viewer.labels,
        },
      },
      configs: { [viewer.config.name]: { content: viewer.config.content } },
    },
  )}`;

/** compose.yml with the viewer where node-app writes it, or undefined when an edit would lose or repeat what a person wrote. */
function withViewer(tree: Tree, text: string): string | undefined {
  // With no key to add, it says whether the file can be edited.
  if (!addToComposeServices(tree, { [viewer.service]: {} })) return undefined;
  const document = parseDocument(text, asWritten);
  const services = document.get('services', true);
  const service = document.getIn(['services', viewer.service], true);
  const contents = document.get('configs', true);
  if (!isMap(services) || !isMap(service) || !isMap(contents)) return undefined;
  const mounts = service.get('configs', true);
  const ports = service.get('ports', true);
  const labels = service.get('labels', true);
  if (
    !isSeq(mounts) ||
    (ports !== undefined && !isSeq(ports)) ||
    (labels !== undefined && !isMap(labels)) ||
    // An alias would get the keys too, and a merge key can hold them already.
    [services, service, contents, mounts, ports, labels].some(
      (node) => node?.anchor !== undefined,
    ) ||
    service.has('<<') ||
    contents.has(viewer.config.name) ||
    String(mounts).includes(viewer.mount.target) ||
    /\b8123\b/.test(String(ports))
  )
    return undefined;

  const added = parseDocument<YAMLMap, false>(
    stringify(
      {
        mount: viewer.mount,
        port: viewer.port,
        service: { ports: [viewer.port], labels: viewer.labels },
        labels: viewer.labels,
        configs: { [viewer.config.name]: { content: viewer.config.content } },
      },
      { lineWidth: 0, aliasDuplicateObjects: false },
    ),
    asWritten,
  );
  const missing = (part: string, own: YAMLMap) => {
    const node: unknown = added.get(part, true);
    return isMap(node) ? node.items.filter(({ key }) => !own.has(key)) : [];
  };
  mounts.add(added.get('mount', true));
  ports?.add(added.get('port', true));
  labels?.items.push(...missing('labels', labels));
  const place =
    service.items.findIndex(({ key }) => String(key) === 'configs') + 1;
  service.items.splice(place, 0, ...missing('service', service));
  contents.items.push(...missing('configs', contents));
  return document
    .toString({ lineWidth: 0, flowCollectionPadding: false })
    .replace(`${commentBefore}\n`, () => `${viewer.comment}\n`);
}
