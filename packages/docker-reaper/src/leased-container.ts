import type { OwnedContainer } from '@zukhruf/docker';
import type { Lease } from '@zukhruf/lease';

/** A created container of this process. Its disposal removes it and ends its lease. */
export interface LeasedContainer extends Lease, AsyncDisposable {
  readonly container: OwnedContainer;
}
