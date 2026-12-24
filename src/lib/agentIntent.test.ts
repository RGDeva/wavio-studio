import { describe, expect, it } from 'vitest';
import { dawIdFromName, matchAgentIntent, presentWorkflow, resolveCollaboratorReference, resolveMeaningAnswer, playerHandoffReceipt, resolveAgentProject, resolveAgentProjectId, sinceCutoff } from './agentIntent';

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
    if (!intent || !('tool' in intent)) throw new Error('Expected a note reference');
    const selected = { id: 'selected', project_name: 'Selected project' };
    const note = { id: 'note', project_name: 'Note project' };
    expect(resolveAgentProjectId(intent, [selected, note], selected.id, note.id, note.id)).toBe(note.id);
    expect(resolveAgentProjectId(intent, [selected], selected.id, note.id, note.id)).toBeUndefined();
  });
});

describe('sender phrase meaning choice', () => {
  it('asks whether a sender phrase means a review note or stem files', () => {
    const intent = matchAgentIntent('Find the harmony Maya sent.');
    if (!intent || !('chooseMeaning' in intent)) throw new Error('Expected a meaning choice');
    expect(intent.chooseMeaning.question).toBe('Did you mean Maya’s note about the harmony, or harmony stem files?');
    expect(intent.chooseMeaning.options.map(option => option.command)).toEqual([
      'Take me to Maya’s note about the harmony', 'Find the harmony stem',
    ]);
    expect(intent.chooseMeaning.options[0].receiptCaveat).toBeUndefined();
    expect(intent.chooseMeaning.options[1].receiptCaveat).toBe('Wavi doesn’t record who sent a file, so this isn’t confirmed as Maya’s.');
    expect(matchAgentIntent('find the lead vocal that Maya shared')).toHaveProperty('chooseMeaning');
    expect(matchAgentIntent('Find the bass stems Maya uploaded')).toHaveProperty('chooseMeaning');
  });

  it('leaves note, version and link wording to the existing patterns', () => {
    expect(matchAgentIntent('Find the note Maya sent.')).toHaveProperty('clarify');
    expect(matchAgentIntent('Find the latest version Maya sent')).not.toHaveProperty('chooseMeaning');
    expect(matchAgentIntent('Find the harmony stem')).toMatchObject({ tool: 'find_stem', fields: { role: 'harmony' } });
  });

  it('routes each option command to a typed Studio action', () => {
    expect(matchAgentIntent('Take me to Maya’s note about the harmony')).toEqual({
      tool: 'navigate_to_comment', fields: { query: 'Take me to Maya’s note about the harmony' },
    });
    // "bass note" must not be read as author "Maya's bas" by the possessive pattern.
    expect(matchAgentIntent("Take me to Maya's note about the bass")).toMatchObject({ fields: { query: "Take me to Maya's note about the bass" } });
    expect(matchAgentIntent("Take me to Maya's latest comment")).toEqual({ tool: 'navigate_to_comment', fields: { author: 'Maya' } });
  });

  it('resolves a typed or spoken answer to the same option as a click', () => {
    const intent = matchAgentIntent('Find the harmony Maya sent');
    if (!intent || !('chooseMeaning' in intent)) throw new Error('Expected a meaning choice');
    const [note, stems] = intent.chooseMeaning.options;
    for (const answer of ['A', 'a.', 'option A', 'the first one', 'the note', "Take me to Maya's note about the harmony"]) {
      expect(resolveMeaningAnswer(answer, intent.chooseMeaning.options)).toBe(note);
    }
    for (const answer of ['B', 'second', 'the stems', 'stem files', 'Find the harmony stem.', 'Harmony stem files']) {
      expect(resolveMeaningAnswer(answer, intent.chooseMeaning.options)).toBe(stems);
    }
    expect(resolveMeaningAnswer('play the latest mix', intent.chooseMeaning.options)).toBeNull();
  });
});

describe('version-scoped requests', () => {
  it('finds a stem on the current version and diffs since a named version', () => {
    expect(matchAgentIntent('Find the harmony on this version.')).toEqual({ tool: 'find_stem', fields: { role: 'harmony' } });
    expect(matchAgentIntent('find the lead vocal stem in the current version')).toEqual({ tool: 'find_stem', fields: { role: 'lead vocal' } });
    expect(matchAgentIntent('Find the note on this version')).not.toHaveProperty('tool', 'find_stem');
    expect(matchAgentIntent('What changed since V1?')).toEqual({ tool: 'diff_versions' });
    expect(matchAgentIntent("what's changed since version 2")).toEqual({ tool: 'diff_versions' });
  });

  it('resolves letters beyond B for longer stem lists', () => {
    const options = ['a', 'b', 'c'].map(name => ({ label: `${name}.wav`, detail: 'Indexed stem', command: `Find the ${name} stem` }));
    expect(resolveMeaningAnswer('C', options)).toBe(options[2]);
    expect(resolveMeaningAnswer('the third one', options)).toBe(options[2]);
    expect(resolveMeaningAnswer('the stems', options)).toBeNull();
  });
});

describe('project intelligence follow-ups', () => {
  const now = new Date(2026, 11, 17, 15, 30);
  it.each([
    ['Which plugins am I missing?', { tool: 'missing_dependencies' }],
    ['am I missing any samples', { tool: 'missing_dependencies' }],
    ['What is preventing this project from opening in another DAW?', { tool: 'cross_daw_blockers' }],
    ['What’s stopping this project from opening in FL Studio?', { tool: 'cross_daw_blockers', fields: { targetDaw: 'fl-studio' } }],
    ['Can I open this project in Logic?', { tool: 'cross_daw_blockers', fields: { targetDaw: 'logic' } }],
    ['Why can’t Pro Tools open this session?', { tool: 'cross_daw_blockers', fields: { targetDaw: 'pro-tools' } }],
    ['Summarize this session.', { tool: 'project_summary' }],
    ['catch me up on this project', { tool: 'project_summary' }],
    ['Compare this version with the previous one.', { tool: 'diff_versions' }],
    ['What did Maya change?', { tool: 'collaborator_activity', fields: { author: 'Maya' } }],
    ['what did Maya Chen say on this version', { tool: 'collaborator_activity', fields: { author: 'Maya Chen' } }],
    ['What did she change?', { tool: 'collaborator_activity', context: 'collaborator' }],
  ])('routes %s', (utterance, expected) => {
    expect(matchAgentIntent(utterance, false, now)).toEqual(expected);
  });

  it('turns “since yesterday” into the start of the previous local day', () => {
    const intent = matchAgentIntent('What changed since yesterday?', false, now);
    expect(intent).toEqual({ tool: 'diff_versions', fields: { since: new Date(2026, 11, 16).toISOString() } });
    expect(sinceCutoff('today', now)).toBe(new Date(2026, 11, 17).toISOString());
    expect(sinceCutoff('last month', now)).toBeNull();
    // Named versions keep the existing route.
    expect(matchAgentIntent('What changed since V1?', false, now)).toEqual({ tool: 'diff_versions' });
  });

  it('asks which DAW instead of guessing an unknown one, and does not treat “you” as a collaborator', () => {
    expect(matchAgentIntent('Can I open this project in GarageBand?')).toHaveProperty('clarify');
    expect(matchAgentIntent('What did you change?')).not.toMatchObject({ tool: 'collaborator_activity' });
    expect(dawIdFromName('Ableton Live')).toBe('ableton');
    expect(dawIdFromName('Cubase')).toBeUndefined();
  });

  it('resolves “the harmony she returned” only inside a pinned Room', () => {
    expect(matchAgentIntent('Find the harmony she returned', true)).toEqual({ tool: 'find_room_contribution', context: 'collaborator', fields: { track: 'harmony' } });
    expect(matchAgentIntent('Find the harmony she returned', false)).toHaveProperty('clarify');
    expect(matchAgentIntent('Find the harmony Maya returned', true)).toMatchObject({ tool: 'find_room_contribution', fields: { author: 'Maya', track: 'harmony' } });
    expect(matchAgentIntent('Find the harmony Maya returned', false)).toHaveProperty('chooseMeaning');
  });

  it('binds a pronoun only to a verified collaborator in the same project', () => {
    expect(resolveCollaboratorReference(null, 'p')).toHaveProperty('failure', expect.stringContaining('Who do you mean?'));
    expect(resolveCollaboratorReference({ projectId: 'other', name: 'Maya Chen' }, 'p')).toHaveProperty('failure');
    expect(resolveCollaboratorReference({ projectId: 'p', name: 'Maya Chen' }, 'p')).toEqual({ author: 'Maya Chen' });
  });
});

describe('workflow requests', () => {
  it.each([
    ['Prepare this session.', { workflow: 'session_preparation' }],
    ['get my session ready', { workflow: 'session_preparation' }],
    ['Work through Maya’s notes', { workflow: 'review_note_resolution', author: 'Maya' }],
    ['Prepare a handoff for FL Studio', { workflow: 'collaborator_handoff', targetDaw: 'fl-studio' }],
    ['Hand this off to a REAPER user', { workflow: 'collaborator_handoff', targetDaw: 'reaper' }],
    ['set up a collaborator handoff', { workflow: 'collaborator_handoff' }],
    ['Is this ready for release?', { workflow: 'release_preparation' }],
    ['check the missing dependencies', { workflow: 'missing_dependency_inspection' }],
  ])('routes %s', (utterance, fields) => {
    expect(matchAgentIntent(utterance)).toEqual({ tool: 'run_workflow', fields });
  });

  it('asks whose notes or which DAW instead of guessing, and resolves “her notes” from context', () => {
    expect(matchAgentIntent('Resolve the review notes')).toHaveProperty('clarify');
    expect(matchAgentIntent('Prepare a handoff for GarageBand')).toHaveProperty('clarify');
    expect(matchAgentIntent('Work through her notes')).toEqual({ tool: 'run_workflow', context: 'collaborator', fields: { workflow: 'review_note_resolution' } });
  });
});

describe('workflow presentation', () => {
  const step = (id: string, effect: 'read_only' | 'local_mutation' | 'externally_visible', status: string, extra = {}) =>
    ({ id, title: id, tool: 'find_latest_version' as const, effect, approval: effect === 'read_only' ? 'none' as const : 'required' as const, required: id === 'latest', status: status as never, ...extra });
  const base = { runId: 'r', workflow: 'collaborator_handoff' as const, title: 'Prepare a collaborator handoff', projectId: 'p' };

  it('states the plan and the number of approvals before anything runs', () => {
    const view = presentWorkflow({ ...base, status: 'proposed', recovery: ['start', 'cancel'],
      steps: [step('missing', 'read_only', 'pending'), step('package', 'local_mutation', 'pending'), step('link', 'externally_visible', 'pending')] });
    expect(view).toMatchObject({ stage: 'Proposed', headline: 'Prepare a collaborator handoff: 3 steps, 2 need your approval. Start?' });
    expect(view.steps.map(entry => entry.effect)).toEqual(['Read-only', 'Writes on this Mac', 'Visible to others']);
    expect(view.decisions.map(entry => entry.label)).toEqual(['Start', 'Cancel workflow']);
  });

  it('carries the pending step’s token only for approval, and explains a stop', () => {
    const awaiting = presentWorkflow({ ...base, status: 'awaiting_approval', recovery: ['approve', 'skip', 'cancel'],
      steps: [step('missing', 'read_only', 'verified', { summary: 'Nothing missing.' }), step('link', 'externally_visible', 'awaiting_approval', { approvalSummary: 'Mix and stems, no downloads.', approvalToken: 't-1' })] });
    expect(awaiting).toMatchObject({ stage: 'Awaiting approval', approvalToken: 't-1', headline: 'Prepare a collaborator handoff: approve “link”? Mix and stems, no downloads.' });
    expect(awaiting.steps[0].detail).toBe('Nothing missing.');
    const failed = presentWorkflow({ ...base, title: 'Check release readiness', status: 'failed', recovery: ['retry', 'cancel'],
      steps: [step('latest', 'read_only', 'failed', { reason: 'No confirmed project version is indexed.' })] });
    expect(failed).toMatchObject({ stage: 'Failed', approvalToken: undefined, headline: 'Check release readiness stopped at “latest”: No confirmed project version is indexed.' });
  });
});

describe('spoken language the producer actually uses', () => {
  it('ignores lead-in fillers and polite tails', () => {
    expect(matchAgentIntent('Um, okay, which plugins am I missing?')).toEqual(matchAgentIntent('Which plugins am I missing?'));
    expect(matchAgentIntent('hey wavi summarize this session thanks')).toEqual({ tool: 'project_summary' });
  });
  it('runs nothing when the request changes course partway', () => {
    for (const text of ['Create a share link, actually never mind', 'Play the hook no wait the bridge', 'Approve the version, scratch that'])
      expect(matchAgentIntent(text)).toEqual({ clarify: 'You changed course partway through. Say the one request you want.' });
  });
  it('asks about one collaborator at a time', () => {
    expect(matchAgentIntent('What did Maya and Jordan change?')).toEqual({ clarify: 'One collaborator at a time. Ask “What did Maya change?”, then ask about the next person.' });
  });
});

describe('cross-DAW and link phrasing parity with Wavi Agent', () => {
  it('accepts “this” without naming the project, and “why can’t I open…”', () => {
    expect(matchAgentIntent('What’s stopping this from opening in FL Studio?')).toEqual({ tool: 'cross_daw_blockers', fields: { targetDaw: 'fl-studio' } });
    expect(matchAgentIntent('Why can’t I open this in REAPER?')).toEqual({ tool: 'cross_daw_blockers', fields: { targetDaw: 'reaper' } });
    expect(matchAgentIntent('What’s preventing this from opening in another DAW?')).toEqual({ tool: 'cross_daw_blockers' });
  });
  it('routes a review link and its performance the same way the Agent does', () => {
    expect(matchAgentIntent('Make a private review link for this version.')).toEqual({ tool: 'create_private_link' });
    expect(matchAgentIntent('Show me how this link performed.')).toEqual({ tool: 'link_listener_analytics' });
  });
});

describe('Sample Scout requests', () => {
  it.each([
    ['Find samples that fit this session.', undefined],
    ['find me a kick that fits', 'kick'],
    ['Any vocal chops in key?', 'vocal chop'],
    ['What samples would work here?', undefined],
    ['um, find me a snare sample that works with this beat', 'snare'],
    ['Find drums that fit', 'drums'],
    ['Find melodic samples that fit', 'melodic'],
    ['Do I have any 808s in key?', '808'],
    ['What loops would work here?', 'loop'],
    ['Suggest some hi hats that fit', 'hat'],
    ['Find samples for this session', undefined],
    ['Sample suggestions', undefined],
  ])('routes %s to find_samples with role %s', (utterance, role) => {
    expect(matchAgentIntent(utterance)).toEqual(role ? { tool: 'find_samples', fields: { role } } : { tool: 'find_samples' });
  });

  it('does not read other things that "fit" as a sample search', () => {
    expect(matchAgentIntent('Find me a plugin that fits')).not.toMatchObject({ tool: 'find_samples' });
    expect(matchAgentIntent('Am I missing any samples?')).toEqual({ tool: 'missing_dependencies' });
    expect(matchAgentIntent('Show me all the vocal stems.')).toMatchObject({ tool: 'list_stems' });
  });
});

describe('plugin chain recipes', () => {
  it('routes sharing a chain to an export preview with the spoken track', () => {
    expect(matchAgentIntent('Share the vocal chain.')).toEqual({ tool: 'export_plugin_recipe', fields: { track: 'vocal' } });
    expect(matchAgentIntent('Export the plugin chain on the vocal track')).toEqual({ tool: 'export_plugin_recipe', fields: { track: 'vocal' } });
    expect(matchAgentIntent('export the fx chain from Lead Vox')).toEqual({ tool: 'export_plugin_recipe', fields: { track: 'Lead Vox' } });
    expect(matchAgentIntent('Share the plugin chain.')).toEqual({ clarify: expect.stringContaining('Which track') });
  });

  it('routes rebuild and check questions to the read-only check, with the DAW resolved', () => {
    expect(matchAgentIntent('Can I rebuild this chain in FL Studio?')).toEqual({ tool: 'check_plugin_recipe', context: 'recipe', fields: { targetDaw: 'fl-studio' } });
    expect(matchAgentIntent('Check this recipe for REAPER')).toEqual({ tool: 'check_plugin_recipe', context: 'recipe', fields: { targetDaw: 'reaper' } });
    expect(matchAgentIntent('can I rebuild the vocal chain in Logic?')).toEqual({ tool: 'check_plugin_recipe', fields: { track: 'vocal', targetDaw: 'logic' } });
    expect(matchAgentIntent('Check Lead Vox.wavi-recipe.json for Pro Tools')).toEqual({ tool: 'check_plugin_recipe', fields: { path: 'Lead Vox.wavi-recipe.json', targetDaw: 'pro-tools' } });
    expect(matchAgentIntent('Can I rebuild this chain in Bitwig?')).toEqual({ clarify: expect.stringContaining('which DAW') });
  });
});

describe('Mix Check intents', () => {
  it('routes the composer chip phrase "Check the latest mix" to check_mix with no extra fields', () => {
    expect(matchAgentIntent('Check the latest mix')).toEqual({ tool: 'check_mix' });
    expect(matchAgentIntent('Check the latest mix.')).toEqual({ tool: 'check_mix' });
  });

  it.each([
    ['Is this mix ready for Spotify?', 'spotify'],
    ['Is it ready for Apple Music?', 'apple_music'],
    ['Is my master loud enough for YouTube?', 'youtube'],
    ['Check the master for Tidal', 'tidal'],
    ['Is the master ready for club?', 'loud_master'],
  ])('routes %s to check_mix with target %s', (utterance, target) => {
    expect(matchAgentIntent(utterance)).toEqual({ tool: 'check_mix', fields: { target } });
  });

  it.each([
    'Is my master too loud?', 'How loud is the master?', 'How loud is my mix?', 'Check the mix for clipping',
    'Is the mix clipping?', 'Check my master', 'Check the mix', 'What is the loudness of my master?', 'Measure the latest bounce',
  ])('routes %s to check_mix', utterance => {
    expect(matchAgentIntent(utterance)).toEqual({ tool: 'check_mix' });
  });

  it('asks which platform when the destination is unknown', () => {
    expect(matchAgentIntent('Is this mix ready for SoundCloud?')).toMatchObject({ clarify: expect.stringContaining('Spotify, Apple Music') });
  });

  it('compares with a named reference and asks which one when none is named', () => {
    expect(matchAgentIntent('Compare my mix to Midnight City')).toEqual({ tool: 'compare_mix_to_reference', fields: { reference: 'Midnight City' } });
    expect(matchAgentIntent('Compare the master against “Blinding Lights.wav”')).toEqual({ tool: 'compare_mix_to_reference', fields: { reference: 'Blinding Lights.wav' } });
    expect(matchAgentIntent('Compare the mix with the reference')).toMatchObject({ clarify: expect.stringContaining('Which reference?') });
    expect(matchAgentIntent('Compare my mix to the reference track.')).toMatchObject({ clarify: expect.stringContaining('Which reference?') });
  });

  it('leaves existing routes alone', () => {
    expect(matchAgentIntent('Is this ready for release?')).toMatchObject({ tool: 'run_workflow', fields: { workflow: 'release_preparation' } });
    expect(matchAgentIntent('Compare the latest two versions.')).toMatchObject({ tool: 'diff_versions' });
    expect(matchAgentIntent('Compare this version with the previous one')).toMatchObject({ tool: 'diff_versions' });
    expect(matchAgentIntent('Find the vocal stem on this version')).toMatchObject({ tool: 'find_stem' });
    expect(matchAgentIntent('Share the vocal chain')).toMatchObject({ tool: 'export_plugin_recipe' });
  });
});

describe('Take Review intents', () => {
  const now = new Date(2026, 11, 24, 15, 0);
  const today = new Date(2026, 11, 24).toISOString();
  const yesterday = new Date(2026, 11, 23).toISOString();

  it.each([
    ['Which vocal takes clipped?', { source: 'vocal' }],
    ['Which takes clipped?', undefined],
    ['Which takes are too quiet?', undefined],
    ['Review the vocal takes', { source: 'vocal' }],
    ['Check the takes from today', { since: today }],
    ['Any takes with a noise problem?', undefined],
    ['Which takes are clipping?', undefined],
    ['Did any takes clip?', undefined],
    ['Did any of the vocal takes clip?', { source: 'vocal' }],
    ['Any noisy takes?', undefined],
    ['Are any of the guitar takes too quiet?', { source: 'guitar' }],
    ['Which of my takes have noise problems?', undefined],
    ['Review the lead vox takes', { source: 'lead vox' }],
    ['Check today’s takes', { since: today }],
    ['Check the guitar takes since yesterday', { source: 'guitar', since: yesterday }],
    ['Which takes from yesterday clipped?', { since: yesterday }],
    ['Review the takes from last session', { since: 'last session' }],
    ['Check the last session’s vocal takes', { source: 'vocal', since: 'last session' }],
    ['Check the takes for clipping', undefined],
    ['Is the vocal take clipping?', { source: 'vocal' }],
    ['Um, review my takes, please', undefined],
    ['Take review', undefined],
  ])('routes %s to review_takes', (utterance, fields) => {
    expect(matchAgentIntent(utterance, false, now)).toEqual(fields ? { tool: 'review_takes', fields } : { tool: 'review_takes' });
  });

  it('keeps mix check, stems, notes and samples on their own routes', () => {
    expect(matchAgentIntent('Check the mix for clipping', false, now)).toEqual({ tool: 'check_mix' });
    expect(matchAgentIntent('Is the mix clipping?', false, now)).toEqual({ tool: 'check_mix' });
    expect(matchAgentIntent('Check for clipping', false, now)).toEqual({ tool: 'check_mix' });
    expect(matchAgentIntent('Show me all the vocal stems', false, now)).toEqual({ tool: 'list_stems', fields: { role: 'vocal' } });
    expect(matchAgentIntent('Take me to Maya’s note', false, now)).toEqual({ tool: 'navigate_to_comment', fields: { author: 'Maya' } });
    expect(matchAgentIntent('Find the vocal stem on this version', false, now)).toMatchObject({ tool: 'find_stem' });
    expect(matchAgentIntent('What changed since yesterday?', false, now)).toMatchObject({ tool: 'diff_versions' });
    expect(matchAgentIntent('Review the mix takes', false, now)).not.toMatchObject({ tool: 'review_takes' });
  });
});

describe('Mix Version Compare intents', () => {
  const versions = (fields?: Record<string, string>) => (fields ? { tool: 'compare_mix_versions', fields } : { tool: 'compare_mix_versions' });

  it.each([
    ['Compare this mix to the last version', versions()],
    ['Compare this mix to the last version.', versions()],
    ['compare my mix with the previous bounce', versions()],
    ['Compare the mix against the older version', versions()],
    ['compare the new bounce to the old one', versions()],
    ['Compare the latest mix with the previous one', versions()],
    ['compare the new version of the mix to the last one', versions()],
    ['Compare my mix to v2', versions({ from: 'v2' })],
    ['compare the new bounce with mix v2', versions({ from: 'mix v2' })],
    ['Compare Mix v3 to the previous version', versions({ to: 'Mix v3' })],
    ['Compare Mix v3 to Mix v2', versions({ from: 'Mix v2', to: 'Mix v3' })],
    ['Compare Night Drive Mix v3 to Night Drive Mix v2', versions({ from: 'Night Drive Mix v2', to: 'Night Drive Mix v3' })],
    ['Is Night Drive v3 louder than v2?', versions({ from: 'v2', to: 'Night Drive v3' })],
    ['compare v3 of the mix with v2', versions({ from: 'v2', to: 'v3' })],
    ['compare master v2 and master v3', versions({ from: 'master v2', to: 'master v3' })],
    ['compare mix v3 vs mix v2', versions({ from: 'mix v2', to: 'mix v3' })],
    ['What changed in the mix since v2?', versions({ from: 'v2' })],
    ['what’s changed in the master since version 2', versions({ from: 'version 2' })],
    ['What changed in the mix since the last version?', versions()],
    ['What changed since mix v2?', versions({ from: 'mix v2' })],
    ['what changed since v2 of the mix', versions({ from: 'v2' })],
    ['What changed since the last bounce?', versions()],
    ['what changed in the new bounce', versions()],
    ['What changed in the mix?', versions()],
    ['What’s new in the latest mix?', versions()],
    ['What changed between mix v2 and mix v3?', versions({ from: 'mix v2', to: 'mix v3' })],
    ['what is the difference between v3 and v2 of the mix', versions({ from: 'v2', to: 'v3' })],
    ['Did the new bounce get louder?', versions()],
    ['did the new mix get quieter than the last one', versions()],
    ['Is the new master more limited?', versions()],
    ['is the latest bounce more compressed than the previous version', versions()],
    ['Did the mix get louder?', versions()],
    ['Is v3 more compressed than v2?', versions({ from: 'v2', to: 'v3' })],
    ['is mix v3 louder than mix v2', versions({ from: 'mix v2', to: 'mix v3' })],
    ['Did v4 get brighter than v3?', versions({ from: 'v3', to: 'v4' })],
    ['Is v3 louder?', versions({ to: 'v3' })],
    ['Is Mix v3 wider than the last version?', versions({ to: 'Mix v3' })],
  ])('routes %s', (utterance, expected) => {
    expect(matchAgentIntent(utterance)).toEqual(expected);
  });

  it('keeps the existing Mix Check, reference and project-version routes', () => {
    expect(matchAgentIntent('Check the latest mix')).toEqual({ tool: 'check_mix' });
    expect(matchAgentIntent('Is my mix too loud?')).toEqual({ tool: 'check_mix' });
    expect(matchAgentIntent('Is this mix ready for Spotify?')).toEqual({ tool: 'check_mix', fields: { target: 'spotify' } });
    // A reference is somebody else's record, not a version of this mix.
    expect(matchAgentIntent('Compare my mix to Midnight City')).toEqual({ tool: 'compare_mix_to_reference', fields: { reference: 'Midnight City' } });
    expect(matchAgentIntent('Compare my mix to the reference')).toHaveProperty('clarify');
    expect(matchAgentIntent('How does my mix compare to Blinding Lights?')).toMatchObject({ tool: 'compare_mix_to_reference' });
    // Bare version names without a render word stay on Studio's project-version diff.
    expect(matchAgentIntent('What changed since V1?')).toEqual({ tool: 'diff_versions' });
    expect(matchAgentIntent('What changed since v2?')).toEqual({ tool: 'diff_versions' });
    expect(matchAgentIntent("what's changed since version 2")).toEqual({ tool: 'diff_versions' });
    expect(matchAgentIntent('Compare this version with the previous one.')).toEqual({ tool: 'diff_versions' });
    expect(matchAgentIntent('Compare the latest two versions.')).toMatchObject({ tool: 'diff_versions' });
    expect(matchAgentIntent('What changed between these two versions?')).toMatchObject({ tool: 'diff_versions', context: 'versionPair' });
    expect(matchAgentIntent('What changed since yesterday?', false, new Date(2026, 11, 17))).toMatchObject({ tool: 'diff_versions' });
    expect(matchAgentIntent('What did Maya change?')).toEqual({ tool: 'collaborator_activity', fields: { author: 'Maya' } });
    expect(matchAgentIntent('Which vocal takes clipped?')).toMatchObject({ tool: 'review_takes' });
    expect(matchAgentIntent('What changed in this project?')).not.toMatchObject({ tool: 'compare_mix_versions' });
  });

  it('routes the bounce hint phrase: two quoted WAV or AIFF names, newer first', () => {
    expect(matchAgentIntent('Compare \u201cGlass Harbor Mix v3.wav\u201d with \u201cGlass Harbor Mix v2.wav\u201d'))
      .toEqual(versions({ from: 'Glass Harbor Mix v2.wav', to: 'Glass Harbor Mix v3.wav' }));
    expect(matchAgentIntent('compare "GH_final_master_2026-12-24.aif" to "GH final master.aiff".'))
      .toEqual(versions({ from: 'GH final master.aiff', to: 'GH_final_master_2026-12-24.aif' }));
    // Names that are not WAV or AIFF renders stay on their own routes: a quoted record is a reference.
    expect(matchAgentIntent('Compare \u201cMix v3.mp3\u201d with \u201cMix v2.mp3\u201d')).not.toMatchObject({ fields: { from: 'Mix v2.mp3' } });
    expect(matchAgentIntent('Compare my mix to \u201cMidnight City\u201d')).not.toMatchObject({ tool: 'compare_mix_versions' });
    expect(matchAgentIntent('Compare \u201cMix v3.wav\u201d with Mix v2.wav')).not.toEqual(versions({ from: 'Mix v2.wav', to: 'Mix v3.wav' }));
  });

  it('does not read a bare comparison of two version numbers as mix versions without a render word', () => {
    expect(matchAgentIntent('Compare v3 to v2')).not.toMatchObject({ tool: 'compare_mix_versions' });
    expect(matchAgentIntent('Compare my mix to Version 2 by Someone')).toMatchObject({ tool: 'compare_mix_to_reference' });
  });
});

describe('Delivery Check intents', () => {
  const delivery = (preset: string) => ({ tool: 'check_delivery', fields: { preset } });

  it.each([
    ['Is this master ready to deliver?', 'distribution'],
    ['Check the master for distribution', 'distribution'],
    ['Is this ready for the label?', 'label'],
    ['Check this file for mastering', 'mastering_handoff'],
    ['Is the bounce ready to send to mastering?', 'mastering_handoff'],
    ['Is this mix ready for mastering?', 'mastering_handoff'],
    ['Is the master ready for the distributor?', 'distribution'],
    ['Is my master ready for delivery?', 'distribution'],
    ['Can I send this to the label?', 'label'],
    ['Is this master deliverable?', 'distribution'],
    ['Run a delivery check', 'distribution'],
  ])('routes %s to check_delivery with preset %s', (utterance, preset) => {
    expect(matchAgentIntent(utterance)).toEqual(delivery(preset));
  });

  it('routes the master hint phrase: one quoted WAV or AIFF name and a delivery preset', () => {
    expect(matchAgentIntent('Check \u201cGlass Harbor Master.wav\u201d for distribution'))
      .toEqual({ tool: 'check_delivery', fields: { file: 'Glass Harbor Master.wav', preset: 'distribution' } });
    expect(matchAgentIntent('check "GH final master.aiff" for delivery.'))
      .toEqual({ tool: 'check_delivery', fields: { file: 'GH final master.aiff', preset: 'distribution' } });
    expect(matchAgentIntent('Check \u201cGH Master.wav\u201d for the label'))
      .toEqual({ tool: 'check_delivery', fields: { file: 'GH Master.wav', preset: 'label' } });
    expect(matchAgentIntent('Check \u201cGH Premaster.wav\u201d for mastering'))
      .toEqual({ tool: 'check_delivery', fields: { file: 'GH Premaster.wav', preset: 'mastering_handoff' } });
    // A platform, a problem, an unquoted name or a file that is not WAV or AIFF is not this phrase.
    expect(matchAgentIntent('Check \u201cGH Master.wav\u201d for Spotify')).not.toMatchObject({ tool: 'check_delivery' });
    expect(matchAgentIntent('Check \u201cGH Master.wav\u201d for clipping')).not.toMatchObject({ tool: 'check_delivery' });
    expect(matchAgentIntent('Check GH Master.wav for distribution')).not.toMatchObject({ fields: { file: 'GH Master.wav' } });
    expect(matchAgentIntent('Check \u201cGH Master.mp3\u201d for distribution')).not.toMatchObject({ fields: { file: 'GH Master.mp3' } });
    // The stem hint's quoted folder keeps its own route.
    expect(matchAgentIntent('Check the stems in \u201cStems 2\u201d')).toEqual({ tool: 'check_stems', fields: { folder: 'Stems 2' } });
  });

  it('keeps platform names on check_mix and the other mix, version, take and report routes', () => {
    expect(matchAgentIntent('Is this mix ready for Spotify?')).toEqual({ tool: 'check_mix', fields: { target: 'spotify' } });
    expect(matchAgentIntent('Check the master for Tidal')).toEqual({ tool: 'check_mix', fields: { target: 'tidal' } });
    expect(matchAgentIntent('Check the mix for clipping')).toEqual({ tool: 'check_mix' });
    expect(matchAgentIntent('Check the latest mix')).toEqual({ tool: 'check_mix' });
    expect(matchAgentIntent('Is this mix ready for SoundCloud?')).toMatchObject({ clarify: expect.stringContaining('Spotify') });
    expect(matchAgentIntent('Is this ready for release?')).toMatchObject({ tool: 'run_workflow', fields: { workflow: 'release_preparation' } });
    expect(matchAgentIntent('Compare this mix to the last version')).toEqual({ tool: 'compare_mix_versions' });
    expect(matchAgentIntent('Which vocal takes clipped?')).toMatchObject({ tool: 'review_takes' });
    expect(matchAgentIntent('Write a session report')).toMatchObject({ tool: 'preview_session_report' });
    expect(matchAgentIntent('Compare my mix to Midnight City')).toEqual({ tool: 'compare_mix_to_reference', fields: { reference: 'Midnight City' } });
  });
});

describe('session report intents', () => {
  const now = new Date(2026, 11, 24, 18, 8);
  const today = sinceCutoff('today', now)!;
  const yesterday = sinceCutoff('yesterday', now)!;
  const projects = [{ id: 'glass', project_name: 'Glass Harbor' }, { id: 'night', project_name: 'Night Drive' }];

  it.each([
    ['Write up session notes for Glass Harbor', { tool: 'preview_session_report', project: 'Glass Harbor' }],
    ['Write up session notes for Glass Harbor.', { tool: 'preview_session_report', project: 'Glass Harbor.' }],
    ['Make a session report', { tool: 'preview_session_report' }],
    ['Make a session report.', { tool: 'preview_session_report' }],
    ['Summarize today’s session for my mix engineer', { tool: 'preview_session_report', fields: { since: today } }],
    ["Summarize today's session for my mix engineer.", { tool: 'preview_session_report', fields: { since: today } }],
    ['Write up yesterday’s session for the artist', { tool: 'preview_session_report', fields: { since: yesterday } }],
    ['Make session notes from yesterday', { tool: 'preview_session_report', fields: { since: yesterday } }],
    ['Generate a session report for Glass Harbor from today', { tool: 'preview_session_report', project: 'Glass Harbor', fields: { since: today } }],
    ['Write up session notes for Glass Harbor for my mix engineer', { tool: 'preview_session_report', project: 'Glass Harbor' }],
    ['Write up the last session', { tool: 'preview_session_report', fields: { since: 'last session' } }],
    ['Summarize the last session for my co-writer', { tool: 'preview_session_report', fields: { since: 'last session' } }],
    ['Session notes for my co-writer', { tool: 'preview_session_report' }],
    ['Give me a hand-off note for my mix engineer', { tool: 'preview_session_report' }],
    ['Draft a session recap', { tool: 'preview_session_report' }],
    ['Write a report on today’s session', { tool: 'preview_session_report', fields: { since: today } }],
    ['Summarize this session for my mix engineer', { tool: 'preview_session_report' }],
    ['Make a session summary', { tool: 'preview_session_report' }],
    ['Make a session report for this project', { tool: 'preview_session_report' }],
    ['um, write up this session, thanks', { tool: 'preview_session_report' }],
  ])('routes %s to the session report preview', (text, expected) => {
    expect(matchAgentIntent(text, false, now)).toEqual(expected);
  });

  it('keeps the existing summary, preparation and review-note routes', () => {
    expect(matchAgentIntent('Summarize this session.', false, now)).toEqual({ tool: 'project_summary' });
    expect(matchAgentIntent('Summarize this project', false, now)).toEqual({ tool: 'project_summary' });
    expect(matchAgentIntent('catch me up on this project', false, now)).toEqual({ tool: 'project_summary' });
    expect(matchAgentIntent('session summary', false, now)).toEqual({ tool: 'project_summary' });
    expect(matchAgentIntent('project summary', false, now)).toEqual({ tool: 'project_summary' });
    expect(matchAgentIntent('Prepare this session.', false, now)).toEqual({ tool: 'run_workflow', fields: { workflow: 'session_preparation' } });
    expect(matchAgentIntent('Work through Maya’s notes', false, now)).toMatchObject({ tool: 'run_workflow', fields: { workflow: 'review_note_resolution' } });
    expect(matchAgentIntent('Show me the unresolved notes', false, now)).toMatchObject({ tool: 'list_unresolved_comments' });
    expect(matchAgentIntent('Prepare a handoff for FL Studio', false, now)).toMatchObject({ tool: 'run_workflow', fields: { workflow: 'collaborator_handoff' } });
    expect(matchAgentIntent('Review the vocal takes from today', false, now)).toMatchObject({ tool: 'review_takes' });
  });

  it('resolves the named project, and a reader is never taken for a project', () => {
    const named = matchAgentIntent('Write up session notes for Glass Harbor.', false, now);
    expect(named && 'tool' in named ? resolveAgentProjectId(named, projects, '', undefined, '') : null).toBe('glass');
    const reader = matchAgentIntent('Session notes for my mix engineer', false, now);
    expect(reader).toEqual({ tool: 'preview_session_report' });
    expect(reader && 'tool' in reader ? resolveAgentProjectId(reader, projects, 'night', undefined, '') : null).toBe('night');
  });
});

describe('mix hand-off workflow intents', () => {
  const handoff = (reader?: string) => ({ tool: 'run_workflow', fields: reader ? { workflow: 'mix_handoff', reader } : { workflow: 'mix_handoff' } });
  it.each([
    ['Get this ready for my mix engineer', 'mix engineer'],
    ['Get this ready for my mix engineer.', 'mix engineer'],
    ['get the project ready to send to the mixer', 'mixer'],
    ['Prep the mix hand-off', undefined],
    ['Prepare the mix handoff for my mixing engineer', 'mixing engineer'],
    ['Prep the handoff for the mixer', 'mixer'],
    ['Prep this for my mix engineer', 'mix engineer'],
    ['Hand this off to my mix engineer', 'mix engineer'],
    ['Get the stems ready to send', undefined],
    ['Get my stems ready for the mix engineer', 'mix engineer'],
    ['please get the stems ready to send', undefined],
  ])('routes %s', (utterance, reader) => {
    expect(matchAgentIntent(utterance)).toEqual(handoff(reader));
  });

  it('keeps questions on check_stems and the other hand-offs and notes on their own routes', () => {
    // A question asks to check; an imperative "get ... ready" asks for the workflow.
    expect(matchAgentIntent('Are my stems ready to send?')).toEqual({ tool: 'check_stems' });
    expect(matchAgentIntent('Are the stems ready for the mix engineer?')).toEqual({ tool: 'check_stems' });
    expect(matchAgentIntent('Check the stems for the mix engineer')).toEqual({ tool: 'check_stems' });
    expect(matchAgentIntent('Prepare a handoff for FL Studio')).toMatchObject({ fields: { workflow: 'collaborator_handoff' } });
    expect(matchAgentIntent('Prepare a handoff for my engineer')).toMatchObject({ fields: { workflow: 'collaborator_handoff' } });
    expect(matchAgentIntent('Summarize today’s session for my mix engineer')).toMatchObject({ tool: 'preview_session_report' });
    expect(matchAgentIntent('Give me a hand-off note for my mix engineer')).toEqual({ tool: 'preview_session_report' });
    expect(matchAgentIntent('Make a session report')).toEqual({ tool: 'preview_session_report' });
    expect(matchAgentIntent('Get this ready for release')).toMatchObject({ fields: { workflow: 'release_preparation' } });
    expect(matchAgentIntent('Is the bounce ready to send to mastering?')).toMatchObject({ tool: 'check_delivery' });
    expect(matchAgentIntent('Check the latest mix')).toMatchObject({ tool: 'check_mix' });
    expect(matchAgentIntent('Compare this mix to the last version')).toMatchObject({ tool: 'compare_mix_versions' });
    expect(matchAgentIntent('Review the vocal takes')).toMatchObject({ tool: 'review_takes' });
    expect(matchAgentIntent('get my session ready')).toEqual({ tool: 'run_workflow', fields: { workflow: 'session_preparation' } });
  });

  it('presents one line per step, then the single approval and the note it would write', () => {
    const step = (id: string, status: string, extra = {}) => ({ id, title: id, tool: 'check_stems' as const, effect: 'read_only' as const, approval: 'none' as const, required: false, status: status as never, ...extra });
    const view = presentWorkflow({ runId: 'r', workflow: 'mix_handoff', title: 'Prepare the mix hand-off', projectId: 'p', status: 'awaiting_approval', recovery: ['approve', 'skip', 'cancel'],
      steps: [step('Check the stems', 'failed', { reason: 'No stems found. Export them into a Stems folder.' }), step('Check the latest mix', 'verified', { summary: 'Peaks at -0.3 dBTP. Wavi does not judge taste.' }),
        step('Compare the last two mix versions', 'skipped', { reason: 'Only one version is indexed.' }),
        { ...step('Save a session note', 'awaiting_approval'), effect: 'local_mutation' as const, approval: 'required' as const, approvalSummary: 'Write session notes? Nothing is uploaded or shared.', approvalToken: 't', approvalDocument: '# Session notes: X\n' }] });
    expect(view.lines).toEqual([
      'Check the stems: Failed. No stems found.',
      'Check the latest mix: Done. Peaks at -0.3 dBTP.',
      'Compare the last two mix versions: Skipped. Only one version is indexed.',
      'Approve “Save a session note”? Write session notes? Nothing is uploaded or shared.',
    ]);
    expect(view.approvalDocument).toBe('# Session notes: X\n');
    expect(view.decisions.filter(entry => entry.decision === 'approve')).toHaveLength(1);
  });
});

describe('Stem Pack Check intents', () => {
  it.each([
    'Are my stems ready to send?',
    'Check the stems',
    'Check the stems for the mix engineer',
    'Do the stems line up?',
    'Are the stems ready for the mix engineer?',
    'Can I send the stems to the mixer?',
    'Check my stems before sending them to the engineer',
    'Do all the stems line up?',
    'Run a stem check',
    'Are these stems good to go?',
  ])('routes %s to check_stems', utterance => {
    expect(matchAgentIntent(utterance)).toEqual({ tool: 'check_stems' });
  });

  it('keeps stem search, stem lists, links, delivery, mix check, versions, takes and reports on their own routes', () => {
    expect(matchAgentIntent('Find the bass stem')).toMatchObject({ tool: 'find_stem', fields: { role: 'bass' } });
    expect(matchAgentIntent('Show me all the vocal stems.')).toMatchObject({ tool: 'list_stems', fields: { role: 'vocal' } });
    expect(matchAgentIntent('Find the vocal stem on this version')).toMatchObject({ tool: 'find_stem' });
    expect(matchAgentIntent('Find the stem')).toHaveProperty('clarify');
    expect(matchAgentIntent('Create a private link with the stems.')).toMatchObject({ tool: 'create_private_link' });
    expect(matchAgentIntent('Check the bass stem')).not.toEqual({ tool: 'check_stems' });
    expect(matchAgentIntent('Is this master ready to deliver?')).toEqual({ tool: 'check_delivery', fields: { preset: 'distribution' } });
    expect(matchAgentIntent('Is the bounce ready to send to mastering?')).toEqual({ tool: 'check_delivery', fields: { preset: 'mastering_handoff' } });
    expect(matchAgentIntent('Check the latest mix')).toEqual({ tool: 'check_mix' });
    expect(matchAgentIntent('Compare this mix to the last version')).toEqual({ tool: 'compare_mix_versions' });
    expect(matchAgentIntent('Review the vocal takes')).toMatchObject({ tool: 'review_takes' });
    expect(matchAgentIntent('Make a session report')).toMatchObject({ tool: 'preview_session_report' });
  });
});

describe('recent insights intent', () => {
  it.each([
    'What did Wavi notice?',
    'what did you notice',
    'What has Wavi noticed?',
    'What’s new?',
    "What's new in this project?",
    'Anything new in this project?',
    'Is there anything new?',
    'What happened while I was away?',
    'What did I miss while I was out?',
  ])('routes %s to recent_insights', utterance => {
    expect(matchAgentIntent(utterance)).toEqual({ tool: 'recent_insights' });
  });

  it('names a project when one is said, and leaves nearby phrases on their own routes', () => {
    expect(matchAgentIntent('What did Wavi notice in Glass Harbor?')).toEqual({ tool: 'recent_insights', project: 'Glass Harbor' });
    expect(matchAgentIntent('What did Wavi notice in this project?')).toEqual({ tool: 'recent_insights' });
    expect(matchAgentIntent('What’s new in the latest mix?')).toMatchObject({ tool: 'compare_mix_versions' });
    expect(matchAgentIntent('What changed since yesterday?', false, new Date(2026, 11, 17))).toMatchObject({ tool: 'diff_versions' });
    expect(matchAgentIntent('What did Maya change?')).toMatchObject({ tool: 'collaborator_activity' });
    expect(matchAgentIntent('Summarize this project')).toEqual({ tool: 'project_summary' });
  });
});
