export function createReviewAccountChangeTracker() {
  let current: string | null | undefined;
  return (accountId: string | null) => {
    const changed = accountId !== current && (accountId === null || typeof current === 'string');
    current = accountId;
    return changed;
  };
}

export function createReviewNotificationTracker() {
  const seen = new Map<string, Set<string>>();
  return (projectId: string, commentIds: string[]) => {
    const previous = seen.get(projectId);
    if (!previous) {
      seen.set(projectId, new Set(commentIds));
      return new Set<string>();
    }
    const added = new Set(commentIds.filter(id => !previous.has(id)));
    for (const id of added) previous.add(id);
    return added;
  };
}
