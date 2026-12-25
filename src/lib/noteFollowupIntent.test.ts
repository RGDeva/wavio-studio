import { describe, expect, it } from 'vitest';
import { matchAgentIntent, matchNoteFollowupIntent } from './agentIntent';

describe('note follow-up intent', () => {
  it.each([
    ["Did I address Maya's note?", 'Maya'],
    ['Did I address Maya’s note?', 'Maya'],
    ["Did I fix Maya's note?", 'Maya'],
    ["What changed since Maya's note?", 'Maya'],
    ["What's changed since Maya's last note?", 'Maya'],
    ["Have I addressed Maya's comment?", 'Maya'],
    ["Did we handle Jordan's feedback?", 'Jordan'],
    ["Did I fix Maya Chen's note?", 'Maya Chen'],
    ["did i address maya's note", 'maya'],
  ])('routes %s to note_followup with the author', (utterance, author) => {
    expect(matchAgentIntent(utterance)).toEqual({ tool: 'note_followup', fields: { author } });
  });

  it('names a project when one is said', () => {
    expect(matchAgentIntent("Did I fix Maya's note on Glass Harbor?")).toEqual({ tool: 'note_followup', project: 'Glass Harbor', fields: { author: 'Maya' } });
    expect(matchAgentIntent("What changed since Maya's note in Glass Harbor?")).toEqual({ tool: 'note_followup', project: 'Glass Harbor', fields: { author: 'Maya' } });
    expect(matchAgentIntent("Did I fix Maya's note on this song?")).toEqual({ tool: 'note_followup', fields: { author: 'Maya' } });
    // The phone reads sentences with no pinned Room, the same way.
    expect(matchAgentIntent("Did I address Maya's note?", false)).toEqual({ tool: 'note_followup', fields: { author: 'Maya' } });
  });

  it('resolves a pronoun from the conversation, like collaborator_activity', () => {
    expect(matchAgentIntent('Did I address her note?')).toEqual({ tool: 'note_followup', context: 'collaborator' });
    expect(matchAgentIntent('What changed since their note?')).toEqual({ tool: 'note_followup', context: 'collaborator' });
  });

  it('names nobody for "my note" or "the note"', () => {
    expect(matchNoteFollowupIntent("Did I fix the mix's note")).toBeNull();
    expect(matchAgentIntent('Did I address the note?')).not.toMatchObject({ tool: 'note_followup' });
    expect(matchAgentIntent('Did I address my note?')).not.toMatchObject({ tool: 'note_followup' });
  });

  it('does not take a time, "the X" or a part of the song for a collaborator', () => {
    for (const phrase of ["Did I address yesterday's note?", "What changed since yesterday's note?", "What changed since last week's note?",
      "Did I fix today's note?", 'Did I fix tonight’s note?', "Did I address this morning's note?", "Did I fix the kick's note?",
      "Did I address the label's note?", "Did I fix the mix's note", "Did I fix vocal's note?", "Did I fix the vocals' note?",
      "Have I addressed the drums' comment?", "Did I fix kick's note?", "Did I address the song's feedback?"]) {
      expect(matchNoteFollowupIntent(phrase), phrase).toBeNull();
      expect(matchAgentIntent(phrase), phrase).not.toMatchObject({ tool: 'note_followup' });
    }
  });

  it('keeps an apostrophe inside a name', () => {
    expect(matchAgentIntent("Did I address Maya O'Brien's note?")).toEqual({ tool: 'note_followup', fields: { author: "Maya O'Brien" } });
    expect(matchAgentIntent('What changed since Maya O’Brien’s note on Glass Harbor?')).toEqual({ tool: 'note_followup', project: 'Glass Harbor', fields: { author: 'Maya O’Brien' } });
  });

  it('leaves neighbouring phrases on their own routes', () => {
    expect(matchAgentIntent('What did Maya say?')).toEqual({ tool: 'collaborator_activity', fields: { author: 'Maya' } });
    expect(matchAgentIntent('What did Maya change?')).toEqual({ tool: 'collaborator_activity', fields: { author: 'Maya' } });
    expect(matchAgentIntent('What did Maya leave?')).toEqual({ tool: 'collaborator_activity', fields: { author: 'Maya' } });
    expect(matchAgentIntent('What did she say?')).toEqual({ tool: 'collaborator_activity', context: 'collaborator' });
    expect(matchAgentIntent('Show the open notes')).toMatchObject({ tool: 'list_unresolved_comments' });
    expect(matchAgentIntent('List unresolved comments')).toMatchObject({ tool: 'list_unresolved_comments' });
    expect(matchAgentIntent('What should I fix next?')).toEqual({ tool: 'next_fixes' });
    expect(matchAgentIntent("What's left on this song?")).toEqual({ tool: 'next_fixes' });
    expect(matchAgentIntent("What should I do with Maya's note?")).toEqual({ clarify: 'Give a specific command and target, or choose a project below.' });
    expect(matchAgentIntent('What did Wavi notice?')).toEqual({ tool: 'recent_insights' });
    expect(matchAgentIntent('What’s new?')).toEqual({ tool: 'recent_insights' });
    expect(matchAgentIntent('Take me to Maya’s note')).toMatchObject({ tool: 'navigate_to_comment' });
    expect(matchAgentIntent("Work through Maya's notes")).toEqual({ tool: 'run_workflow', fields: { workflow: 'review_note_resolution', author: 'Maya' } });
    expect(matchAgentIntent("Address Maya's notes")).toEqual({ tool: 'run_workflow', fields: { workflow: 'review_note_resolution', author: 'Maya' } });
    expect(matchAgentIntent('What changed since yesterday?')).toMatchObject({ tool: 'diff_versions' });
    expect(matchAgentIntent('What changed since v3?')).toEqual({ tool: 'diff_versions' });
    expect(matchAgentIntent('Play from 1:12 in Glass Harbor')).toEqual({ tool: 'play_section', project: 'Glass Harbor', fields: { position: '1:12' } });
  });
});
