export function boundProfileOwner(owner: string | null): string | null {
  return owner === 'legacy-unverified' ? null : owner;
}

interface ProfileSession {
  getToken: () => string | null;
  getOwner: () => string | null;
  hasSavedSession: () => boolean;
  verifyOwner: (token: string) => Promise<string | null>;
}

export function rememberVerifiedProfileOwner(deps: Pick<ProfileSession, 'getToken' | 'getOwner'> & {
  bindOwner: (owner: string) => void;
}, verified: { token: string; owner: string }): boolean {
  if (deps.getToken() !== verified.token) return false;
  const owner = boundProfileOwner(deps.getOwner());
  if (owner) return owner === verified.owner;
  deps.bindOwner(verified.owner);
  return true;
}

export async function resolveProfileOwner(deps: ProfileSession, incoming?: { token: string; owner: string }) {
  const token = deps.getToken();
  const savedOwner = deps.getOwner();
  const hadSession = deps.hasSavedSession();
  let owner = boundProfileOwner(savedOwner);
  if (!owner && token) {
    owner = incoming?.token === token ? incoming.owner : await deps.verifyOwner(token);
  }
  if (deps.getToken() !== token || deps.getOwner() !== savedOwner || deps.hasSavedSession() !== hadSession) {
    return { kind: 'stale' } as const;
  }
  if (!owner && (hadSession || token || savedOwner)) return { kind: 'archive' } as const;
  return { kind: 'ready', owner } as const;
}

export async function signOutProfile(deps: ProfileSession & {
  bindOwner: (owner: string) => void;
  clearSession: () => void;
  archiveProfile: () => void;
}): Promise<void> {
  const result = await resolveProfileOwner(deps);
  if (result.kind === 'stale') throw new Error('The Studio session changed.');
  if (result.kind === 'archive') return deps.archiveProfile();
  if (result.owner && !boundProfileOwner(deps.getOwner())) deps.bindOwner(result.owner);
  deps.clearSession();
}
