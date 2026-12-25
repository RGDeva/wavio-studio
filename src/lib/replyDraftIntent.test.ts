import { describe, expect, it } from 'vitest';
import { matchAgentIntent, matchReplyDraftIntent } from './agentIntent';

describe('draft_note_reply intent', () => {
  it.each([
    ["Draft a reply to Maya's note", 'Maya'],
    ['Draft a reply to Maya’s note.', 'Maya'],
    ['Write back to Maya', 'Maya'],
    ['Write back to Maya.', 'Maya'],
    ["Write a reply to Maya's comment", 'Maya'],
    ['Draft a reply to Maya', 'Maya'],
    ["Help me reply to Maya's feedback", 'Maya'],
    ['Help me respond to Jordan', 'Jordan'],
    ["Draft a quick reply to Maya Chen's latest note", 'Maya Chen'],
    ["Draft a reply to Maya O'Brien's note", "Maya O'Brien"],
    ['Compose a response to Maya', 'Maya'],
  ])('routes %s to draft_note_reply with the author', (utterance, author) => {
    expect(matchAgentIntent(utterance)).toEqual({ tool: 'draft_note_reply', fields: { author } });
  });

  it('keeps a named project, and drops "this song"', () => {
    expect(matchAgentIntent('Help me reply to Maya on Glass Harbor')).toEqual({ tool: 'draft_note_reply', project: 'Glass Harbor', fields: { author: 'Maya' } });
    expect(matchAgentIntent("Draft a reply to Maya's note on Glass Harbor?")).toEqual({ tool: 'draft_note_reply', project: 'Glass Harbor', fields: { author: 'Maya' } });
    expect(matchAgentIntent('Write back to Maya Chen in Glass Harbor')).toEqual({ tool: 'draft_note_reply', project: 'Glass Harbor', fields: { author: 'Maya Chen' } });
    expect(matchAgentIntent("Draft a reply to Maya's note on this song")).toEqual({ tool: 'draft_note_reply', fields: { author: 'Maya' } });
  });

  it('binds a pronoun to the last verified collaborator, as note_followup does', () => {
    expect(matchAgentIntent('Draft a reply to her note')).toEqual({ tool: 'draft_note_reply', context: 'collaborator' });
    expect(matchAgentIntent('Write back to her')).toEqual({ tool: 'draft_note_reply', context: 'collaborator' });
    expect(matchAgentIntent('Help me reply to them')).toEqual({ tool: 'draft_note_reply', context: 'collaborator' });
    expect(matchAgentIntent('Draft a reply to his comment')).toEqual({ tool: 'draft_note_reply', context: 'collaborator' });
  });

  it('asks whose note when none is named, and names nobody for non-people', () => {
    expect(matchAgentIntent('Draft a reply to the note')).toEqual({ clarify: 'Whose note? For example “Draft a reply to Maya’s note”.' });
    expect(matchAgentIntent('Draft a reply to this comment')).toMatchObject({ clarify: expect.any(String) });
    for (const phrase of ['Write back to me', "Draft a reply to yesterday's note", "Draft a reply to the kick's note", 'Draft a reply to the label',
      "Draft a reply to Maya's message", 'Write back to everyone']) {
      expect(matchReplyDraftIntent(phrase), phrase).toBeNull();
      expect(matchAgentIntent(phrase), phrase).not.toMatchObject({ tool: 'draft_note_reply' });
    }
  });

  it('does not steal the neighbours', () => {
    expect(matchAgentIntent("Did I address Maya's note?")).toEqual({ tool: 'note_followup', fields: { author: 'Maya' } });
    expect(matchAgentIntent('What changed since her note?')).toEqual({ tool: 'note_followup', context: 'collaborator' });
    expect(matchAgentIntent('What did Maya say?')).toEqual({ tool: 'collaborator_activity', fields: { author: 'Maya' } });
    expect(matchAgentIntent('What did Maya change?')).toEqual({ tool: 'collaborator_activity', fields: { author: 'Maya' } });
    expect(matchAgentIntent("Resolve Maya's notes")).toEqual({ tool: 'run_workflow', fields: { workflow: 'review_note_resolution', author: 'Maya' } });
    expect(matchAgentIntent("Work through Maya's notes")).toEqual({ tool: 'run_workflow', fields: { workflow: 'review_note_resolution', author: 'Maya' } });
    expect(matchAgentIntent('What should I fix next?')).toEqual({ tool: 'next_fixes' });
    for (const phrase of ['Show the open notes', 'Show me the unresolved comments', 'What did Wavi notice?', 'Make a session report']) {
      expect(matchAgentIntent(phrase), phrase).not.toMatchObject({ tool: 'draft_note_reply' });
    }
    for (const phrase of ["Draft a reply to Maya's note", 'Write back to Maya', 'Help me reply to Maya on Glass Harbor']) {
      expect(matchAgentIntent(phrase), phrase).not.toMatchObject({ tool: expect.stringMatching(/^(?:note_followup|collaborator_activity|list_unresolved_comments|run_workflow|next_fixes|preview_session_report)$/) });
    }
  });
});
