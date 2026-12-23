import { isIPv6 } from 'node:net';

import type { Container } from '@zukhruf/docker';

/**
 * A container whose published port answers at `host`:`port` from this
 * machine, with no SSH channel: on 127.0.0.1 for an engine on this machine,
 * and on the address of the engine's host for an SSH engine (ADR 0049).
 */
export interface ServiceContainer {
  readonly container: Container;
  /** The address of the engine's host where the engine published the port. */
  readonly host: string;
  /** The port that the engine published on `host`. */
  readonly port: number;
}

/** A service container that one handle owns: `serve()` gives it, and its disposal removes the container. */
export class DedicatedServer implements ServiceContainer, AsyncDisposable {
  readonly container: Container;
  readonly host: string;
  readonly port: number;
  readonly #remove: () => Promise<void>;

  constructor(
    container: Container,
    { host, port }: { host: string; port: number },
    remove: () => Promise<void>,
  ) {
    this.container = container;
    this.host = host;
    this.port = port;
    this.#remove = remove;
  }

  /** Removes the container. */
  cleanup(): Promise<void> {
    return this.#remove();
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.cleanup();
  }
}

/** A service container that `reuse()` shares with the processes that use it at the same time. It has no disposal: this process uses it until it exits, and it ends with its last user. */
export class SharedServer implements ServiceContainer {
  readonly container: Container;
  readonly host: string;
  readonly port: number;

  constructor(
    container: Container,
    { host, port }: { host: string; port: number },
  ) {
    this.container = container;
    this.host = host;
    this.port = port;
  }
}

/** `host` as the host of a URL: an IPv6 address goes in brackets (RFC 3986, section 3.2.2). */
export const urlHost = (host: string): string =>
  isIPv6(host) ? `[${host}]` : host;
