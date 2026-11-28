/**
 * The workstation's device identity.
 *
 * Pairing requires "proof of possession of a workstation generated key", so
 * the private key is generated here and never leaves the machine — not in a
 * request, not in a log, not in the journal. What the cloud stores is the
 * public half.
 *
 * Three details are load-bearing and come straight from the server's
 * validator:
 *
 *   - The public key is the **DER SPKI** bytes as unpadded base64url. For
 *     Ed25519 that is exactly 44 bytes and therefore exactly 59 characters,
 *     which the server asserts with a regex. Exporting raw 32-byte key
 *     material instead would be silently rejected.
 *   - Signatures are 64 bytes, 86 characters unpadded base64url.
 *   - Ed25519 signs the message directly — `crypto.sign(null, …)` with no
 *     separate digest.
 *
 * The private key is stored encrypted through the OS credential store. An
 * injected `SecretStore` keeps this testable and keeps the one risky call
 * (`safeStorage`) out of this module, which matters because that call is what
 * hung startup before it was moved off the boot path.
 */
import { generateKeyPairSync, createPrivateKey, createPublicKey, sign, randomUUID } from 'crypto';

export interface SecretStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
  /** Encrypt for storage; returns null when the OS cannot. */
  protect(plaintext: string): string | null;
  /** Reverse of protect. Throws or returns null when unavailable. */
  unprotect(ciphertext: string): string | null;
}

const PRIVATE_KEY_SLOT = 'workstation.devicePrivateKeyPkcs8';
const PUBLIC_KEY_SLOT = 'workstation.devicePublicKeySpki';
const WORKSTATION_ID_SLOT = 'workstation.id';

export interface DeviceIdentity {
  /** UUID — the server validates the shape. */
  workstationId: string;
  /** Unpadded base64url DER SPKI. 59 characters for Ed25519. */
  publicKey: string;
  /** Sign a message object with the device key. */
  sign(message: unknown): string;
}

/** base64url without padding, as the binding requires throughout. */
function b64url(buf: Buffer): string {
  return buf.toString('base64url');
}

export function publicKeyToSpkiBase64Url(publicKeyPem: string): string {
  return b64url(createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' }) as Buffer);
}

/**
 * Load the device identity, generating and persisting one on first use.
 *
 * Generation is idempotent: a workstation that already paired keeps its id and
 * key, because re-keying would silently orphan the cloud-side pairing and
 * every subsequent call would fail authentication rather than re-register.
 */
export function loadOrCreateDeviceIdentity(
  store: SecretStore,
  canonicalJson: (v: unknown) => string,
): DeviceIdentity {
  let pkcs8 = readProtected(store, PRIVATE_KEY_SLOT);
  let spki = store.get(PUBLIC_KEY_SLOT);
  let workstationId = store.get(WORKSTATION_ID_SLOT);

  if (!pkcs8 || !spki || !workstationId) {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    pkcs8 = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    spki = b64url(publicKey.export({ type: 'spki', format: 'der' }) as Buffer);
    workstationId = randomUUID();

    const protectedKey = store.protect(pkcs8);
    if (!protectedKey) {
      // Refuse rather than fall back to plaintext: an unprotected signing key
      // on disk is a worse outcome than no pairing.
      throw new Error('Cannot protect the device key with the OS credential store; refusing to store it in plaintext.');
    }
    store.set(PRIVATE_KEY_SLOT, protectedKey);
    store.set(PUBLIC_KEY_SLOT, spki);
    store.set(WORKSTATION_ID_SLOT, workstationId);
  }

  const privateKeyObject = createPrivateKey(pkcs8);
  return {
    workstationId,
    publicKey: spki,
    sign(message: unknown): string {
      // Ed25519 signs the message itself; the algorithm argument is null.
      return b64url(sign(null, Buffer.from(canonicalJson(message), 'utf8'), privateKeyObject));
    },
  };
}

function readProtected(store: SecretStore, slot: string): string | null {
  const stored = store.get(slot);
  if (!stored) return null;
  try { return store.unprotect(stored); } catch { return null; }
}

/** A fresh nonce and expiry for one HTTP attempt. */
export function freshProofWindow(now: Date, ttlSeconds = 45): { nonce: string; expiresAt: string } {
  // The server requires expiry within 60s and strictly in the future; 45
  // leaves room for clock skew without approaching the ceiling.
  return {
    nonce: randomUUID(),
    expiresAt: new Date(now.getTime() + ttlSeconds * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
  };
}
