// VERBATIM COPY of the cloud implementation, vendored as a TEST FIXTURE ONLY.
// Source: RGDeva/wavio api/_lib/workstation-proof.ts @ 333abf756fc0d668674b8233d7c6b0f173352b8e
// Nothing in the Studio runtime imports this. It exists so our proofs are
// verified by the SERVER'S OWN code rather than by our reading of the spec.
// Do not edit; re-copy if the cloud changes.

import { createHash, createPublicKey, verify } from 'node:crypto';

// RFC 8785 for values admitted by JSON.parse; Object.keys().sort() compares UTF-16 code units.
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    return '{' + Object.keys(object).sort().map(key => JSON.stringify(key) + ':' + canonicalJson(object[key])).join(',') + '}';
  }
  throw new TypeError('Expected JSON');
}

export function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

export function validWorkstationSignature(key: string, message: unknown, signature: string): boolean {
  if (!/^[A-Za-z0-9_-]{59}$/.test(key) || !/^[A-Za-z0-9_-]{86}$/.test(signature)) return false;
  try {
    const publicKey = createPublicKey({ key: Buffer.from(key, 'base64url'), type: 'spki', format: 'der' });
    return publicKey.asymmetricKeyType === 'ed25519' &&
      verify(null, Buffer.from(canonicalJson(message)), publicKey, Buffer.from(signature, 'base64url'));
  } catch {
    return false;
  }
}
