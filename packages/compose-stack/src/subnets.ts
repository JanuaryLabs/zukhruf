import { randomInt } from 'node:crypto';

import { ComposeCommandError } from './compose-command-error.ts';

/** The words of the engine for a subnet that a network holds. */
const SUBNET_TAKEN = 'Pool overlaps with other one on this address space';

/** Holds the network of each stack. */
export const STACK_ADDRESSES = '10.237.0.0/16';

/**
 * Each /26 of `STACK_ADDRESSES` once, in a random order. No default address pool of
 * Docker, which gives about 31 bridge networks in all, covers this range (ADR
 * 0003).
 */
function* randomSubnets(): Generator<string, void, void> {
  const left = Array.from({ length: 1024 }, (_, index) => index);
  while (left.length > 0)
    for (const index of left.splice(randomInt(left.length), 1))
      yield `10.237.${Math.trunc(index / 4)}.${(index % 4) * 64}/26`;
}

/** Tries `create` on one subnet after the other, until the engine takes one. */
export async function firstFreeSubnet<Created>(
  create: (subnet: string) => Promise<Created>,
): Promise<Created> {
  let taken: unknown;
  for (const subnet of randomSubnets()) {
    try {
      return await create(subnet);
    } catch (error) {
      if (
        !(error instanceof ComposeCommandError) ||
        !error.stderr.includes(SUBNET_TAKEN)
      )
        throw error;
      taken = error;
    }
  }
  throw taken;
}
