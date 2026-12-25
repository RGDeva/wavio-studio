import { describe, expect, it } from 'vitest';
import { matchAgentIntent, matchSendReadinessIntent } from './agentIntent';

describe('send_readiness intent', () => {
  it.each([
    ['Is this ready to send?', {}],
    ['Is the mix ready to send?', {}],
    ['Is the latest mix ready to send?', {}],
    ['Is this master ready to send?', {}],
    ['Ready to send?', {}],
    ["What's left before I send this?", {}],
    ['What should I check before I send this?', {}],
    ['Is v5 ready to send?', { fields: { version: '5' } }],
    ['Is version 5 ready to send?', { fields: { version: '5' } }],
    ['Ready to send v5?', { fields: { version: '5' } }],
    ['Can I send this mix to Maya?', { fields: { author: 'Maya' } }],
    ['Can I send it to Maya yet?', { fields: { author: 'Maya' } }],
    ['Should I send this mix to Maya?', { fields: { author: 'Maya' } }],
    ["What's left before I send this to Maya?", { fields: { author: 'Maya' } }],
    ['Is v5 ready to send to Maya?', { fields: { author: 'Maya', version: '5' } }],
    ['Is mix v5 ready to send to Maya Chen?', { fields: { author: 'Maya Chen', version: '5' } }],
    ['Ready to send Glass Harbor?', { project: 'Glass Harbor' }],
    ['Ready to send to Maya', { fields: { author: 'Maya' } }],
    ['Ready to send to Maya?', { fields: { author: 'Maya' } }],
    ['Ready to send it to Maya', { fields: { author: 'Maya' } }],
    ['Is Glass Harbor ready to send to Maya?', { project: 'Glass Harbor', fields: { author: 'Maya' } }],
    ["What's left before I send Glass Harbor to Maya?", { project: 'Glass Harbor', fields: { author: 'Maya' } }],
  ])('routes %s to send_readiness', (utterance, expected) => {
    expect(matchAgentIntent(utterance)).toEqual({ tool: 'send_readiness', ...expected });
  });

  it('binds a pronoun recipient to the last verified collaborator', () => {
    expect(matchAgentIntent('Is it ready to send to her?')).toEqual({ tool: 'send_readiness', context: 'collaborator' });
    expect(matchAgentIntent('Is v5 ready to send to them?')).toEqual({ tool: 'send_readiness', fields: { version: '5' }, context: 'collaborator' });
  });

  it('never routes the action "Send v5 to Maya" as if Wavi would send: it asks the readiness question instead', () => {
    expect(matchAgentIntent('Send v5 to Maya')).toEqual({ clarify: 'Wavi can\u2019t send mixes yet. Ask \u201cIs v5 ready to send to Maya?\u201d, or \u201cPrepare v5 for Maya\u201d to put a copy in Wavi Outbox.' });
    expect(matchAgentIntent('Send this mix to Maya.')).toEqual({ clarify: 'Wavi can\u2019t send mixes yet. Ask \u201cIs this mix ready to send to Maya?\u201d, or \u201cPrepare this mix for Maya\u201d to put a copy in Wavi Outbox.' });
    expect(matchSendReadinessIntent('Send it to Maya')).toEqual({ clarify: 'Wavi can\u2019t send mixes yet. Ask \u201cIs it ready to send to Maya?\u201d, or \u201cPrepare it for Maya\u201d to put a copy in Wavi Outbox.' });
  });

  it('never reads "to the label" or "to Maya" as a project after "Ready to send"', () => {
    // Before send readiness these were unmatched; a recipient that is a destination stays unmatched.
    for (const phrase of ['Ready to send to the label', 'ready to send to the label?', 'Ready to send to mastering', 'Ready to send to distribution', 'Ready to send over to the label']) {
      expect(matchAgentIntent(phrase), phrase).toBeNull();
    }
    expect(matchSendReadinessIntent('Ready to send to Maya')).toEqual({ tool: 'send_readiness', author: 'Maya' });
  });

  it('leaves delivery destinations, platforms, stems and release to the tools that answer them', () => {
    expect(matchAgentIntent('Is this ready to send to the label?')).toMatchObject({ tool: 'check_delivery', fields: { preset: 'label' } });
    expect(matchAgentIntent('Is the bounce ready to send to mastering?')).toMatchObject({ tool: 'check_delivery', fields: { preset: 'mastering_handoff' } });
    expect(matchAgentIntent('Can I send this to the label?')).toMatchObject({ tool: 'check_delivery' });
    expect(matchAgentIntent('Are my stems ready to send?')).toMatchObject({ tool: 'check_stems' });
    expect(matchAgentIntent('Is this mix ready for Spotify?')).toMatchObject({ tool: 'check_mix' });
    expect(matchAgentIntent('Is this ready for release?')).toMatchObject({ tool: 'run_workflow' });
    for (const phrase of ['Is this ready to send to Spotify?', 'Is the bass ready to send?', 'Is everything ready to send?', 'Send the stems to Maya',
      'Send a link to Maya', 'Send it to her', 'Send this to Spotify', 'Can I send the stems to Maya?']) {
      expect(matchAgentIntent(phrase), phrase).not.toMatchObject({ tool: 'send_readiness' });
    }
  });

  it('keeps the phrases next to it on their own tools', () => {
    expect(matchAgentIntent('What should I fix next?')).toEqual({ tool: 'next_fixes' });
    expect(matchAgentIntent("What's left on this song?")).toEqual({ tool: 'next_fixes' });
    expect(matchAgentIntent("Did I address Maya's note?")).toMatchObject({ tool: 'note_followup' });
    expect(matchAgentIntent("Draft a reply to Maya's note")).toMatchObject({ tool: 'draft_note_reply' });
    expect(matchAgentIntent('Is this master ready to deliver?')).toMatchObject({ tool: 'check_delivery' });
  });
});
