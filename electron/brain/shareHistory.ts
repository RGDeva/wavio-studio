interface ShareEvent {
  type: string;
  metadata: string | null;
}

export function recordedSharePreview(events: readonly ShareEvent[], account: string, versionId?: string): string | null {
  for (const event of events) {
    if (event.type !== 'project_link_shared' || !event.metadata) continue;
    try {
      const record = JSON.parse(event.metadata);
      if (record?.account !== account || (versionId && record.versionId !== versionId)) continue;
      return typeof record.previewName === 'string' && record.previewName ? record.previewName : null;
    } catch { /* Ignore malformed historical entries. */ }
  }
  return null;
}
