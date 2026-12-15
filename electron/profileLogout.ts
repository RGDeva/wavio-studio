export async function signOutProfile(deps: {
  getToken: () => string | null;
  getOwner: () => string | null;
  verifyOwner: (token: string) => Promise<string | null>;
  bindOwner: (owner: string) => void;
  clearSession: () => void;
}): Promise<void> {
  const token = deps.getToken();
  if (token && !deps.getOwner()) {
    const owner = await deps.verifyOwner(token);
    if (deps.getToken() !== token) throw new Error('The Studio session changed.');
    if (!owner) throw new Error('Connect to Wavi to verify this older Studio profile before signing out.');
    deps.bindOwner(owner);
  }
  deps.clearSession();
}
