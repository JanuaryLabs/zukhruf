import { errors } from './errors.ts';

// A target names no stage that the call can take: a declared stage in a plan
// or a run, a prunable one in a prune. A command line answers it as a usage
// error, with the names it knows.
export class UnknownTargetError extends Error {
  override readonly name = 'UnknownTargetError';
  static {
    errors.brand(this, 'UnknownTargetError');
  }
  readonly target: string;
  readonly known: readonly string[];

  constructor(
    target: string,
    known: readonly string[],
    kind: 'declared' | 'prunable',
  ) {
    super(messageOf(target, known, kind));
    this.target = target;
    this.known = known;
  }
}

function messageOf(
  target: string,
  known: readonly string[],
  kind: 'declared' | 'prunable',
): string {
  const names = known.map((name) => `"${name}"`).join(', ');
  if (kind === 'declared')
    return `No stage is named "${target}"; the stages are ${names}`;
  if (known.length === 0)
    return `No prunable stage is named "${target}"; no stage is prunable`;
  return `No prunable stage is named "${target}"; the prunable stages are ${names}`;
}
