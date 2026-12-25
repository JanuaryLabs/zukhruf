import type { Check } from './check.ts';
import { Gauge, type Value } from './gauge.ts';

// A gauge of a target that can be unavailable: not there, or kept from this
// process. Its value is then undefined, as that of a collector's key that the
// read did not give: a target that goes away changes, and it changes again
// when it comes back. A read that fails for any other reason fails the gauge.
export abstract class TargetGauge<
  V extends Exclude<Value, undefined>,
> extends Gauge<V | undefined> {
  protected abstract readTarget(check: Check): Promise<V>;

  // Whether error, which readTarget threw, says that the target is
  // unavailable.
  protected abstract unavailable(error: unknown): boolean;

  protected async read(check: Check): Promise<V | undefined> {
    try {
      return await this.readTarget(check);
    } catch (error) {
      if (this.unavailable(error)) return undefined;
      throw error;
    }
  }
}
