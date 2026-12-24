import type { Service } from '@json-types/compose';

/** A service that runs the echo server on `ports`. The file with it needs `ECHO_CONFIGS`. */
export function echoService(ports: readonly number[]): Service {
  return {
    image: 'node:26-alpine',
    init: true,
    command: ['node', '/echo-server.ts', ...ports.map(String)],
    configs: [{ source: 'echo', target: '/echo-server.ts' }],
    healthcheck: {
      test: ['CMD', 'nc', '-z', '127.0.0.1', String(ports.at(-1))],
      interval: '30s',
      start_period: '30s',
      start_interval: '250ms',
    },
  };
}

export const ECHO_CONFIGS = {
  echo: { file: new URL('./echo-server.ts', import.meta.url).pathname },
};
