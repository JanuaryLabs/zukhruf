/** `until()` found its promise pending, no timer armed and every attached target idle: no step can settle the promise. */
export class DeadlockError extends Error {
  override readonly name = 'DeadlockError';
  /** The timers that `until()` fired before it stopped. */
  readonly fired: number;

  constructor(fired: number) {
    super(
      `until() fired ${fired} ${fired === 1 ? 'timer' : 'timers'}; its promise is still pending, no timer is armed and each attached target is idle. Attach the work that settles it, or await that work before the step.`,
    );
    this.fired = fired;
  }
}
