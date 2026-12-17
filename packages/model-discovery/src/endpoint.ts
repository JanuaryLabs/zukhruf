import type { ProcessListeners } from './process-listeners.ts';

/** Where a served discoverer finds its servers: one origin, or each listener of its own programs. */
export type Endpoint =
  | { readonly kind: 'fixed'; readonly origin: string }
  | { readonly kind: 'listening'; readonly listeners: ProcessListeners };

/** A wildcard address is asked at the loopback address of its family. */
const loopback: ReadonlyMap<string, string> = new Map([
  ['*', '127.0.0.1'],
  ['0.0.0.0', '127.0.0.1'],
  ['[::]', '[::1]'],
]);

/**
 * The origin of each server that the endpoint names, each port once: a
 * listener's own address, or loopback for a wildcard one. A port with an IPv4
 * and an IPv6 listener is asked at 127.0.0.1.
 */
export async function origins(
  endpoint: Endpoint,
  programs: ReadonlySet<string>,
  signal: AbortSignal,
): Promise<string[]> {
  if (endpoint.kind === 'fixed') return [endpoint.origin];
  const hosts = new Map<number, string>();
  for (const { address, port } of await endpoint.listeners.list(
    programs,
    signal,
  )) {
    const host = loopback.get(address) ?? address;
    if (!hosts.has(port) || host === '127.0.0.1') hosts.set(port, host);
  }
  return Array.from(hosts, ([port, host]) => `http://${host}:${port}`);
}
