import { SocketAddress, isIPv6 } from 'node:net';

/**
 * A set of `host:port` of engine hosts that the guard of the msw area lets
 * this process connect to (ADR 0029). The module imports nothing else, so the
 * msw area does not load the Docker code.
 */
class HostPorts {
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

/**
 * Each `host:port` where the engine published the port of a service container
 * of a testbed of this process, from the time the testbed reads the port: a
 * dedicated server's until its removal, a shared server's for the life of the
 * process (ADR 0029, amendment of 2026-12-05).
 */
export const publishedPorts = new HostPorts();

/**
 * Each `host:port` where the SSH connections of this process to the host of
 * an SSH engine of its testbeds connect, from before the first connect, for
 * the life of the process: the guard passes them as the socket of an engine
 * on this machine, which is no TCP connection (ADR 0029, amendment of
 * 2026-12-06).
 */
export const engineEndpoints = new HostPorts();
