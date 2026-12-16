export function createReviewAccountChangeTracker() {
  let current: string | null | undefined;
  return (accountId: string | null) => {
    const changed = accountId !== current && (accountId === null || typeof current === 'string');
    current = accountId;
    return changed;
  };
}

export type ReviewNotice = { count: number; first: string };

export function appendReviewNotices(pending: ReviewNotice | null, notices: string[]): ReviewNotice {
  return { count: (pending?.count ?? 0) + notices.length, first: pending?.first ?? notices[0] };
}

export function createReviewNotificationTracker() {
  const baselinedProjects = new Set<string>();
  const seenComments = new Set<string>();
  return (projectId: string, commentIds: string[]) => {
    const baselined = baselinedProjects.has(projectId);
    const added = new Set<string>();
    for (const id of commentIds) {
      if (baselined && !seenComments.has(id)) added.add(id);
      seenComments.add(id);
    }
    baselinedProjects.add(projectId);
    return added;
  };
}
