import { describe, expect, it } from 'vitest';
import { matchAgentIntent, resolveAgentProjectId, scopedMeasuringTarget } from './agentIntent';

// Slice 25: Mix Check, Delivery Check and Mix Version Compare for a named project. The companion's
// WaviAgentCommand.route reads the same phrases the same way (wavi-agent ScopedChecksAndCancelTests.swift).
describe('project-scoped measuring phrases', () => {
  it.each([
    ['Check my mix in Glass Harbor', { tool: 'check_mix', project: 'Glass Harbor' }],
    ['Check the mix for Glass Harbor', { tool: 'check_mix', project: 'Glass Harbor' }],
    ['Check my mix on Glass Harbor', { tool: 'check_mix', project: 'Glass Harbor' }],
    ['Check the latest mix in Glass Harbor', { tool: 'check_mix', project: 'Glass Harbor' }],
    ['How loud is my mix in Glass Harbor?', { tool: 'check_mix', project: 'Glass Harbor' }],
    ['Is my mix too loud in Glass Harbor', { tool: 'check_mix', project: 'Glass Harbor' }],
    ['Check the mix for clipping in Glass Harbor', { tool: 'check_mix', project: 'Glass Harbor' }],
    ['Check the mix for Spotify in Glass Harbor', { tool: 'check_mix', project: 'Glass Harbor', fields: { target: 'spotify' } }],
    ['Check delivery for Glass Harbor', { tool: 'check_delivery', project: 'Glass Harbor', fields: { preset: 'distribution' } }],
    ['Check the delivery for Glass Harbor', { tool: 'check_delivery', project: 'Glass Harbor', fields: { preset: 'distribution' } }],
    // The project used to be read as part of the preset phrase and silently dropped.
    ['Check the master for distribution in Glass Harbor', { tool: 'check_delivery', project: 'Glass Harbor', fields: { preset: 'distribution' } }],
    ['Compare the last two mixes in Glass Harbor', { tool: 'compare_mix_versions', project: 'Glass Harbor' }],
    ['Compare the latest two bounces on Glass Harbor', { tool: 'compare_mix_versions', project: 'Glass Harbor' }],
    ['Compare Mix v3 to Mix v2 in Glass Harbor', { tool: 'compare_mix_versions', project: 'Glass Harbor', fields: { from: 'Mix v2', to: 'Mix v3' } }],
    // Used to be a reference comparison against "the last version in Glass Harbor".
    ['Compare my mix to the last version in Glass Harbor', { tool: 'compare_mix_versions', project: 'Glass Harbor' }],
    // A name with "in" in it: the split that leaves a routed phrase wins.
    ['Check my mix in Lost in Tokyo', { tool: 'check_mix', project: 'Lost in Tokyo' }],
    ['Check my mix in Theó Harbor', { tool: 'check_mix', project: 'Theó Harbor' }],
    ['Check my mix in Glass Harbor.', { tool: 'check_mix', project: 'Glass Harbor.' }],
    ['Check my mix in Glass Harbor?', { tool: 'check_mix', project: 'Glass Harbor' }],
    // "This project" means the selected one.
    ['Check my mix in this project', { tool: 'check_mix' }],
    ['Compare the last two mixes', { tool: 'compare_mix_versions' }],
  ])('%s', (phrase, expected) => {
    expect(matchAgentIntent(phrase)).toEqual(expected);
  });

  it.each([
    ['Check the mix for Spotify', { tool: 'check_mix', fields: { target: 'spotify' } }],
    ['Check the mix for clipping', { tool: 'check_mix' }],
    ['Check the mix for distribution', { tool: 'check_delivery', fields: { preset: 'distribution' } }],
    ['Check my mix for the label', { tool: 'check_delivery', fields: { preset: 'label' } }],
    ['Check my mix', { tool: 'check_mix' }],
    ['Compare the last two versions', { tool: 'diff_versions' }],
    ['Compare my mix to Lost in Tokyo', { tool: 'compare_mix_to_reference', fields: { reference: 'Lost in Tokyo' } }],
  ])('keeps what "%s" meant before', (phrase, expected) => {
    expect(matchAgentIntent(phrase)).toEqual(expected);
  });

  it.each([
    'Check my mix in the chorus', 'Check my mix for her', 'Check my mix in Ableton', 'Check delivery for mastering',
    'Check the mix in Glass Harbor Mix v5', 'Check the stems in Glass Harbor',
  ])('never reads a non-project as a project: %s', phrase => {
    const intent = matchAgentIntent(phrase) as { project?: string } | null;
    expect(intent?.project).toBeUndefined();
  });

  // Slice 25 audit F2: measurement, platform, listening, pronoun and time words after "for" or "on" are not a project,
  // so these fall back as they did before scoped checks; "in <project> for <target>" keeps both.
  it.each([
    'Check my mix for true peak', 'Check my mix for headroom', 'Check my mix for streaming', 'Check my mix for radio',
    'Check my mix for balance', 'Check my mix for now', 'Check my mix for you', 'Check my mix for TikTok', 'Check my mix for Deezer',
    'Check my mix for Bandcamp', 'Check my mix on headphones', 'Check my mix for tomorrow',
  ])('does not read a measuring target or a non-project word as a project: %s', phrase => {
    expect(matchAgentIntent(phrase)).toBeNull();
  });

  it.each([
    ['Check my mix in Glass Harbor for Spotify', { tool: 'check_mix', project: 'Glass Harbor', fields: { target: 'spotify' } }],
    ['Check my mix in Glass Harbor for Apple Music', { tool: 'check_mix', project: 'Glass Harbor', fields: { target: 'apple_music' } }],
    ['Check my mix in Glass Harbor for mastering', { tool: 'check_delivery', project: 'Glass Harbor', fields: { preset: 'mastering_handoff' } }],
    // Mix Check measures these anyway, so the words are left out and the project kept.
    ['Check my mix in Glass Harbor for true peak', { tool: 'check_mix', project: 'Glass Harbor' }],
    ['Check my mix in Glass Harbor for TikTok', { tool: 'check_mix', project: 'Glass Harbor' }],
    ['Check my mix in Glass Harbor now', { tool: 'check_mix', project: 'Glass Harbor' }],
    ['Check my mix for Maya tomorrow', { tool: 'check_mix', project: 'Maya' }],
    // A name whose last words are not a target stays whole.
    ['Check my mix in Night for Day', { tool: 'check_mix', project: 'Night for Day' }],
  ])('splits the project from what to measure it for: %s', (phrase, expected) => {
    expect(matchAgentIntent(phrase)).toEqual(expected);
  });

  it('never drops a delivery spec to keep the project', () => {
    // Dropping "for the label" would run the distribution preset instead, so this falls back.
    expect(matchAgentIntent('Check delivery in Glass Harbor for the label')).toBeNull();
  });

  it('rejects platform, delivery, problem and pronoun words as a project', () => {
    for (const word of ['Spotify', 'apple music', 'club', 'mastering', 'the label', 'distribution', 'clipping', 'mono', 'phase', 'him', 'them', 'her', '“Mix.wav”',
      'true peak', 'headroom', 'streaming', 'radio', 'headphones', 'TikTok', 'you', 'now', 'tomorrow', 'loud-master']) {
      expect(scopedMeasuringTarget(word)).toBeNull();
    }
    expect(scopedMeasuringTarget('this project')).toEqual({});
    expect(scopedMeasuringTarget('Glass Harbor')).toEqual({ project: 'Glass Harbor' });
  });

  it('runs on the named project, and an unknown or ambiguous name runs nowhere (the composer asks which project)', () => {
    const projects = [{ id: 'gh', project_name: 'Glass Harbor' }, { id: 'nd', project_name: 'Night Drive' },
      { id: 'twin-1', project_name: 'Twin' }, { id: 'twin-2', project_name: 'Twin' }];
    const id = (phrase: string) => resolveAgentProjectId(matchAgentIntent(phrase) as never, projects, 'nd', undefined, '');
    expect(id('Check my mix in Glass Harbor')).toBe('gh');
    expect(id('Check delivery for Glass Harbor')).toBe('gh');
    expect(id('Compare the last two mixes in Glass Harbor')).toBe('gh');
    expect(id('Check my mix')).toBe('nd');
    expect(id('Check my mix in Moonlight Parade')).toBeUndefined();
    expect(id('Check my mix in Twin')).toBeUndefined();
  });
});
