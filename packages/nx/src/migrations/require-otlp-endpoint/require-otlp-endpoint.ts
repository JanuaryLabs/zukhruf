import { type Tree, joinPathFragments } from '@nx/devkit';

import {
  deployTfEnv,
  envMarker,
  infraRoot,
  moduleCalls,
  otlpEndpointByHand,
  otlpEndpointEnvExample,
  otlpEndpointStackEnv,
  otlpEndpointTfEnv,
  otlpEndpointVariable,
  setsOtlpEndpoint,
  stackCall,
} from '../../generators/dokploy/files.ts';
import { nodeAppRoots } from '../workspace.ts';
import { requireInBackends } from './backend.ts';
import {
  applyCall,
  registryTfEnv,
} from './written-before-required-endpoint.ts';

const name = 'require-otlp-endpoint';

const environments = `${infraRoot}/src/environments`;
const production = `${environments}/production`;
const mainPath = `${production}/main.tf`;
const variablesPath = `${production}/variables.tf`;
const envExamplePath = `${infraRoot}/.env.example`;
const deployPath = '.github/workflows/deploy.yml';

const markerLine = `    ${envMarker}\n`;

/** #11746: a backend requires OTEL_EXPORTER_OTLP_ENDPOINT, so production names its collector. */
export default async function requireOtlpEndpoint(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  if (nodeAppRoots(tree).length === 0) return { nextSteps: [] };
  const backends = await requireInBackends(tree);
  const infra = [
    ...requireInProduction(tree),
    ...otherEnvironmentsWithout(tree),
  ].map((step) => `${name}: ${step}`);
  return { nextSteps: [...backends.nextSteps, ...infra] };
}

/** Only production is a folder that dokploy wrote, so the others are for a person to change. */
function otherEnvironmentsWithout(tree: Tree): string[] {
  return tree
    .children(environments)
    .map((environment) => `${environments}/${environment}/main.tf`)
    .filter((path) => {
      const main = tree.read(path, 'utf-8');
      return (
        path !== mainPath &&
        main !== null &&
        moduleCalls(main).some(
          (call) =>
            /^\s*source\s*=\s*".*dokploy-stack/m.test(call) &&
            !setsOtlpEndpoint(call),
        )
      );
    })
    .map(
      (path) =>
        `${path} calls dokploy-stack without OTEL_EXPORTER_OTLP_ENDPOINT, so it stays as it is, and a backend that requires the endpoint stops at its start there. By hand: add OTEL_EXPORTER_OTLP_ENDPOINT to the env of that call, with the URL of the OTLP collector`,
    );
}

/** The infra of dokploy takes the endpoint from a variable with no default, and deploy.yml gives it. */
function requireInProduction(tree: Tree): string[] {
  const main = tree.read(mainPath, 'utf-8');
  if (main === null) return [];
  const call = stackCall(main);
  if (call !== undefined && setsOtlpEndpoint(call)) return [];
  const headersKey = 'OTEL_EXPORTER_OTLP_HEADERS';
  const readers = call?.includes(headersKey)
    ? []
    : nodeAppRoots(tree)
        .map((root) => joinPathFragments(root, 'src/env.ts'))
        .filter((path) => tree.read(path, 'utf-8')?.includes(headersKey));
  const headers =
    readers.length === 0
      ? []
      : [
          `${readers.join(' and ')} also ${readers.length === 1 ? 'reads' : 'read'} ${headersKey}, and module "stack" of ${mainPath} sets none, so a server that takes the two as a pair stops at its start in production. By hand: add ${headersKey} to the env of module "stack", from a sensitive variable that deploy.yml gives from a repository secret`,
        ];
  const variables = tree.read(variablesPath, 'utf-8');
  if (
    variables === null ||
    /^variable "otel_exporter_otlp_endpoint"/m.test(variables) ||
    !call?.includes(markerLine)
  ) {
    return [
      `module "stack" of ${mainPath} has no line "${envMarker}", or ${variablesPath} is gone or declares otel_exporter_otlp_endpoint already, so production stays as it is, and a backend that requires OTEL_EXPORTER_OTLP_ENDPOINT stops at its start there. ${otlpEndpointByHand}`,
      ...headers,
    ];
  }
  const stackEnv = otlpEndpointStackEnv.map((line) => `    ${line}\n`).join('');
  tree.write(
    mainPath,
    main.replace(call, () =>
      call.replace(markerLine, () => `${stackEnv}${markerLine}`),
    ),
  );
  tree.write(variablesPath, `${variables}${otlpEndpointVariable}`);
  const envExample = tree.read(envExamplePath, 'utf-8');
  if (envExample !== null) {
    tree.write(envExamplePath, `${envExample}${otlpEndpointEnvExample}`);
  }
  return [
    ...passInDeploy(tree),
    'set the repository variable OTEL_EXPORTER_OTLP_ENDPOINT to the URL of your OTLP collector (gh variable set OTEL_EXPORTER_OTLP_ENDPOINT --body <url>), and TF_VAR_otel_exporter_otlp_endpoint in infra/.env for a local preview. The next deploy fails at the plan until it is set',
    ...headers,
  ];
}

/** The two ends of the job infra that dokploy wrote, each up to the empty line after it, and what it writes now. */
const deployCalls = [
  { before: `${applyCall}\n`, after: `${applyCall}${deployTfEnv.public}\n` },
  {
    before: `${applyCall}${registryTfEnv}\n`,
    after: `${applyCall}${deployTfEnv.private}\n`,
  },
];

function passInDeploy(tree: Tree): string[] {
  const deploy = tree.read(deployPath, 'utf-8');
  const call = deployCalls.find(({ before }) => deploy?.includes(before));
  if (deploy === null || call === undefined) {
    return [
      `${deployPath} does not call tofu-apply.yml with the secrets that dokploy wrote, so it stays, and the next deploy fails at the plan. By hand: add ${otlpEndpointTfEnv} to the JSON of TF_ENV in the job that applies infra`,
    ];
  }
  tree.write(
    deployPath,
    deploy.replace(call.before, () => call.after),
  );
  return [];
}
