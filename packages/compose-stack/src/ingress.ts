import type { Compose } from '@json-types/compose';

import { type PublishedPorts, STACK_NETWORK } from './model.ts';
import { STACK_ADDRESSES } from './subnets.ts';

export const INGRESS = 'ingress';

export const INGRESS_PORT = 3128;

/** The ingress of each stack is on it, for its port on the host. It belongs to no owner, and no stack removes it. */
export const OUTSIDE_NETWORK = 'compose-stack-outside';

/** It holds squid 7.7: the tag keeps the version that Ubuntu 26.04 came out with (ADR 0005). */
const IMAGE =
  'ubuntu/squid:7.2-26.04@sha256:51e524f1b8c72b5ce15c288ba0b1618771cee09dc1a317b0dd7d81dc4f441312';

const CONFIG = 'compose-stack-ingress';

/** The model with the one way into the stack: a proxy that passes only `published` (ADR 0005). */
export function withIngress(
  stack: Compose,
  {
    published,
    labels,
  }: { published: PublishedPorts; labels: Readonly<Record<string, string>> },
): Compose {
  return {
    ...stack,
    services: {
      ...stack.services,
      [INGRESS]: {
        image: IMAGE,
        // Not through pebble, the init of the image, which keeps the access log to itself.
        entrypoint: [
          '/usr/local/bin/entrypoint.sh',
          '-f',
          '/etc/squid/squid.conf',
          '-NYC',
        ],
        configs: [{ source: CONFIG, target: '/etc/squid/squid.conf' }],
        networks: { [STACK_NETWORK]: null, outside: null },
        ports: [{ target: INGRESS_PORT, host_ip: '127.0.0.1' }],
        // The image has perl and no squidclient, curl or nc.
        healthcheck: {
          test: [
            'CMD',
            'perl',
            '-MIO::Socket::INET',
            '-e',
            `IO::Socket::INET->new("127.0.0.1:${INGRESS_PORT}") or exit 1`,
          ],
          interval: '30s',
          start_period: '30s',
          start_interval: '250ms',
        },
        labels: { ...labels },
      },
    },
    networks: {
      ...stack.networks,
      outside: { external: true, name: OUTSIDE_NETWORK },
    },
    configs: {
      ...stack.configs,
      [CONFIG]: { content: squidConf(published) },
    },
  };
}

function squidConf(published: PublishedPorts): string {
  return [
    `http_port ${INGRESS_PORT}`,
    // The DNS of Docker looks for the name of a service that does not run
    // outside, so without this a request could go to a host on the internet.
    `acl stack dst ${STACK_ADDRESSES}`,
    // A pair for each service, because two lists would pass the port of one on another.
    // Without -n, squid asks the DNS for the name of an IP address.
    ...[...published].flatMap(([service, ports], index) => [
      `acl service${index} dstdomain -n ${service}`,
      `acl ports${index} port ${ports.join(' ')}`,
      `http_access allow service${index} ports${index} stack`,
    ]),
    'http_access deny all',
    'forwarded_for transparent',
    'via off',
    // squid adds max-age to an absolute-form request whose Cache-Control has no
    // max-age or no-cache: drop squid's header and send the client's own.
    'acl sent_cache_control req_header Cache-Control .',
    'request_header_access Cache-Control deny all',
    `request_header_add Cache-Control "%'>h{Cache-Control}" sent_cache_control`,
    'cache deny all',
    'access_log stdio:/dev/stdout',
    'cache_log stdio:/dev/stderr',
    'pid_filename none',
    '',
  ].join('\n');
}
