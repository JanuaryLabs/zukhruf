import { AsyncLocalStorage } from 'node:async_hooks';
import { subscribe } from 'node:diagnostics_channel';
import { BlockList, Socket, isIP } from 'node:net';

import { Interceptor } from '@mswjs/interceptors';
import { WebSocketInterceptor } from '@mswjs/interceptors/WebSocket';
import { HttpRequestInterceptor } from '@mswjs/interceptors/http';
import { type AnyHandler, http, passthrough } from 'msw';
import {
  HandlersController,
  InMemoryHandlersController,
  InterceptorSource,
  type NetworkApi,
  NetworkReadyState,
  defineNetwork,
} from 'msw/experimental';

import { Latch } from '@zukhruf/async';

import { engineEndpoints, publishedPorts } from '../docker/published-ports.ts';
import { ChannelSource } from './channel.ts';

/** The msw network that every interception of a process shares. */
export type MswNetwork = NetworkApi<[InterceptorSource]>;

/** The handlers and the events of one interception. */
export type MswServer = Pick<
  MswNetwork,
  'events' | 'use' | 'resetHandlers' | 'restoreHandlers' | 'listHandlers'
>;

/** The events of msw's network come with the type `any`; this is what an emitter takes. */
type MswEvent = Parameters<MswServer['events']['emit']>[0];

export interface MswInterception extends AsyncDisposable {
  /** For `server.use()` in a part of the test, and for `server.events`. */
  server: MswServer;
  /** A clone of each request of its scope while it is open, in the order of arrival: the requests of the async context that opened it, and of a context made before any interception to a host that is not a loopback host or a published port of a testbed of this process (#6881, #7116, #7333). */
  requests: Request[];
  /** The URL of a preload for a child process. Give `preload.href` to the `--import` flag of a Node.js child, or put it in its `NODE_OPTIONS`. In the child, each HTTP request of `fetch`, `node:http`, `node:https` and undici goes to this interception: only its handlers answer it, `requests` records it, and a request that no handler answers fails in the child with a network error. A response body comes to the child chunk by chunk. After the close of the interception, each request of the child fails with a network error. The child gets no WebSocket connection (ADR 0058). */
  readonly preload: URL;
  /** Close the interception, and wait until each connection that the close closed has closed. The close of the last open interception of the process first waits until no socket of the process is connecting (ADR 0057). Rejects with a `NetConnectNotAllowedError` when the interception refused a connection. */
  cleanup: () => Promise<void>;
}

/** The interception refused a connection to an address that is not a loopback address. */
export class NetConnectNotAllowedError extends Error {
  override readonly name = 'NetConnectNotAllowedError';
  readonly code = 'ENETUNREACH';
  /** Each refused `address:port`. */
  readonly hosts: readonly string[];

  constructor(hosts: readonly string[]) {
    super(
      `Disallowed net connect for ${hosts.map((host) => `"${host}"`).join(', ')}`,
    );
    this.hosts = hosts;
  }
}

interface Open {
  handlers: HandlersController;
  server: MswServer;
  refused: Set<string>;
}

/** Every address that is not a loopback address. `::/0` would also hold each IPv4 address. */
const notLoopback = new BlockList();
notLoopback.addRange('0.0.0.0', '126.255.255.255', 'ipv4');
notLoopback.addRange('128.0.0.0', '255.255.255.255', 'ipv4');
notLoopback.addSubnet('2000::', 3, 'ipv6');
notLoopback.addSubnet('fc00::', 7, 'ipv6');

/** The origin of each HTTP request over a Unix socket or a Windows named pipe: the socket interceptor of @mswjs/interceptors 0.45.12 takes these connections too, and gives them the URL http://localhost/ (#5555). */
const ipcOrigin = 'http://localhost';

/** The loopback addresses: `127.0.0.0/8` and `::1`. */
const loopback = new BlockList();
loopback.addSubnet('127.0.0.0', 8, 'ipv4');
loopback.addAddress('::1', 'ipv6');

/** The interceptions that were opened in the async context: a test's own, from the call of `intercept()` on. */
const openedHere = new AsyncLocalStorage<readonly Open[]>();

/**
 * A request that passes by the interceptions: no interception answers or
 * records it. Each request to the IPC origin, so the engine requests of the
 * Docker fixtures reach the engine (#5555). And each request from a context
 * with no store to a loopback host (`localhost`, `127.0.0.0/8`, `::1`), such
 * as a test that opened no interception and requests its own local server
 * while another test that runs at the same time has one open (#7116), or to a
 * `host:port` that a testbed of this process published, where the servers of
 * an SSH engine answer instead of a loopback host (#7333).
 */
function passesBy(request: Request): boolean {
  const url = new URL(request.url);
  if (url.origin === ipcOrigin) return true;
  if (openedHere.getStore() !== undefined) return false;
  if (url.hostname === 'localhost') return true;
  const address = url.hostname.replace(/^\[(.*)\]$/, '$1');
  if (isIP(address) === 0) return false;
  return (
    loopback.check(address, 'ipv4') ||
    loopback.check(address, 'ipv6') ||
    publishedPorts.has(address, Number(url.port))
  );
}

/** Each request that passes by the interceptions passes through, before the handlers of the interceptions. */
const passBy = http.all(
  ({ request }) => passesBy(request),
  () => passthrough(),
);

/**
 * The open interceptions that answer and record a request of the current
 * async context: the ones its own test opened, so tests that run at the same
 * time (ADR 0026 of @zukhruf/nx) do not answer or record each other's
 * requests (#6881). A context that opened none, such as a server started
 * before the interception, gets every open interception, except for a request
 * to a loopback host or to a published port of a testbed of this process,
 * which passes by them all (`passesBy`, #7116, #7333). A context
 * whose own interceptions are all closed gets none: its requests reach the
 * network, as they do once no interception of the process is open.
 */
function scopeOf(open: readonly Open[]): readonly Open[] {
  const own = openedHere.getStore();
  if (own === undefined) return open;
  return own.filter((interception) => open.includes(interception));
}

/** Each HTTP request of a context whose own interceptions are all closed. */
const closedPassthrough = http.all('*', () => passthrough());

/** The handlers of each interception in the scope of the request, the newest interception first, after the passthrough of each request that passes by the interceptions. */
class OpenHandlers extends HandlersController {
  readonly #open: readonly Open[];

  constructor(open: readonly Open[]) {
    super();
    this.#open = open;
  }

  protected getState() {
    const scope = scopeOf(this.#open);
    return this.getInitialState([
      passBy,
      ...(scope.length === 0
        ? [closedPassthrough]
        : scope
            .toReversed()
            .flatMap(({ handlers }) => handlers.currentHandlers())),
    ]);
  }

  protected setState(): void {}
}

/** Settles once the socket has emitted `connect` or `close`. */
function connectedOrClosed(socket: Socket): Promise<void> {
  const settled = new Latch();
  const settle = () => {
    socket.off('connect', settle).off('close', settle);
    settled.open();
  };
  socket.once('connect', settle).once('close', settle);
  return settled.wait();
}

/** Settles once the socket has emitted `close`. */
function closed(socket: Socket): Promise<void> {
  const settled = new Latch();
  socket.once('close', () => {
    settled.open();
  });
  return settled.wait();
}

/** The open interceptions of the process, and the one msw network that answers with their handlers. */
class Interceptions {
  static #process: Interceptions | undefined;

  /** The first call starts to refuse each connection of the process to an address that is not a loopback address, except to a port that a testbed of this process published, and to the SSH endpoint of the engine of such a testbed. */
  static process(): Interceptions {
    Interceptions.#process ??= new Interceptions();
    return Interceptions.#process;
  }

  readonly #open: Open[] = [];
  readonly #network: MswNetwork;
  /** Each socket of the process, from the first acquisition on, that has not emitted `close` yet. */
  readonly #sockets = new Set<Socket>();
  /** Each socket that a disable of the network destroyed and that has not emitted `close` yet. */
  readonly #closing = new Set<Socket>();

  private constructor() {
    this.#network = defineNetwork({
      sources: [
        new InterceptorSource({
          interceptors: [
            new HttpRequestInterceptor(),
            Interceptor.singleton<WebSocketInterceptor>(WebSocketInterceptor),
          ],
        }),
      ],
      handlers: new OpenHandlers(this.#open),
      onUnhandledFrame: 'error',
      context: { quiet: true },
    });
    this.#network.events.on('*', (event: MswEvent) => {
      if (
        'request' in event &&
        event.request instanceof Request &&
        passesBy(event.request)
      )
        return;
      for (const { server } of scopeOf(this.#open)) {
        server.events.emit(event);
      }
    });
    subscribe('net.client.socket', (message) => {
      this.#guard(message);
    });
  }

  add(interception: Open) {
    this.#open.push(interception);
    if (this.#network.readyState === NetworkReadyState.DISABLED) {
      this.#network.enable();
    }
  }

  /**
   * The close of the last open interception disables the network only once no
   * socket of the process is connecting: since @mswjs/interceptors 0.45.13,
   * the disable destroys with no error each socket that the interceptor has
   * not decided yet, and a fetch on such a socket never settles (ADR 0057).
   * A socket can start to connect during the wait, so the check runs again
   * until it finds none, and the disable follows it in the same turn. Two
   * closes can wait for the same connect: the first one disables the network,
   * and both wait for the sockets that this disable destroyed.
   */
  async remove(interception: Open) {
    this.#open.splice(this.#open.indexOf(interception), 1);
    while (this.#open.length === 0) {
      const connecting = [...this.#sockets].filter(
        (socket) => socket.connecting && !socket.destroyed,
      );
      if (connecting.length === 0) {
        if (this.#network.readyState === NetworkReadyState.ENABLED) {
          this.#disable();
        }
        await Promise.all([...this.#closing].map(closed));
        return;
      }
      await Promise.all(connecting.map(connectedOrClosed));
    }
  }

  /**
   * The disable leaves open each connection whose last exchange passed
   * through. Each socket that it destroys emits `close`, in the same turn or
   * later, also the inner socket of a connection that was reused for a mocked
   * answer, because the mocked client socket does not close the handle that
   * the two share. The check stays in the turn of the disable: later, the
   * inner socket of a passthrough that another test ended is destroyed too,
   * and it never emits `close` (ADR 0028, #11030).
   */
  #disable() {
    const destroyedBefore = new Set(
      [...this.#sockets].filter((socket) => socket.destroyed),
    );
    this.#network.disable();
    for (const socket of this.#sockets) {
      if (socket.destroyed && !destroyedBefore.has(socket)) {
        this.#closing.add(socket);
      }
    }
  }

  #guard(message: unknown) {
    if (
      typeof message !== 'object' ||
      message === null ||
      !('socket' in message) ||
      !(message.socket instanceof Socket)
    ) {
      return;
    }
    const { socket } = message;
    Object.assign(socket, { blockList: notLoopback });
    socket.on(
      'connectionAttempt',
      (address: string, port: number, family: 4 | 6) => {
        if (!notLoopback.check(address, `ipv${family}`)) return;
        if (
          publishedPorts.has(address, port) ||
          engineEndpoints.has(address, port)
        ) {
          // A connect to one address emits this event before it checks the
          // block list (lib/net.js, internalConnect); a connect to several
          // checks it first, so a port of a testbed, or the SSH endpoint of
          // its engine, passes only by its address or by a host name with
          // one address.
          Object.assign(socket, { blockList: undefined });
          return;
        }
        this.#refuse(`${address}:${port}`);
      },
    );
    socket.on(
      'connectionAttemptFailed',
      (address: string, port: number, _family: number, error: unknown) => {
        if (
          Error.isError(error) &&
          'code' in error &&
          error.code === 'ERR_IP_BLOCKED'
        ) {
          this.#refuse(`${address}:${port}`);
        }
      },
    );
    this.#sockets.add(socket);
    socket.once('close', () => {
      this.#sockets.delete(socket);
      this.#closing.delete(socket);
    });
  }

  #refuse(host: string) {
    for (const { refused } of this.#open) {
      refused.add(host);
    }
  }
}

/** Each acquisition adds its handlers to the msw network of the process. The network answers a request with the handlers of the open interceptions of its async context and fails each request that none of them answers; a request whose own interceptions are all closed passes through (#6881), and so does a request to a loopback host, or to a `host:port` that a `DockerTestbed` of this process published, from a context that opened none (#7116, #7333). Each connection to an address that is not a loopback address fails from the first acquisition on, except to a port that a `DockerTestbed` of this process published there for a server, and to the SSH endpoint of the engine of such a testbed. A child process that loads the `preload` of an interception sends each of its requests to that interception, and only the handlers of that interception answer them (ADR 0058). */
export class Msw {
  intercept(...initialHandlers: AnyHandler[]): MswInterception {
    const handlers = new InMemoryHandlersController(initialHandlers);
    // The requests of this process come from the network of the process; the requests of a child process come over the channel (ADR 0058).
    const channel = new ChannelSource();
    const server = defineNetwork({
      sources: [channel],
      handlers,
      onUnhandledFrame: 'error',
      context: { quiet: true },
    });
    server.enable();
    const requests: Request[] = [];
    server.events.on('request:start', (event: MswEvent) => {
      if ('request' in event && event.request instanceof Request)
        requests.push(event.request.clone());
    });
    const interception: Open = {
      handlers,
      server,
      refused: new Set(),
    };
    const interceptions = Interceptions.process();
    interceptions.add(interception);
    openedHere.enterWith([...(openedHere.getStore() ?? []), interception]);
    const owned = new AsyncDisposableStack();
    owned.defer(async () => {
      await interceptions.remove(interception);
      await server.disable();
      if (interception.refused.size > 0) {
        throw new NetConnectNotAllowedError([...interception.refused]);
      }
    });
    const cleanup = () => owned.disposeAsync();

    return {
      server,
      requests,
      preload: channel.preload,
      cleanup,
      [Symbol.asyncDispose]: cleanup,
    };
  }
}
