import { describe, expect, it } from 'vitest';
import { matchAgentIntent, playerHandoffReceipt, resolveAgentProject, resolveAgentProjectId } from './agentIntent';

describe('browser handoff receipt', () => {
  it('reports the pinned note without claiming verified playback when Live quits', () => {
    const note = { projectId: 'p', versionId: 'v', commentId: 'c', author: 'Maya', text: 'vocals', timestampSeconds: 42 };
    expect(playerHandoffReceipt({ status: 'opened_player', target: 'player', note })).toEqual({
      stage: 'Sent to browser', message: 'Wavi requested Maya’s note at 42s. Press Play in the player. Playback isn’t verified.',
      evidence: ['v', 'c'],
    });
  });

  it('preserves explicit mix positions and leaves failures and Live receipts alone', () => {
    const version = { projectId: 'p', versionId: 'v', versionNumber: 2 };
    expect(playerHandoffReceipt({ status: 'opened_player', target: 'player', version }, '1:05')?.message).toContain('mix v2 at 1:05');
    expect(playerHandoffReceipt({ status: 'unavailable' })).toBeNull();
    expect(playerHandoffReceipt({ status: 'seek_verified', target: 'ableton' })).toBeNull();
  });
});

describe('Studio agent intent', () => {
  it.each([
    ['Find the latest version of Glass Harbor.', 'find_latest_version'],
    ['Show me all the vocal stems.', 'list_stems'],
    ['What changed between these two versions?', 'diff_versions'],
    ['Open this project in Ableton.', 'open_in_ableton'],
    ["Take me to Maya's latest comment.", 'navigate_to_comment'],
    ['Play the section Maya mentioned.', 'play_section'],
    ['Show me unresolved comments.', 'list_unresolved_comments'],
    ['Create a private link with the stems.', 'create_private_link'],
    ['Prepare this project for an FL Studio collaborator.', 'prepare_fl_studio_package'],
    ['Show me who downloaded this project.', 'download_activity'],
    ['Compare the latest two versions.', 'diff_versions'],
    ['Find projects I worked on this week.', 'list_recent_projects'],
  ])('routes %s to %s', (utterance, tool) => {
    expect(matchAgentIntent(utterance)).toMatchObject({ tool });
  });
  it('requires explicit context for pronouns and compared versions', () => {
    expect(matchAgentIntent('Play the section she commented on.')).toMatchObject({ context: 'note' });
    expect(matchAgentIntent('Go to that vocal feedback.')).toMatchObject({ context: 'note' });
    expect(matchAgentIntent('What changed between these two versions?')).toMatchObject({ context: 'versionPair' });
    expect(matchAgentIntent('Find the stem')).toHaveProperty('clarify');
    expect(matchAgentIntent('show me the stem')).toHaveProperty('clarify');
    expect(matchAgentIntent('turn up the lights')).toBeNull();
  });
  it.each([
    ['Open Glass Harbor! in Ableton.', 'open_in_ableton', 'Glass Harbor!'],
    ['Show me who downloaded Glass Harbor.', 'download_activity', 'Glass Harbor.'],
    ['Show unresolved comments in Glass Harbor.', 'list_unresolved_comments', 'Glass Harbor.'],
  ])('resolves the explicit project in %s', (utterance, tool, project) => {
    expect(matchAgentIntent(utterance)).toMatchObject({ tool, project });
  });
  it('does not redirect a meaningful punctuation match to another project', () => {
    const projects = [{ id: '1', project_name: 'Help' }, { id: '2', project_name: 'Help!' }];
    expect(resolveAgentProject('Help!', projects)?.id).toBe('2');
    expect(resolveAgentProject('Help!', projects.slice(0, 1))).toBeUndefined();
    expect(resolveAgentProject('Help.', projects)?.id).toBe('1');
  });
  it.each(['louder', 'quieter', 'softer'])('keeps the requested level change: %s', direction => {
    expect(matchAgentIntent(`Where did Maya want the vocal ${direction}?`)).toMatchObject({
      fields: { query: `Jump to Maya's note about vocal ${direction}` },
    });
  });
  it.each(['Go to that feedback.', 'Play this section.'])('revalidates the note project for %s', utterance => {
    const intent = matchAgentIntent(utterance);
    if (!intent || 'clarify' in intent) throw new Error('Expected a note reference');
    const selected = { id: 'selected', project_name: 'Selected project' };
    const note = { id: 'note', project_name: 'Note project' };
    expect(resolveAgentProjectId(intent, [selected, note], selected.id, note.id, note.id)).toBe(note.id);
    expect(resolveAgentProjectId(intent, [selected], selected.id, note.id, note.id)).toBeUndefined();
  });
});
