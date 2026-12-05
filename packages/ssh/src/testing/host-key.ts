import { generateKeyPairSync } from 'node:crypto';

/** A new P-256 host key for an ssh2.Server of a test, as a SEC1 PEM. Not ssh2.utils.generateKeyPairSync('ed25519'), which gives a key that ssh2 cannot parse about 6 times in 2000 (#7339). */
export function hostKey(): string {
  return generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    privateKeyEncoding: { type: 'sec1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  }).privateKey;
}
