import { describe, expect, it } from 'vitest';
import { STUDIO_SECTIONS, studioSection } from './studioNavigation';

describe('Studio navigation', () => {
  it('presents the six primary destinations in order', () => {
    expect(STUDIO_SECTIONS.map(section => section.label)).toEqual(['Library', 'Projects', 'Shared', 'Activity', 'Agent', 'Settings']);
  });

  it('keeps secondary tools under their matching primary destination', () => {
    expect(studioSection('review').id).toBe('dashboard');
    expect(studioSection('folders').id).toBe('library');
    expect(studioSection('diagnostics').id).toBe('settings');
  });
});
