import { afterEach, describe, expect, it, vi } from 'vitest';
import { DUPLICATE_PROJECT_NAME_QUESTION, matchAgentIntent, matchScopedMeasuringIntent, resolveAgentProjectId, resolveMeaningAnswer } from './agentIntent';
import { knownProjectNames, setKnownProjectNames } from './knownProjectNames';

vi.mock('./api', () => ({ api: { remote: {}, on: () => {} } }));

// Slice 30: every project name is reachable in a project-scoped measuring phrase. A quoted name is taken as quoted,
// then the longest name Studio lists, then the word rules of slice 25. The companion's WaviAgentCommand.route reads
// the same phrases the same way (wavi-agent ReachableProjectNamesTests.swift).
const listed = ['Glass Harbor', 'Master Plan', 'Loud Room', 'Spotify Session', 'Mix Tape', 'Night for Day', 'Songs for Mastering', 'Lost in Tokyo', 'Tokyo'];
const route = (phrase: string, known: readonly string[] = listed) => matchAgentIntent(phrase, false, new Date(), known);

describe('quoted project names', () => {
  it.each([
    ['Check the mix in "Master Plan"', { tool: 'check_mix', project: 'Master Plan' }],
    ['Check the mix in “Master Plan”', { tool: 'check_mix', project: 'Master Plan' }],
    ['Check the mix in ‘Master Plan’', { tool: 'check_mix', project: 'Master Plan' }],
    ["Check delivery for 'Mix Tape'", { tool: 'check_delivery', project: 'Mix Tape', fields: { preset: 'distribution' } }],
    ['Compare the last two mixes in “Spotify Session”', { tool: 'compare_mix_versions', project: 'Spotify Session' }],
    ['Check my mix in “Loud Room” for Spotify', { tool: 'check_mix', project: 'Loud Room', fields: { target: 'spotify' } }],
    // The sentence's punctuation is not part of a quoted name, and an apostrophe inside curly quotes stays in it.
    ['Check my mix in "Glass Harbor".', { tool: 'check_mix', project: 'Glass Harbor' }],
    ['Check the mix in ‘Maya’s Song’', { tool: 'check_mix', project: 'Maya’s Song' }],
  ])('%s', (phrase, expected) => {
    // Quotes need no list: they work wherever the matcher runs.
    expect(matchAgentIntent(phrase)).toEqual(expected);
    expect(route(phrase)).toEqual(expected);
  });

  it('does not take a quoted name the measuring phrase cannot carry', () => {
    expect(matchAgentIntent('Check delivery in “Glass Harbor” for the label')).toBeNull();
    expect(matchAgentIntent('Check my mix in “Glass Harbor” and the stems')).toBeNull();
  });
});

describe('names Studio lists', () => {
  it.each([
    ['Check the mix in Master Plan', { tool: 'check_mix', project: 'Master Plan' }],
    ['check my mix in master plan', { tool: 'check_mix', project: 'Master Plan' }],
    ['Check my mix in Master Plan.', { tool: 'check_mix', project: 'Master Plan' }],
    ['How loud is my mix in Mix Tape?', { tool: 'check_mix', project: 'Mix Tape' }],
    ['Compare the last two mixes in Spotify Session', { tool: 'compare_mix_versions', project: 'Spotify Session' }],
    ['Check my mix in Loud Room for Spotify', { tool: 'check_mix', project: 'Loud Room', fields: { target: 'spotify' } }],
    ['Check my mix in Master Plan for true peak', { tool: 'check_mix', project: 'Master Plan' }],
    ['Check the master for distribution in Mix Tape', { tool: 'check_delivery', project: 'Mix Tape', fields: { preset: 'distribution' } }],
    ['Compare Mix v3 to Mix v2 in Loud Room', { tool: 'compare_mix_versions', project: 'Loud Room', fields: { from: 'Mix v2', to: 'Mix v3' } }],
    ['Check my mix for Night for Day', { tool: 'check_mix', project: 'Night for Day' }],
    // Without the list, "for Mastering" reads as a delivery word and nothing routes.
    ['Check delivery in Songs for Mastering', { tool: 'check_delivery', project: 'Songs for Mastering', fields: { preset: 'distribution' } }],
    // The longest listed name wins over a shorter one inside it.
    ['Check my mix in Lost in Tokyo', { tool: 'check_mix', project: 'Lost in Tokyo' }],
    ['Check my mix in Tokyo', { tool: 'check_mix', project: 'Tokyo' }],
    ['Check my mix in Glass Harbor tomorrow', { tool: 'check_mix', project: 'Glass Harbor' }],
    ['Check my mix in this project', { tool: 'check_mix' }],
  ])('%s', (phrase, expected) => {
    expect(route(phrase)).toEqual(expected);
  });

  it('falls back to the word rules for a name Studio does not list', () => {
    expect(route('Check my mix in Afterglow')).toEqual({ tool: 'check_mix', project: 'Afterglow' });
    expect(route('Check my mix in Glass Harborside')).toEqual({ tool: 'check_mix', project: 'Glass Harborside' });
    expect(route('Check the mix in Master Plans')).toBeNull();
  });

  it('cannot reach a name holding a measuring word without the list or quotes, as before', () => {
    expect(matchAgentIntent('Check the mix in Master Plan')).toBeNull();
    expect(matchAgentIntent('Check delivery in Songs for Mastering')).toBeNull();
  });

  it('resolves the listed name to its project', () => {
    const projects = [{ id: 'p1', project_name: 'Glass Harbor' }, { id: 'p2', project_name: 'Master Plan' }];
    const intent = route('Check my mix in MASTER PLAN', projects.map(row => row.project_name));
    expect(intent).toEqual({ tool: 'check_mix', project: 'Master Plan' });
    expect(resolveAgentProjectId(intent as { tool: string; project?: string }, projects, 'p1', undefined, '')).toBe('p2');
  });
});

describe('names that are also targets', () => {
  it('a listed name after "in" is the project', () => {
    expect(route('Check my mix in Radio', ['Radio'])).toEqual({ tool: 'check_mix', project: 'Radio' });
  });

  it('a listed name after "for" with no other reading is the project', () => {
    expect(route('Check my mix for Radio', ['Radio'])).toEqual({ tool: 'check_mix', project: 'Radio' });
    expect(route('Check my mix for now', ['Now'])).toEqual({ tool: 'check_mix', project: 'Now' });
  });

  it('a listed name that is also what to check for is a choice, and each option routes one way', () => {
    const answer = route('Check the mix for Spotify', ['Glass Harbor', 'Spotify']);
    expect(answer).toEqual({ chooseMeaning: {
      question: 'Did you mean the project “Spotify”, or Spotify in the selected project?',
      options: [
        { label: 'The project “Spotify”', detail: 'Measures that project', command: 'Check the mix for “Spotify”', aliases: ['project', 'the project'] },
        { label: 'Spotify in the selected project', detail: 'Reads “Spotify” as what to check for', command: 'Check the mix for Spotify in this project',
          aliases: ['selected project', 'this project'] },
      ],
    } });
    const options = (answer as { chooseMeaning: { options: Parameters<typeof resolveMeaningAnswer>[1] } }).chooseMeaning.options;
    expect(route(options[0].command, ['Glass Harbor', 'Spotify'])).toEqual({ tool: 'check_mix', project: 'Spotify' });
    expect(route(options[1].command, ['Glass Harbor', 'Spotify'])).toEqual({ tool: 'check_mix', fields: { target: 'spotify' } });
    expect(resolveMeaningAnswer('the project', options)).toBe(options[0]);
    expect(resolveMeaningAnswer('B', options)).toBe(options[1]);
  });

  it('a delivery word that is also a listed name is a choice too', () => {
    const answer = route('Check my mix for the label', ['The Label']) as { chooseMeaning?: unknown };
    expect(answer.chooseMeaning).toBeDefined();
  });
});

describe('ambiguous names', () => {
  it('two listed projects that match equally ask, never guess', () => {
    expect(route('Check my mix in Mix Tape', ['Mix Tape', 'MIX TAPE'])).toEqual({ clarify: DUPLICATE_PROJECT_NAME_QUESTION('Mix Tape') });
    expect(route('Check my mix in Glass Harbor', ['Glass Harbor', 'Glass Harbor'])).toEqual({ clarify: DUPLICATE_PROJECT_NAME_QUESTION('Glass Harbor') });
    expect(DUPLICATE_PROJECT_NAME_QUESTION('Mix Tape')).toBe('More than one project is named “Mix Tape”. Select it in Wavi Studio, then ask without the name.');
  });

  it('a duplicate of a shorter name does not block the longest one', () => {
    expect(route('Check my mix in Lost in Tokyo', ['Tokyo', 'tokyo', 'Lost in Tokyo'])).toEqual({ tool: 'check_mix', project: 'Lost in Tokyo' });
  });

  it('matchScopedMeasuringIntent returns the same answers', () => {
    expect(matchScopedMeasuringIntent('Check my mix in Mix Tape', ['Mix Tape', 'mix tape'])).toEqual({ clarify: DUPLICATE_PROJECT_NAME_QUESTION('Mix Tape') });
    expect(matchScopedMeasuringIntent('Check my mix in Master Plan', listed)).toEqual({ tool: 'check_mix', project: 'Master Plan' });
    expect(matchScopedMeasuringIntent('Check my mix in Master Plan')).toBeNull();
  });
});

describe('the window reads with the names the composer listed', () => {
  afterEach(() => setKnownProjectNames([]));

  it('keeps the names and drops blank ones', () => {
    setKnownProjectNames([{ project_name: 'Master Plan' }, { project_name: '  ' }]);
    expect(knownProjectNames()).toEqual(['Master Plan']);
  });

  it("Studio Remote's typed request and main's Next command checks use them", async () => {
    const { answerRemoteIntent } = await import('./remoteIntent');
    expect(answerRemoteIntent('Check the latest mix in Master Plan')).toBeNull();
    setKnownProjectNames([{ project_name: 'Glass Harbor' }, { project_name: 'Master Plan' }]);
    expect(answerRemoteIntent('Check the latest mix in Master Plan')).toEqual({ tool: 'check_mix', project: 'Master Plan' });
  });
});
