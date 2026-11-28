/**
 * Canonical JSON for workstation proof signatures.
 *
 * Every device call is an Ed25519 signature over a canonicalised object, so
 * this function has to agree with the cloud's byte for byte. If it differs by
 * one character the signature verifies against nothing and every request
 * returns `bad-proof` with no hint as to why.
 *
 * It therefore mirrors the server's implementation exactly
 * (`api/_lib/workstation-proof.ts` in the cloud repo): `JSON.stringify` for
 * primitives, recursion for arrays, and `Object.keys().sort()` — which sorts
 * by UTF-16 code unit — for objects. The contract calls this RFC 8785, and
 * for the values JSON.parse admits the two coincide; where they might not,
 * matching the verifier is what actually matters, and
 * `workstationClient.test.ts` checks this against the server's own code
 * rather than against my reading of the spec.
 *
 * `undefined` is rejected rather than skipped. A silently dropped property
 * would produce a signature over a different object than the caller believes
 * they signed.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    return '{' + Object.keys(object).sort()
      .map((key) => JSON.stringify(key) + ':' + canonicalJson(object[key]))
      .join(',') + '}';
  }
  throw new TypeError('Expected JSON');
}
