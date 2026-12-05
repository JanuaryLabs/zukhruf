import { SocketAddress, isIPv6 } from 'node:net';

/**
 * Each `host:port` where the engine published the port of a service container
 * of a testbed of this process, from the time the testbed reads the port: a
 * dedicated server's until its removal, a shared server's for the life of the
 * process. The guard of the msw area lets this process connect to each of
 * them (ADR 0029, amendment of 2026-12-05). The module imports nothing else,
 * so the msw area does not load the Docker code.
 */
class PublishedPorts {
  readonly #keys = new Set<string>();

  add({ host, port }: { host: string; port: number }): void {
    this.#keys.add(key(host, port));
  }

  delete({ host, port }: { host: string; port: number }): void {
    this.#keys.delete(key(host, port));
  }

  has(address: string, port: number): boolean {
    return this.#keys.has(key(address, port));
  }
}

/** One text for each address: `SocketAddress` writes an IPv6 address in its short form, in lower case. */
function key(address: string, port: number): string {
  const { address: canonical } = new SocketAddress({
    address,
    family: isIPv6(address) ? 'ipv6' : 'ipv4',
  });
  return `${canonical} ${port}`;
}

export const publishedPorts = new PublishedPorts();
