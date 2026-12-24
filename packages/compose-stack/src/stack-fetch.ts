// By its path: Bun gives the name `undici` a stand-in whose ProxyAgent uses no proxy and has no destroy().
import { ProxyAgent } from 'undici/index.js';

import type { PublishedPorts } from './model.ts';

export interface StackFetch extends AsyncDisposable {
  readonly fetch: typeof globalThis.fetch;
}

/** The platform's own `fetch` through the ingress at `proxy`, for the ports that the files publish (ADR 0005). */
export function stackFetch(proxy: URL, published: PublishedPorts): StackFetch {
  const { href } = proxy;
  // undici sends an http:// request in absolute form without proxyTunnel.
  const dispatcher = new ProxyAgent({ uri: href, proxyTunnel: true });
  // Node reads `dispatcher`, and Bun reads `proxy`. An `object`, because the types of Node have the Dispatcher of an older undici.
  const route: object = { dispatcher, proxy: href };
  const ended = new AbortController();
  return {
    fetch: async (input, init) => {
      // Another stack can have the port of the ingress by then.
      ended.signal.throwIfAborted();
      // An init can be a Request, and a spread copies nothing of one.
      const request = new Request(input, init);
      refuseUnpublished(new URL(request.url), published);
      return fetch(request, route);
    },
    // destroy(), because close() waits for each response that still streams.
    async [Symbol.asyncDispose]() {
      ended.abort(
        new TypeError('The stack is down, so its fetch reaches nothing.'),
      );
      await dispatcher.destroy();
    },
  };
}

/** The ingress refuses it too, but a refused tunnel says only "fetch failed". */
function refuseUnpublished(url: URL, published: PublishedPorts): void {
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  if (published.get(url.hostname)?.includes(port)) return;
  const all = [...published].flatMap(([service, ports]) =>
    ports.map((each) => `${service}:${each}`),
  );
  throw new TypeError(
    `The Compose files do not publish port ${port} of ${JSON.stringify(url.hostname)}, so the stack does not reach it. ` +
      (all.length === 0
        ? 'They publish no tcp port.'
        : `They publish ${all.join(', ')}.`),
  );
}
