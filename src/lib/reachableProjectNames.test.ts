import { afterEach, describe, expect, it, vi } from 'vitest';
import { DUPLICATE_PROJECT_NAME_QUESTION, PROJECT_OR_TARGET_QUESTION, WHICH_PROJECT_QUESTION, foldProjectName, matchAgentIntent, matchScopedMeasuringIntent, resolveAgentProjectId, resolveMeaningAnswer, type MeaningOption } from './agentIntent';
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

  it('a listed name after "for" that only reads as a project still offers the plain Mix Check (audit L4)', () => {
    for (const [phrase, name] of [['Check my mix for Radio', 'Radio'], ['Check my mix for now', 'Now'], ['Check my mix for true peak', 'True Peak'],
      ['Check my mix for streaming', 'Streaming']]) {
      const answer = route(phrase, [name]) as { chooseMeaning: { options: Array<{ command: string }> } };
      expect(answer.chooseMeaning.options.map(option => route(option.command, [name]))).toEqual([{ tool: 'check_mix', project: name }, { tool: 'check_mix' }]);
    }
    // A Delivery Check never drops the words, so with no target reading it asks instead of running either way.
    expect(route('Check delivery for streaming', ['Streaming'])).toEqual({ clarify: PROJECT_OR_TARGET_QUESTION('Streaming') });
  });

  it('a listed name that is also what to check for is a choice, and each option routes one way', () => {
    const answer = route('Check the mix for Spotify', ['Glass Harbor', 'Spotify']);
    expect(answer).toEqual({ chooseMeaning: {
      question: 'Did you mean the project “Spotify”, or Spotify in the selected project?',
      options: [
        { label: 'The project “Spotify”', detail: 'Measures that project', command: 'Check the mix for “Spotify”',
          aliases: ['project', 'the project', 'project spotify', 'spotify project'] },
        { label: 'Spotify in the selected project', detail: 'Reads “Spotify” as what to check for', command: 'Check the mix for Spotify in this project',
          aliases: ['selected project', 'this project', 'selected'] },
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
    expect(DUPLICATE_PROJECT_NAME_QUESTION('Mix Tape')).toBe('More than one project is named “Mix Tape”. Select the one you mean in Wavi Studio, then ask without the name.');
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

// Slice 30 audit fixes. The companion's ReachableProjectNamesTests.swift pins the same answers.
type Choice = { chooseMeaning: { question: string; options: MeaningOption[] } };

describe('a time word after a name that is also a target (audit M1)', () => {
  it('still offers both readings and keeps the time word in each option', () => {
    const answer = route('Check the master for distribution tomorrow', ['Distribution']) as Choice;
    expect(answer.chooseMeaning.options.map(option => option.command)).toEqual([
      'Check the master for “Distribution” tomorrow', 'Check the master for distribution in this project tomorrow']);
    expect(route(answer.chooseMeaning.options[0].command, ['Distribution'])).toEqual({ tool: 'check_mix', project: 'Distribution' });
    expect(route(answer.chooseMeaning.options[1].command, ['Distribution'])).toEqual({ tool: 'check_delivery', fields: { preset: 'distribution' } });
  });

  it.each([['Check the mix for Spotify now', 'Spotify'], ['Check the mix for Spotify tonight', 'Spotify'], ['Check my mix for the label now', 'The Label'],
    ['Check my mix for the label today', 'The Label']])('%s asks', (phrase, name) => {
    expect('chooseMeaning' in (route(phrase, [name]) as object)).toBe(true);
  });
});

describe('a name at the end of the sentence keeps its dot first (audit M2)', () => {
  it('prefers the listed name with the dot, as resolveAgentProject does', () => {
    expect(route('Check my mix in Help.', ['Help', 'Help.'])).toEqual({ tool: 'check_mix', project: 'Help.' });
    expect(route('Check my mix in Help.', ['Help.', 'Help'])).toEqual({ tool: 'check_mix', project: 'Help.' });
    expect(route('Check my mix in Help.', ['Help'])).toEqual({ tool: 'check_mix', project: 'Help' });
    expect(route('Check my mix in Mix v2.', ['Mix v2', 'Mix v2.'])).toEqual({ tool: 'check_mix', project: 'Mix v2.' });
    expect(route('Check my mix in Help?', ['Help', 'Help.'])).toEqual({ tool: 'check_mix', project: 'Help' });
  });
});

describe('quotes after a capitalised scope word (audit L1)', () => {
  it.each(['Check the mix In “Master Plan”', 'CHECK MY MIX IN "MASTER PLAN"', 'Check the mix FOR ‘Master Plan’'])('%s', phrase => {
    expect(matchAgentIntent(phrase)).toMatchObject({ tool: 'check_mix', project: /master plan/i });
  });
});

describe('different names that fit equally (audit L2)', () => {
  it('asks which one, naming both, never "More than one project is named"', () => {
    expect(route('Check my mix for YouTube for Spotify', ['YouTube', 'Spotify'])).toEqual({ clarify: WHICH_PROJECT_QUESTION(['YouTube', 'Spotify']) });
    const tonight = route('Check the master for distribution in Tonight for Spotify', ['Tonight', 'Spotify']) as { clarify: string };
    expect(tonight.clarify).not.toMatch(/More than one project is named/);
    expect(tonight.clarify).toMatch(/“Tonight” or “Spotify”/);
    expect(WHICH_PROJECT_QUESTION(['A', 'B', 'C'])).toBe('Which project did you mean: “A”, “B” or “C”? Put the name in quotes, or select it in Wavi Studio and ask without the name.');
  });
});

describe('"this project" is the selected project (audit L3)', () => {
  it.each(['This Project', 'this project', 'The Project', 'My Project', 'Current Project', 'The Selected Project'])('a project named %s is never read from the words', name => {
    expect(route('Check my mix in this project', [name])).toEqual({ tool: 'check_mix' });
    expect(route('Check the mix for Spotify in this project', [name, 'Spotify'])).toEqual({ tool: 'check_mix', fields: { target: 'spotify' } });
    expect(route(`Check my mix in “${name}”`, [name])).toEqual({ tool: 'check_mix', project: name });
  });

  // The audit's p8 loop: every choice the matcher offers routes option A to that project and option B to none.
  it('every option of every project-or-target choice routes exactly the way its label says', () => {
    const bases = ['Check my mix', 'Check the mix', 'How loud is my mix', 'Check the master', 'Check delivery', 'Check the master for distribution',
      'Compare the last two mixes', 'Check the latest mix', 'Is my mix too loud', 'Check for clipping', 'Check the mix for clipping', 'Check my mix for Spotify'];
    const names = ['Spotify', 'Loud', 'Radio', 'Master', 'Mix', 'Clipping', 'Now', 'The Label', 'Label', 'Distribution', 'Mastering', 'Apple Music', 'YouTube',
      'Club', 'True Peak', 'Peaks', 'Streaming', 'CD', 'Broadcast', 'Vinyl', 'Tidal', 'Amazon Music', 'Loudness', 'Clubs', 'Podcast', 'Label Delivery',
      'Spotify Loudness', 'Spotify Session', 'This Project'];
    let choices = 0;
    const wrong: string[] = [];
    for (const base of bases) for (const split of ['for', 'on']) for (const name of names) for (const tail of ['', '?', '.', ' now', ' tomorrow']) {
      const phrase = `${base} ${split} ${name}${tail}`;
      const known = ['Glass Harbor', name];
      const answer = route(phrase, known);
      if (!answer || !('chooseMeaning' in answer)) continue;
      choices++;
      const [projectOption, selectedOption] = answer.chooseMeaning.options.map(option => route(option.command, known) as { tool?: string; project?: string } | null);
      if (!projectOption?.tool || projectOption.project !== name) wrong.push(`${phrase} A`);
      if (!selectedOption?.tool || selectedOption.project !== undefined) wrong.push(`${phrase} B`);
    }
    expect(choices).toBeGreaterThan(300);
    expect(wrong).toEqual([]);
  });
});

describe('answering the choice by saying it (audit L7)', () => {
  it('"the project X", the label said back and "selected" pick an option', () => {
    const { options } = (route('Check the mix for Spotify', ['Spotify']) as Choice).chooseMeaning;
    for (const said of ['the project Spotify', 'The project “Spotify”', 'the Spotify project', 'project spotify', 'The project "Spotify".']) {
      expect(resolveMeaningAnswer(said, options)).toBe(options[0]);
    }
    for (const said of ['Spotify in the selected project', 'selected', 'the selected project', 'this project']) {
      expect(resolveMeaningAnswer(said, options)).toBe(options[1]);
    }
    expect(resolveMeaningAnswer('the Spotify', options)).toBeNull();
    // The original sentence typed again is not an answer, and a click (the option's own command) still is.
    expect(resolveMeaningAnswer('check the mix for Spotify', options)).toBeNull();
    expect(resolveMeaningAnswer(options[0].command, options)).toBe(options[0]);
  });
});

describe('a long list stays fast (audit L8)', () => {
  it('5,000 listed names and a long sentence with many scope words', () => {
    const many = Array.from({ length: 5000 }, (_, index) => `Project ${index} for Mix ${index % 97}`);
    many.push('Master Plan');
    const sentence = `Check my mix in ${Array.from({ length: 40 }, (_, index) => `Room ${index} for Spotify on`).join(' ')} Master Plan`.slice(0, 480);
    const adversarial = Array.from({ length: 2000 }, (_, index) => `in ${'in '.repeat(index % 40)}x${index}`);
    const inSentence = `Check my mix ${'in '.repeat(160)}x1`;
    // The audit's p6 list: 2,000 names that are all "in in ... in", which every split matches whole.
    const duplicates = Array.from({ length: 2000 }, (_, index) => 'in '.repeat(1 + index % 30).trim());
    const start = performance.now();
    route(sentence, many);
    route('Check the mix in Master Plan', many);
    route(inSentence, adversarial);
    // No listed name leaves a routed measuring phrase there, so the word rules answer, as before the list.
    expect(route(`Check my mix${' in'.repeat(160)}`, duplicates)).toEqual(matchAgentIntent(`Check my mix${' in'.repeat(160)}`));
    const cold = performance.now() - start;
    const warmStart = performance.now();
    for (let run = 0; run < 10; run++) route('Check the mix in Master Plan', many);
    const warm = (performance.now() - warmStart) / 10;
    expect(route('Check the mix in Master Plan', many)).toEqual({ tool: 'check_mix', project: 'Master Plan' });
    // Generous bounds for a slow CI machine; measured locally in the continuation report.
    expect(cold).toBeLessThan(250);
    expect(warm).toBeLessThan(10);
  });
});

describe('one fold for both matchers (audit info)', () => {
  it('folds a final sigma, so Greek names match the way the companion matches them', () => {
    expect(foldProjectName('ΟΔΟΣ')).toBe(foldProjectName('οδος'));
    expect(route('Check my mix in οδος', ['ΟΔΟΣ'])).toEqual({ tool: 'check_mix', project: 'ΟΔΟΣ' });
    expect(route('Check my mix in ΟΔΟΣ', ['οδος'])).toEqual({ tool: 'check_mix', project: 'οδος' });
  });

  it('reads U+0085 and U+FEFF as spaces, as Swift reads isWhitespace plus U+FEFF', () => {
    expect(route('Check my mix in Glass\u0085Harbor', ['Glass Harbor'])).toEqual({ tool: 'check_mix', project: 'Glass Harbor' });
    expect(route('Check my mix in Glass\ufeffHarbor', ['Glass Harbor'])).toEqual({ tool: 'check_mix', project: 'Glass Harbor' });
    expect(route('Check my mix in Glass Harbor', ['Glass\u0085Harbor'])).toEqual({ tool: 'check_mix', project: 'Glass\u0085Harbor' });
  });

  it('drops bidi and control characters from a quoted name', () => {
    expect(matchAgentIntent('Check my mix in "Glass\u202eHarbor"')).toEqual({ tool: 'check_mix', project: 'GlassHarbor' });
    expect(matchAgentIntent('Check my mix in “\u200bGlass Harbor\u2066”')).toEqual({ tool: 'check_mix', project: 'Glass Harbor' });
  });
});

describe('stale names (audit L5) and Studio Remote (audit L6)', () => {
  afterEach(() => setKnownProjectNames([]));

  it('Studio Remote reads only the names main sends with the sentence', async () => {
    const { answerRemoteIntent } = await import('./remoteIntent');
    setKnownProjectNames([{ project_name: 'Glass Harbor' }, { project_name: 'Spotify' }, { project_name: 'Night Drive' }, { project_name: 'NIGHT DRIVE' }]);
    expect('chooseMeaning' in (answerRemoteIntent('Check the mix for Spotify') as object)).toBe(true);
    // The phone sees only its selected project: no choice naming Spotify, no duplicate question.
    expect(answerRemoteIntent('Check the mix for Spotify', new Date(), ['Glass Harbor'])).toEqual({ tool: 'check_mix', fields: { target: 'spotify' } });
    expect(answerRemoteIntent('Check my mix in Night Drive')).toEqual({ clarify: DUPLICATE_PROJECT_NAME_QUESTION('Night Drive') });
    expect(answerRemoteIntent('Check my mix in Night Drive', new Date(), ['Glass Harbor'])).toEqual({ tool: 'check_mix', project: 'Night Drive' });
    expect(answerRemoteIntent('Check my mix in Night Drive', new Date(), [])).toEqual({ tool: 'check_mix', project: 'Night Drive' });
  });

  it('a sign-out or account switch drops the listed names, whatever page is open', async () => {
    vi.resetModules();
    const handlers = new Map<string, (event: unknown) => void>();
    const onMatchIntent = vi.fn();
    vi.doMock('./api', () => ({ api: { remote: { onMatchIntent }, on: (channel: string, handler: (event: unknown) => void) => handlers.set(channel, handler) } }));
    const names = await import('./knownProjectNames');
    const { listenForRemoteIntent } = await import('./remoteIntent');
    listenForRemoteIntent();
    names.setKnownProjectNames([{ project_name: 'Master Plan' }]);
    handlers.get('auth:account')!({ accountId: 'a', initial: true });
    expect(names.knownProjectNames()).toEqual(['Master Plan']);
    handlers.get('auth:account')!({ accountId: null });
    expect(names.knownProjectNames()).toEqual([]);
    // The window answers main with the list main sent, not the composer's.
    names.setKnownProjectNames([{ project_name: 'Spotify' }]);
    const answer = onMatchIntent.mock.calls[0][0] as (text: string, known?: string[]) => unknown;
    expect(answer('Check the mix for Spotify', [])).toEqual({ tool: 'check_mix', fields: { target: 'spotify' } });
    vi.doUnmock('./api');
    vi.resetModules();
  });
});
