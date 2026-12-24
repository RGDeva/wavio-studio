import { describe, expect, it } from 'vitest';
import { matchAgentIntent, matchNextFixesIntent } from './agentIntent';

describe('fix list intent', () => {
  it.each([
    'What should I fix next?',
    'what should i fix',
    'What should we work on next?',
    'What’s left on this song?',
    "What's left on this track?",
    'What is left on the mix?',
    "What's left to do on this project?",
    "What's left?",
    'What do I still need to fix?',
    'What do I need to fix?',
    'What still needs fixing?',
    'Give me my fix list',
    'Show me the fix list.',
    'fix list',
    "What's left to do in this project?",
  ])('routes %s to next_fixes', utterance => {
    expect(matchAgentIntent(utterance)).toEqual({ tool: 'next_fixes' });
  });

  it('names a project when one is said', () => {
    expect(matchAgentIntent("What's left to do in Glass Harbor?")).toEqual({ tool: 'next_fixes', project: 'Glass Harbor' });
    expect(matchAgentIntent('What should I fix next in Glass Harbor?')).toEqual({ tool: 'next_fixes', project: 'Glass Harbor' });
    expect(matchAgentIntent('Give me my fix list for Glass Harbor')).toEqual({ tool: 'next_fixes', project: 'Glass Harbor' });
    // The phone's sentences are read with no pinned Room (src/lib/remoteIntent.ts), the same way.
    expect(matchAgentIntent('What should I fix next?', false)).toEqual({ tool: 'next_fixes' });
  });

  it('leaves recent insights, the project summary and nearby phrases on their own routes', () => {
    for (const utterance of ['What did Wavi notice?', 'Anything new in this project?', 'What’s new?', 'What happened while I was away?', 'What did Wavi notice in Glass Harbor?']) {
      expect(matchAgentIntent(utterance)).toMatchObject({ tool: 'recent_insights' });
    }
    expect(matchAgentIntent('Summarize this project')).toEqual({ tool: 'project_summary' });
    expect(matchAgentIntent('Summarize this session.')).toEqual({ tool: 'project_summary' });
    expect(matchAgentIntent('What’s in this project?')).toEqual({ tool: 'project_summary' });
    expect(matchAgentIntent("What's missing in this project?")).toEqual({ tool: 'missing_dependencies' });
    expect(matchAgentIntent('What did Maya change?')).toMatchObject({ tool: 'collaborator_activity' });
    expect(matchAgentIntent('What did Maya leave?')).toMatchObject({ tool: 'collaborator_activity' });
    expect(matchAgentIntent('What’s new in the latest mix?')).toMatchObject({ tool: 'compare_mix_versions' });
    expect(matchAgentIntent('Check the latest mix')).toEqual({ tool: 'check_mix' });
    // "the master bus" names no project and is not a fix list.
    expect(matchAgentIntent("What's left on the master bus?")).not.toMatchObject({ tool: 'next_fixes' });
  });

  it('keeps a note, a DAW, a platform or an audio file out of the project name and keeps the old answer', () => {
    // Before the fix list this asked for a specific command; it still does.
    expect(matchAgentIntent("What should I do with Maya's note?")).toEqual({ clarify: 'Give a specific command and target, or choose a project below.' });
    expect(matchNextFixesIntent('What should I do with Maya’s notes')).toBeNull();
    expect(matchNextFixesIntent("What should I fix on Jordan's comment")).toBeNull();
    for (const utterance of [
      'What should I do next in Ableton?', 'What should I do in FL Studio?', 'What do I need to fix for FL Studio?',
      'What should I fix in Logic Pro?', 'What should I work on in Pro Tools?', 'What needs work in Cubase?',
      'What should I fix in Studio One?', 'What should I fix in Reaper?', 'What should I fix in Bitwig?',
      'What needs work for Spotify?', 'What should I fix for Apple Music?', 'What should I fix for YouTube?',
      'What should I fix for Tidal?', 'What should I fix for SoundCloud?', 'What should I fix for Amazon Music?',
      'What should I fix in Glass Harbor Master.wav?', 'What should I fix in Bass.aif?', 'What needs work in vox.AIFF?',
      'What should I fix in demo.mp3?', 'What should I fix in Final.flac?',
    ]) {
      expect(matchNextFixesIntent(utterance.replace(/[?]$/, '')), utterance).toBeNull();
      expect(matchAgentIntent(utterance), utterance).not.toMatchObject({ tool: 'next_fixes' });
    }
    // A project that only contains one of these words is still a project.
    expect(matchAgentIntent('What should I fix in Reaper Nights?')).toEqual({ tool: 'next_fixes', project: 'Reaper Nights' });
    expect(matchAgentIntent('What should I fix in Wav Dreams?')).toEqual({ tool: 'next_fixes', project: 'Wav Dreams' });
  });
});
