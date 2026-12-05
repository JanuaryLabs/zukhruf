import { quote } from './quote.ts';

/** A list of the key exchange (the key exchange methods, the host key algorithms, or the ciphers, MACs or compressions of a direction) has no name that both sides offer, in the first key exchange or in a rekey. `what` names the list as Go does, `supportedAlgorithms` has the names of this side (the client's for a Client, the server's for a ServerConn) and `requestedAlgorithms` the peer's. The caller changes `hostKeyAlgorithms` or the config of the peer. Go's AlgorithmNegotiationError. */
export class AlgorithmNegotiationError extends Error {
  readonly what: string;
  readonly supportedAlgorithms: readonly string[];
  readonly requestedAlgorithms: readonly string[];

  constructor(
    what: string,
    supportedAlgorithms: readonly string[],
    requestedAlgorithms: readonly string[],
  ) {
    super(
      `ssh: no common algorithm for ${what}; we offered: ${quoteList(supportedAlgorithms)}, peer offered: ${quoteList(requestedAlgorithms)}`,
    );
    this.name = 'AlgorithmNegotiationError';
    this.what = what;
    this.supportedAlgorithms = supportedAlgorithms;
    this.requestedAlgorithms = requestedAlgorithms;
  }
}

/** A list as Go's `%q` prints a []string: each name quoted, between brackets, with spaces. */
function quoteList(names: readonly string[]): string {
  return `[${names.map(quote).join(' ')}]`;
}
