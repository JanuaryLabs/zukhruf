import { PCG64 } from '../bit-generator/pcg64.ts';
import { SeedSequence } from '../seed/seed-sequence.ts';
import { Generator } from './generator.ts';

// numpy.random.default_rng(seed=None): a Generator over PCG64, seeded by a
// SeedSequence of the seed, or of fresh entropy when there is no seed.
export function defaultRng(seed: number | bigint = osEntropy()): Generator {
  return new Generator(new PCG64(new SeedSequence(seed)));
}

// randbits(pool_size * 32): 128 bits from the operating system, one for each
// bit of the pool of SeedSequence.
function osEntropy(): bigint {
  return BigInt(`0x${crypto.getRandomValues(new Uint8Array(16)).toHex()}`);
}
