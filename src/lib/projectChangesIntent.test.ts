import { describe, expect, it } from 'vitest';
import { changesTarget, matchAgentIntent } from './agentIntent';

describe('project_changes phrases', () => {
  it.each([
    ['What changed in Glass Harbor?', { tool: 'project_changes', project: 'Glass Harbor' }],
    ["What's changed in Glass Harbor?", { tool: 'project_changes', project: 'Glass Harbor' }],
    ['What has changed on Glass Harbor', { tool: 'project_changes', project: 'Glass Harbor' }],
    ['What changed in this project?', { tool: 'project_changes' }],
    ['What changed since I published?', { tool: 'project_changes' }],
    ['What changed since I last published?', { tool: 'project_changes' }],
    ["What's new since I published?", { tool: 'project_changes' }],
    ['What changed since the last publish?', { tool: 'project_changes' }],
    ['What changed since I published v4?', { tool: 'project_changes', fields: { version: '4' } }],
    ['What changed since published v4?', { tool: 'project_changes', fields: { version: '4' } }],
    ['What changed since v4 was published?', { tool: 'project_changes', fields: { version: '4' } }],
    ["What's changed in Glass Harbor since I published?", { tool: 'project_changes', project: 'Glass Harbor' }],
    ['What changed since I published v3 of Glass Harbor?', { tool: 'project_changes', project: 'Glass Harbor', fields: { version: '3' } }],
    ['so uh what changed in Glass Harbor', { tool: 'project_changes', project: 'Glass Harbor' }],
    // Audit slice 24 F6: a version after "since I published", and "what's new" with "since I published".
    ['What changed in Glass Harbor since I published v4?', { tool: 'project_changes', project: 'Glass Harbor', fields: { version: '4' } }],
    ['What changed in Glass Harbor since I published version 3?', { tool: 'project_changes', project: 'Glass Harbor', fields: { version: '3' } }],
    ["What's new in Glass Harbor since I published?", { tool: 'project_changes', project: 'Glass Harbor' }],
    ["What's new in Glass Harbor since I published v4?", { tool: 'project_changes', project: 'Glass Harbor', fields: { version: '4' } }],
    ['What changed with Glass Harbor since I published?', { tool: 'project_changes', project: 'Glass Harbor' }],
    ['What changed with this project?', { tool: 'project_changes' }],
    // Audit slice 24 F5: names next to accented or CJK letters read as the companion's ICU matcher reads them.
    ['What changed in Mix東京?', { tool: 'project_changes', project: 'Mix東京' }],
    ['What changed in 東京Mix?', { tool: 'project_changes', project: '東京Mix' }],
    ['What changed in Theó Harbor?', { tool: 'project_changes', project: 'Theó Harbor' }],
  ])('%s', (phrase, intent) => {
    expect(matchAgentIntent(phrase)).toEqual(intent);
  });

  it('routes "what\u2019s new in <project>" to the insight log for that project, as "What did Wavi notice in <project>?"', () => {
    expect(matchAgentIntent("What's new in Glass Harbor?")).toEqual({ tool: 'recent_insights', project: 'Glass Harbor' });
    expect(matchAgentIntent('Anything new in Glass Harbor?')).toEqual({ tool: 'recent_insights', project: 'Glass Harbor' });
    expect(matchAgentIntent('Is there anything new in Glass Harbor')).toEqual({ tool: 'recent_insights', project: 'Glass Harbor' });
    // Unchanged: the selected project and the bare questions.
    expect(matchAgentIntent('Anything new in this project?')).toEqual({ tool: 'recent_insights' });
    expect(matchAgentIntent("What's new?")).toEqual({ tool: 'recent_insights' });
  });

  it('leaves phrases that name a render, a version, a time or a note with their own tools', () => {
    expect(matchAgentIntent('What changed since v4?')).toEqual({ tool: 'diff_versions' });
    expect(matchAgentIntent('What changed since yesterday?', false, new Date(2026, 11, 17))).toMatchObject({ tool: 'diff_versions' });
    expect(matchAgentIntent('What changed in the mix?')).toMatchObject({ tool: 'compare_mix_versions' });
    expect(matchAgentIntent('What changed in the mix since v2?')).toMatchObject({ tool: 'compare_mix_versions' });
    expect(matchAgentIntent("What's new in the latest mix?")).toMatchObject({ tool: 'compare_mix_versions' });
    expect(matchAgentIntent("What changed since Maya's note?")).toMatchObject({ tool: 'note_followup' });
    expect(matchAgentIntent('What happened while I was away?')).toEqual({ tool: 'recent_insights' });
    for (const phrase of ['What changed in Glass Harbor Mix v5?', 'What changed in Ableton?', 'What changed in the chorus?', "What's new in Spotify?",
      'What changed in bounce.wav?', 'What changed in Glass Harbor since yesterday?']) {
      expect(matchAgentIntent(phrase), phrase).not.toMatchObject({ tool: 'project_changes' });
      expect(matchAgentIntent(phrase), phrase).not.toMatchObject({ tool: 'recent_insights', project: expect.anything() });
    }
  });

  it('reads "What changed with <name>?" as a question about a person, never a project', () => {
    expect(matchAgentIntent('What changed with Maya?')).toEqual({ tool: 'collaborator_activity', fields: { author: 'Maya' } });
    expect(matchAgentIntent('What has changed with Maya')).toEqual({ tool: 'collaborator_activity', fields: { author: 'Maya' } });
    expect(matchAgentIntent('What changed with her?')).toEqual({ tool: 'collaborator_activity', context: 'collaborator' });
    // Two words could be a project or a person: nothing runs.
    expect(matchAgentIntent('What changed with Glass Harbor?')).toBeNull();
    expect(matchAgentIntent('What changed with the mix?')).toBeNull();
    expect(matchAgentIntent('What changed with it?')).toBeNull();
    expect(matchAgentIntent("What's new in Mixé?")).toEqual({ tool: 'recent_insights', project: 'Mixé' });
  });

  it('reads a project only from words that can be one', () => {
    expect(changesTarget('Glass Harbor')).toEqual({ project: 'Glass Harbor' });
    expect(changesTarget('my project')).toEqual({});
    expect(changesTarget(undefined)).toEqual({});
    for (const target of ['the chorus', 'Maya\u2019s notes', 'FL Studio', 'Mix v5', 'stems', 'track.wav']) expect(changesTarget(target), target).toBeNull();
  });
});
