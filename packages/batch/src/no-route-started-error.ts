import { errors } from './errors.ts';
import type { Refusal } from './sending.ts';

// Every route of a send refused to start a batch and no batch of it runs, so
// nothing was paid (ADR 0014). It holds the message of each refusal, in route
// order.
export class NoRouteStartedError extends Error {
  override readonly name = 'NoRouteStartedError';

  static {
    errors.brandOperational(this, 'NoRouteStartedError');
  }

  readonly refusals: readonly {
    readonly provider: string;
    readonly model: string;
    readonly message: string;
  }[];

  constructor(refusals: readonly Refusal[]) {
    const reasons = refusals.map(({ route, error }) => ({
      provider: route.api.provider,
      model: route.model,
      message: error.message,
    }));
    super(
      `No route left started a batch: ${reasons
        .map(
          ({ provider, model, message }) =>
            `${model} on ${provider}: ${message}`,
        )
        .join('; ')}`,
    );
    this.refusals = reasons;
  }
}
