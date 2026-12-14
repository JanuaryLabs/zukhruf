import type { PlanStep, Reason, Status } from './status.ts';

/** The steps of a selection in run order, read from the lock and the files. */
export class Plan {
  readonly steps: readonly PlanStep[];

  constructor(steps: readonly PlanStep[]) {
    this.steps = steps;
  }

  toJSON(): { readonly steps: readonly PlanStep[] } {
    return { steps: this.steps };
  }

  /** One line for each step: name, action, trigger, reasons. */
  toString(): string {
    return this.steps.map(lineOf).join('\n');
  }
}

function lineOf(step: PlanStep): string {
  const head = `${step.stage}: ${step.action} (${step.trigger})`;
  if (step.action === 'skip') return `${head}: up to date`;
  if (step.action === 'run')
    return `${head}: ${step.reasons.map(textOf).join(', ')}`;
  return `${head}: ${statusText(step.status)}`;
}

function statusText(status: Status): string {
  return status.state === 'up-to-date'
    ? 'up to date'
    : `stale: ${status.reasons.map(textOf).join(', ')}`;
}

function textOf(reason: Reason): string {
  switch (reason.kind) {
    case 'never-run':
      return 'never run';
    case 'lock-format':
      return `lock format ${reason.found}`;
    case 'definition':
      return 'definition';
    case 'module':
    case 'input':
    case 'output':
      return `${reason.kind} "${reason.path}" ${reason.change}`;
    case 'package':
      return packageText(reason);
    case 'untracked-code':
      return reason.why === 'commonjs'
        ? `untracked code: commonjs "${reason.module}"`
        : `untracked code: ${reason.why} "${reason.specifier}" in "${reason.module}"`;
    case 'upstream':
      return `upstream "${reason.stage}"`;
  }
}

function packageText(reason: Extract<Reason, { kind: 'package' }>): string {
  switch (reason.change) {
    case 'new':
    case 'modified':
      return `package ${reason.name}@${reason.version} ${reason.change}`;
    case 'deleted':
      return `package ${reason.name} deleted`;
    case 'migrated':
      return `package ${reason.name} ${reason.before} -> ${reason.after}`;
  }
}
