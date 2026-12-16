import type { Page } from '../types';

export const STUDIO_SECTIONS = [
  { id: 'library', label: 'Library', pages: [{ id: 'library', label: 'Browse' }, { id: 'folders', label: 'Watched folders' }, { id: 'search', label: 'Advanced search' }] },
  { id: 'dashboard', label: 'Projects', pages: [{ id: 'dashboard', label: 'All projects' }, { id: 'studio', label: 'Sync queue' }, { id: 'ableton', label: 'DAW connections' }, { id: 'review', label: 'File review' }] },
  { id: 'links', label: 'Shared', pages: [{ id: 'links', label: 'Shared links' }] },
  { id: 'activity', label: 'Activity', pages: [{ id: 'activity', label: 'Activity' }] },
  { id: 'copilot', label: 'Agent', pages: [{ id: 'copilot', label: 'Agent' }] },
  { id: 'settings', label: 'Settings', pages: [{ id: 'settings', label: 'Preferences' }, { id: 'diagnostics', label: 'Diagnostics' }, { id: 'remote', label: 'Remote' }] },
] as const satisfies ReadonlyArray<{ id: Page; label: string; pages: ReadonlyArray<{ id: Page; label: string }> }>;

export function studioSection(page: Page) {
  return STUDIO_SECTIONS.find(section => section.pages.some(item => item.id === page)) ?? STUDIO_SECTIONS[0];
}
