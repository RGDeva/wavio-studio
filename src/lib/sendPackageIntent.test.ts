import { describe, expect, it } from 'vitest';
import { matchAgentIntent, matchSendPackageIntent } from './agentIntent';

describe('prepare_send_package intent', () => {
  it.each([
    ['Prepare v5 for Maya', { fields: { author: 'Maya', version: '5' } }],
    ['Prep v5 for Maya', { fields: { author: 'Maya', version: '5' } }],
    ['Prepare v5 to send to Maya', { fields: { author: 'Maya', version: '5' } }],
    ['Prepare v5 for Maya tomorrow', { fields: { author: 'Maya', version: '5' } }],
    ['Get Glass Harbor ready to send to Maya', { project: 'Glass Harbor', fields: { author: 'Maya' } }],
    ['Get Glass Harbor ready for Maya', { project: 'Glass Harbor', fields: { author: 'Maya' } }],
    ['Prepare Glass Harbor for Maya', { project: 'Glass Harbor', fields: { author: 'Maya' } }],
    ['Get v5 ready for Maya', { fields: { author: 'Maya', version: '5' } }],
    ['Get it ready to send to Maya', { fields: { author: 'Maya' } }],
    ['Package the mix for Maya', { fields: { author: 'Maya' } }],
    ['Package up the mix for Maya', { fields: { author: 'Maya' } }],
    ['Package v5 for Maya', { fields: { author: 'Maya', version: '5' } }],
    ['Prepare the latest mix for Maya', { fields: { author: 'Maya' } }],
    ['Prepare this mix for Maya Chen', { fields: { author: 'Maya Chen' } }],
    ['Put together a send for Maya', { fields: { author: 'Maya' } }],
    ['Put together a send package for Maya', { fields: { author: 'Maya' } }],
    ['Prepare a send package for Maya', { fields: { author: 'Maya' } }],
    ['Prepare a send package', {}],
    ['Put together a send', {}],
  ])('routes %s to prepare_send_package', (utterance, expected) => {
    expect(matchAgentIntent(utterance)).toEqual({ tool: 'prepare_send_package', ...expected });
  });

  it('binds a pronoun recipient to the last verified collaborator', () => {
    expect(matchAgentIntent('Prepare it for her')).toEqual({ tool: 'prepare_send_package', context: 'collaborator' });
    expect(matchAgentIntent('Prepare v5 for them')).toEqual({ tool: 'prepare_send_package', fields: { version: '5' }, context: 'collaborator' });
  });

  it('never takes a phrase another tool answers', () => {
    expect(matchAgentIntent('Prepare Glass Harbor for an FL Studio collaborator')).toMatchObject({ tool: 'prepare_fl_studio_package' });
    expect(matchAgentIntent('Get this ready for my mix engineer')).toMatchObject({ tool: 'run_workflow', fields: { workflow: 'mix_handoff' } });
    expect(matchAgentIntent('Prepare this project for release')).toMatchObject({ tool: 'run_workflow', fields: { workflow: 'release_preparation' } });
    expect(matchAgentIntent('Prepare this session')).toMatchObject({ tool: 'run_workflow', fields: { workflow: 'session_preparation' } });
    expect(matchAgentIntent('Prepare a handoff for Maya')).toMatchObject({ clarify: expect.stringContaining('which DAW') });
    expect(matchAgentIntent('Prepare a session report for Maya')).toMatchObject({ tool: 'preview_session_report' });
    expect(matchAgentIntent('Is v5 ready to send to Maya?')).toMatchObject({ tool: 'send_readiness' });
    expect(matchAgentIntent('Get the stems ready to send')).toMatchObject({ tool: 'run_workflow' });
    for (const phrase of ['Prepare v5 for Spotify', 'Prepare v5 for the label', 'Prepare v5 for mastering', 'Prepare the mix for my mix engineer',
      'Prepare the mix for release', 'Get the mix ready for Spotify', 'Package the mix for FL Studio', 'Prepare v5 for me', 'Prepare the stems for Maya',
      'Prepare notes for Maya', 'Prepare the session for Maya', 'Prepare everything for Maya', 'Get the stems ready for Maya']) {
      expect(matchAgentIntent(phrase), phrase).not.toMatchObject({ tool: 'prepare_send_package' });
    }
    expect(matchSendPackageIntent('Send v5 to Maya')).toBeNull();
  });

  it('points "Send v5 to Maya" at the readiness question and the package, and sends nothing', () => {
    const answer = matchAgentIntent('Send v5 to Maya');
    expect(answer).toEqual({ clarify: 'Wavi can\u2019t send mixes yet. Ask \u201cIs v5 ready to send to Maya?\u201d, or \u201cPrepare v5 for Maya\u201d to put a copy in Wavi Outbox.' });
    // The suggested phrase itself routes to the package.
    expect(matchAgentIntent('Prepare v5 for Maya')).toMatchObject({ tool: 'prepare_send_package' });
    expect(matchAgentIntent('Prepare this mix for Maya')).toMatchObject({ tool: 'prepare_send_package' });
    expect(matchAgentIntent('Prepare it for Maya')).toMatchObject({ tool: 'prepare_send_package' });
  });
});
