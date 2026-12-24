import { errors } from './errors.ts';

// The saved send holds a start that no batch was recorded for: the provider
// may have accepted it, so a new start could pay twice (ADR 0013). Only the
// provider's own list tells, and only a person can read it. provider and model
// are those of the start, which the sending may no longer have.
export class UnknownStartError extends Error {
  override readonly name = 'UnknownStartError';

  static {
    errors.brandOperational(this, 'UnknownStartError');
  }

  readonly path: string;
  readonly provider: string;
  readonly model: string;
  readonly startedAt: string;
  readonly requests: number;

  constructor({
    path,
    provider,
    model,
    startedAt,
    requests,
  }: {
    readonly path: string;
    readonly provider: string;
    readonly model: string;
    readonly startedAt: string;
    readonly requests: number;
  }) {
    const batch = JSON.stringify({ version: 2, id: '<its id>', provider });
    super(
      `${path} holds a start of ${requests} requests on ${model} on ${provider} at ${startedAt} whose outcome is unknown, so a batch may run and cost money. First make sure that no process is still sending with this file: the provider lists a batch only once it accepted it. Then look in the list of ${provider} for a batch of ${requests} requests created then. If it is there, add "batch": ${batch} to the entry with no batch, and the next send of the same requests on the same routes attaches to it. If it is not, delete that one entry, and keep any other: its batch may still run.`,
    );
    this.path = path;
    this.provider = provider;
    this.model = model;
    this.startedAt = startedAt;
    this.requests = requests;
  }
}
