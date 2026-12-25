import { describe, expect, it } from 'vitest';
import { DUPLICATE_PROJECT_NAME_QUESTION, PROJECT_OR_SELECTED_QUESTION, QUOTE_PROJECT_NAME_QUESTION, WHICH_PROJECT_QUESTION, looseProjectName, matchAgentIntent, resolveAgentProject, resolveAgentProjectId, resolveMeaningAnswer, sendPackageProject } from './agentIntent';
import type { MeaningChoice } from './agentIntent';

// Slice 31: quoted and listed names in the fix list, project changes, recent insights, send readiness, the send
// package, note follow-up and the reply draft (namedProjectRoute). Mirrored in the companion's WaviAgentCommand.swift.
const route = (text: string, known: string[] = []) => matchAgentIntent(text, false, new Date(), known);
const project = (text: string, known: string[] = []) => {
  const answer = route(text, known);
  return answer && 'tool' in answer ? [answer.tool, answer.project] : answer;
};
const choiceOf = (text: string, known: string[]) => {
  const answer = route(text, known);
  expect(answer && 'chooseMeaning' in answer).toBe(true);
  return (answer as MeaningChoice).chooseMeaning;
};

describe('listed names the routes refused before', () => {
  it.each([
    ['What changed in Master Plan?', ['Master Plan'], 'project_changes', 'Master Plan'],
    ['What changed in mix tape since I published v4?', ['Mix Tape'], 'project_changes', 'Mix Tape'],
    ['What changed in Between Us?', ['Between Us'], 'project_changes', 'Between Us'],
    ['What changed in The Wall?', ['The Wall'], 'project_changes', 'The Wall'],
    ['What changed in Ableton?', ['Ableton'], 'project_changes', 'Ableton'],
    ["What's new in Version Seven?", ['Version Seven'], 'recent_insights', 'Version Seven'],
    ['What did Wavi notice in Stems Night?', ['Stems Night'], 'recent_insights', 'Stems Night'],
    ['What should I fix next in The Wall?', ['The Wall'], 'next_fixes', 'The Wall'],
    ["What's left on Ableton?", ['Ableton'], 'next_fixes', 'Ableton'],
    ['Is The Wall ready to send to Maya?', ['The Wall'], 'send_readiness', 'The Wall'],
    ['Is stems night ready to send?', ['Stems Night'], 'send_readiness', 'Stems Night'],
    ['Prepare Spotify Session for Maya', ['Spotify Session'], 'prepare_send_package', 'Spotify Session'],
    ['Get Release Party ready to send to Maya', ['Release Party'], 'prepare_send_package', 'Release Party'],
    ["Did I address Maya's note on Take Five?", ['Take Five'], 'note_followup', 'Take Five'],
    ["Draft a reply to Maya's note on Night for Day", ['Night for Day'], 'draft_note_reply', 'Night for Day'],
  ])('%s', (text, known, tool, name) => {
    expect(project(text, known)).toEqual([tool, name]);
  });

  it('keeps the route’s own fields around the name', () => {
    expect(route('What changed in Master Plan since I published v4?', ['Master Plan'])).toEqual({ tool: 'project_changes', project: 'Master Plan', fields: { version: '4' } });
    expect(route('Is Stems Night ready to send to Maya?', ['Stems Night'])).toEqual({ tool: 'send_readiness', project: 'Stems Night', fields: { author: 'Maya' } });
    expect(route('Prepare Spotify Session for her', ['Spotify Session'])).toEqual({ tool: 'prepare_send_package', project: 'Spotify Session', context: 'collaborator' });
  });

  it('returns the name as listed, so the resolver finds it exactly', () => {
    expect(project('What should I fix next in master plan?', ['Master Plan'])).toEqual(['next_fixes', 'Master Plan']);
    expect(project('What should I fix next in Help.', ['Help'])).toEqual(['next_fixes', 'Help']);
    expect(project('What should I fix next in Help.', ['Help', 'Help.'])).toEqual(['next_fixes', 'Help.']);
  });

  it('prefers the longest listed name', () => {
    expect(project('What changed in Lost in Tokyo?', ['Tokyo', 'Lost in Tokyo'])).toEqual(['project_changes', 'Lost in Tokyo']);
    expect(project('Is Glass Harbor Mix ready to send?', ['Glass Harbor', 'Glass Harbor Mix'])).toEqual(['send_readiness', 'Glass Harbor Mix']);
  });

  it('leaves unlisted names to the word rules, as before', () => {
    expect(route('What changed in Master Plan?')).toBeNull();
    expect(project('What changed in Glass Harbor?', ['Master Plan'])).toEqual(['project_changes', 'Glass Harbor']);
    expect(project('What should I fix next in Glass Harbor?', [])).toEqual(['next_fixes', 'Glass Harbor']);
  });
});

describe('quoted names', () => {
  it.each([
    ['What changed in “Master Plan”?', 'project_changes', 'Master Plan'],
    ['Is "The Wall" ready to send to Maya?', 'send_readiness', 'The Wall'],
    ['What should I fix next in ‘Maya’s Song’?', 'next_fixes', 'Maya’s Song'],
    ["What's new in 'Mix Tape'?", 'recent_insights', 'Mix Tape'],
    ['Prepare “Spotify Session” for Maya', 'prepare_send_package', 'Spotify Session'],
    ["Did I address Maya's note on “This Song”?", 'note_followup', 'This Song'],
  ])('%s works with no list', (text, tool, name) => {
    expect(project(text)).toEqual([tool, name]);
  });

  it('wins over a listed name and drops hidden characters', () => {
    expect(project('What changed in “Master Plan”?', ['Master', 'Plan'])).toEqual(['project_changes', 'Master Plan']);
    expect(project('What changed in “Glass\u202eHarbor”?')).toEqual(['project_changes', 'GlassHarbor']);
  });

  it('is the project only when it is the whole project', () => {
    // "“Glass Harbor” v2" is not a name the route reads whole; the old reading stands.
    expect(route('Is “Glass Harbor” mix ready to send?')).toEqual(route('Is “Glass Harbor” mix ready to send?', ['Glass Harbor']));
  });
});

describe('my song, the track: the/my names', () => {
  it('a read route switches from the selected project to a listed name said whole', () => {
    expect(project('What should I fix next in my song?', ['My Song'])).toEqual(['next_fixes', 'My Song']);
    expect(project('Is the mix ready to send?', ['The Mix'])).toEqual(['send_readiness', 'The Mix']);
    expect(project("Did I address Maya's note on the track?", ['The Track'])).toEqual(['note_followup', 'The Track']);
    expect(project("Draft a reply to Maya's note on my song", ['My Song'])).toEqual(['draft_note_reply', 'My Song']);
  });

  it('stays the selected project unless that exact name is listed', () => {
    expect(project('What should I fix next in my song?', ['My Song Remix'])).toEqual(['next_fixes', undefined]);
    expect(project('What should I fix next in my song?', [])).toEqual(['next_fixes', undefined]);
    expect(project('Is the mix ready to send?', ['Mix'])).toEqual(['send_readiness', undefined]);
  });

  it('never reads this/that/it/everything as a listed name', () => {
    expect(project("What's left on this song?", ['This Song'])).toEqual(['next_fixes', undefined]);
    expect(project('Is it ready to send?', ['It'])).toEqual(['send_readiness', undefined]);
    expect(project('Can I send this mix to Maya?', ['This Mix'])).toEqual(['send_readiness', undefined]);
    expect(route('Is everything ready to send?', ['Everything'])).toBeNull();
    expect(project('What changed in this project?', ['This Project'])).toEqual(['project_changes', undefined]);
  });

  it('keeps a version reading: "v5" is not a project named V5', () => {
    expect(route('Is v5 ready to send to Maya?', ['V5'])).toEqual({ tool: 'send_readiness', fields: { author: 'Maya', version: '5' } });
    expect(route('Is v5 ready to send to Maya?', ['V5', 'V5'])).toEqual({ tool: 'send_readiness', fields: { author: 'Maya', version: '5' } });
    expect(route('Prepare v5 for Maya', ['V5'])).toEqual({ tool: 'prepare_send_package', fields: { author: 'Maya', version: '5' } });
  });
});

describe('the send package writes, so it asks', () => {
  it('asks before using a the/my name that could be the selected project', () => {
    const choice = choiceOf('Prepare my song for Maya', ['My Song']);
    expect(choice.question).toBe('Did you mean the project “My Song”, or the selected project?');
    expect(choice.options.map(option => option.command)).toEqual(['Prepare “My Song” for Maya', 'Prepare this project for Maya']);
    expect(route(choice.options[0].command, ['My Song'])).toEqual({ tool: 'prepare_send_package', project: 'My Song', fields: { author: 'Maya' } });
    expect(route(choice.options[1].command, ['My Song'])).toEqual({ tool: 'prepare_send_package', fields: { author: 'Maya' } });
    expect(resolveMeaningAnswer('the project My Song', choice.options)).toBe(choice.options[0]);
    expect(resolveMeaningAnswer('selected', choice.options)).toBe(choice.options[1]);
  });

  it('asks for quotes where the old words had no reading ("the stems", "The Wall"), never offering the selected project', () => {
    expect(route('Prepare The Wall for Maya', ['The Wall'])).toEqual({ clarify: QUOTE_PROJECT_NAME_QUESTION('The Wall') });
    expect(route('Package the stems for Maya', ['The Stems'])).toEqual({ clarify: QUOTE_PROJECT_NAME_QUESTION('The Stems') });
    expect(route('Prepare “The Wall” for Maya', ['The Wall'])).toEqual({ tool: 'prepare_send_package', project: 'The Wall', fields: { author: 'Maya' } });
  });

  it('runs a name said clearly: quoted, or not a the/my name', () => {
    expect(route('Prepare “My Song” for Maya', ['My Song'])).toEqual({ tool: 'prepare_send_package', project: 'My Song', fields: { author: 'Maya' } });
    expect(project('Prepare Spotify Session for Maya', ['Spotify Session'])).toEqual(['prepare_send_package', 'Spotify Session']);
  });

  it('asks on ties, and never resolves a duplicate', () => {
    expect(route('Prepare Mix Tape for Maya', ['Mix Tape', 'MIX TAPE'])).toEqual({ clarify: DUPLICATE_PROJECT_NAME_QUESTION('Mix Tape') });
    expect(route('Prepare the mix for Maya', ['The Mix', 'THE MIX'])).toEqual({ clarify: DUPLICATE_PROJECT_NAME_QUESTION('the mix') });
  });

  it('has a fallback question that names the project and offers quotes', () => {
    expect(PROJECT_OR_SELECTED_QUESTION('My Song')).toContain('Put the name in quotes');
  });
});

describe('honest ties in every route', () => {
  it('two projects with one name ask instead of guessing', () => {
    for (const text of ['What changed in Mix Tape?', "What's new in Mix Tape?", 'What should I fix next in Mix Tape?', 'Is Mix Tape ready to send?',
      "Did I address Maya's note on Mix Tape?", 'Write back to Maya on Mix Tape']) {
      expect(route(text, ['Mix Tape', 'MIX TAPE'])).toEqual({ clarify: DUPLICATE_PROJECT_NAME_QUESTION('Mix Tape') });
    }
  });

  it('a listed name in another slot is not a project ("to Day" is the recipient)', () => {
    expect(route('Is Night ready to send to Day?', ['Night', 'Day'])).toEqual({ tool: 'send_readiness', project: 'Night', fields: { author: 'Day' } });
    // Each of these routes has one project slot, so two different names cannot both fill it; the shared question is
    // still the one the measuring phrases ask.
    expect(WHICH_PROJECT_QUESTION(['A', 'B'])).toContain('“A” or “B”');
  });
});

describe('no project changes for phrases that routed before', () => {
  it('a route that read a project keeps it unless the listed name is that project', () => {
    // The route reads "Glass Harbor mix"; the listed "Glass Harbor" is only part of it, so the send package resolves it
    // as before (sendPackageProject drops "mix").
    expect(project('Prepare Glass Harbor mix for Maya', ['Glass Harbor'])).toEqual(['prepare_send_package', 'Glass Harbor mix']);
    expect(project('Is Glass Harbor ready to send to Maya Lee?', ['Maya'])).toEqual(['send_readiness', 'Glass Harbor']);
    expect(route("Did I address Maya's note on Glass Harbor?", ['Maya'])).toEqual({ tool: 'note_followup', project: 'Glass Harbor', fields: { author: 'Maya' } });
  });

  it('Studio Remote reaches only the phone’s selected project', () => {
    // remoteReceiver passes only the selected project's name, so another listed project is never read from the words.
    expect(route('What changed in Master Plan?', ['Glass Harbor'])).toBeNull();
    expect(project('What changed in Master Plan?', ['Master Plan'])).toEqual(['project_changes', 'Master Plan']);
  });
});

describe('audit fixes', () => {
  it('a the/my name replaces the selected project only when everything else the route read stays (M1)', () => {
    expect(route('Is the v5 ready to send?', ['The V5'])).toEqual({ tool: 'send_readiness', fields: { version: '5' } });
    expect(route('Is my v5 ready to send to Maya?', ['My V5'])).toEqual({ tool: 'send_readiness', fields: { author: 'Maya', version: '5' } });
    expect(route('Is the mix v5 ready to send?', ['The Mix V5'])).toEqual({ tool: 'send_readiness', fields: { version: '5' } });
    expect(route('Can I send the mix v2 to Maya?', ['The Mix v2'])).toEqual({ tool: 'send_readiness', fields: { author: 'Maya', version: '2' } });
    expect(route('Can I send the mix to Maya?', ['The Mix to Maya'])).toEqual({ tool: 'send_readiness', fields: { author: 'Maya' } });
    // The same name still works where it keeps the rest.
    expect(route('Is the mix ready to send to Maya?', ['The Mix'])).toEqual({ tool: 'send_readiness', project: 'The Mix', fields: { author: 'Maya' } });
  });

  it('the send package offers the selected project only when the words read it (L1)', () => {
    expect(route('Prepare the label for Maya', ['The Label'])).toEqual({ clarify: QUOTE_PROJECT_NAME_QUESTION('The Label') });
    expect(route('Prepare the stems for Maya', ['The Stems'])).toEqual({ clarify: QUOTE_PROJECT_NAME_QUESTION('The Stems') });
    expect(route('Prepare the label for Maya')).toBeNull();
    expect(choiceOf('Prepare my song for Maya', ['My Song']).options[1].command).toBe('Prepare this project for Maya');
  });

  it('all/every names are the/my names: asked on the send package, never silently used (L2)', () => {
    expect(route('Prepare every mix for Maya', ['Every Mix'])).toEqual({ clarify: QUOTE_PROJECT_NAME_QUESTION('Every Mix') });
    expect(route('Prepare all mixes for Maya', ['All Mixes'])).toEqual({ clarify: QUOTE_PROJECT_NAME_QUESTION('All Mixes') });
    expect(route('Prepare “Every Mix” for Maya', ['Every Mix'])).toEqual({ tool: 'prepare_send_package', project: 'Every Mix', fields: { author: 'Maya' } });
    // "all of it" points at the selected project, like "it all".
    expect(route('Is all of it ready to send?', ['All Of It'])).toBeNull();
    expect(route('Is “All Of It” ready to send?', ['All Of It'])).toEqual({ tool: 'send_readiness', project: 'All Of It' });
    // A read route reaches a listed all/every name said whole, as it does a the/my name.
    expect(project('What changed in All Mixes?', ['All Mixes'])).toEqual(['project_changes', 'All Mixes']);
  });

  it('an adversarial overlapping list stays fast and keeps the route’s own reading (M2)', () => {
    const xs = (count: number) => Array(count).fill('x').join(' ');
    const names = Array.from({ length: 240 }, (_, index) => xs(index + 1));
    const start = performance.now();
    expect(route(`What's left on ${xs(240)}`, names)).toEqual({ tool: 'next_fixes', project: xs(240) });
    expect(route(`Prepare ${xs(240)} for Maya`, names)).toEqual({ tool: 'prepare_send_package', project: xs(240), fields: { author: 'Maya' } });
    route(`Did I address Maya’s note on ${xs(230)}`, names);
    route(`What did Wavi notice in ${xs(240)}`, names);
    // Measured locally at about 60 ms for all four; generous for CI.
    expect(performance.now() - start).toBeLessThan(1500);
    // Under the span cap the longest listed name still wins.
    expect(project(`What's left on ${xs(5)}`, names.slice(0, 5))).toEqual(['next_fixes', xs(5)]);
    expect(project(`What's left on ${xs(3)} now`, names.slice(0, 3))).toEqual(['next_fixes', `${xs(3)} now`]);
  });
});

describe('cost', () => {
  it('stays fast with an adversarial list and a long sentence', () => {
    const duplicates = Array.from({ length: 2000 }, (_, index) => 'in '.repeat(1 + index % 30).trim());
    const sentence = `Is ${'in '.repeat(150)}ready to send to Maya?`;
    const start = performance.now();
    route(sentence, duplicates);
    route(`What should I fix next in ${'in '.repeat(150).trim()}`, duplicates);
    const elapsed = performance.now() - start;
    // Measured locally at about 35 ms each (the same sentences without slice 31: 9 to 20 ms); generous for CI.
    expect(elapsed).toBeLessThan(1500);
  });
});

// Slice 32: the project a routed name runs on is found with the matcher's own fold (foldProjectName), as the companion's
// WaviStudioCapabilities.commandProjectId now does too (it compared case- and diacritic-insensitively, so "Café" and
// "Cafe" were ambiguous there and "Cafe" found "Café", while the composer kept them apart).
describe('the project a name runs on', () => {
  const projects = [{ id: 'c1', project_name: 'Café' }, { id: 'c2', project_name: 'Cafe' }, { id: 'x1', project_name: 'ΧΑΟΣ' },
    { id: 's1', project_name: 'Straße' }, { id: 'w1', project_name: 'The Wall' }, { id: 'w2', project_name: 'the wall' }];
  const names = projects.map(row => row.project_name);
  const runsOn = (text: string) => {
    const answer = route(text, names);
    return answer && 'tool' in answer ? resolveAgentProjectId(answer, projects, '', undefined, '') : answer;
  };

  it('is found with the matcher fold, the same rule as the companion', () => {
    expect(runsOn('What changed in Café?')).toBe('c1');
    expect(runsOn('What changed in Cafe?')).toBe('c2');
    expect(runsOn('Is \u201cCAF\u00c9\u201d ready to send?')).toBe('c1');
    // Quoted names keep the spelling as said; the final sigma folds as in the matcher's duplicate check.
    expect(runsOn('What changed in \u201c\u03c7\u03b1\u03bf\u03c3\u201d?')).toBe('x1');
    expect(resolveAgentProject('\u03c7\u03b1\u03bf\u03c3', projects)?.id).toBe('x1');
    // No project folds to "strasse", so the loose fallback finds the one Straße (audit fix).
    expect(runsOn('What changed in \u201cStrasse\u201d?')).toBe('s1');
  });

  it('never picks one of two fold-equal projects', () => {
    expect(route('What changed in the wall?', names)).toEqual({ clarify: DUPLICATE_PROJECT_NAME_QUESTION('the wall') });
    expect(runsOn('Is \u201cThe Wall\u201d ready to send?')).toBeUndefined();
  });
});

// Audit fix (slice 32): when the exact fold finds no project, a name said without its accents (or with ss for ß) finds
// the one project it loosely equals; an exact match always wins, and two loose matches ask. Mirrored in the companion's
// KnownNamesAllRoutesTests.aNameWithoutItsAccentsFindsTheOneProject.
describe('a name said without its accents', () => {
  const runsOn = (text: string, projects: { id: string; project_name: string }[]) => {
    const answer = route(text, projects.map(row => row.project_name));
    if (answer && 'tool' in answer) expect(answer.project, text).toBeTruthy();
    return answer && 'tool' in answer ? resolveAgentProjectId(answer, projects, '', undefined, '') : answer;
  };
  // A second, unrelated project, so a route that names no project cannot fall back to the only one listed.
  const cafeOnly = [{ id: 'c1', project_name: 'Caf\u00e9' }, { id: 'g1', project_name: 'Glass Harbor' }];
  const strasseOnly = [{ id: 's1', project_name: 'Stra\u00dfe' }, { id: 'g1', project_name: 'Glass Harbor' }];

  it('finds the one project when nothing matches exactly', () => {
    for (const text of ['What changed in cafe?', 'Is cafe ready to send?', 'What should I fix next in cafe?', 'Check the mix in cafe.',
      'What changed in \u201ccafe\u201d?', 'What changed in CAFE?']) {
      expect(runsOn(text, cafeOnly), text).toBe('c1');
    }
    // Decomposed (NFD) as typed on some keyboards, it is the same name.
    expect(runsOn('What changed in Cafe\u0301?', cafeOnly)).toBe('c1');
    expect(runsOn('What changed in \u201cstrasse\u201d?', strasseOnly)).toBe('s1');
    expect(runsOn('What changed in strasse?', strasseOnly)).toBe('s1');
    expect(resolveAgentProject('cafe.', cafeOnly)?.id).toBe('c1');
    expect(sendPackageProject('cafe', cafeOnly)?.id).toBe('c1');
    expect(sendPackageProject('cafe mix', cafeOnly)?.id).toBe('c1');
    expect(resolveAgentProjectId({ tool: 'prepare_send_package', project: 'cafe' } as never, cafeOnly, '', undefined, '')).toBe('c1');
  });

  it('lets an exact match win over a loose one, both ways', () => {
    const both = [{ id: 'c1', project_name: 'Caf\u00e9' }, { id: 'c2', project_name: 'Cafe' }];
    expect(runsOn('What changed in cafe?', both)).toBe('c2');
    expect(runsOn('What changed in Cafe?', both)).toBe('c2');
    expect(runsOn('What changed in Caf\u00e9?', both)).toBe('c1');
    expect(runsOn('What changed in \u201cCAF\u00c9\u201d?', both)).toBe('c1');
    expect(sendPackageProject('Cafe', both)?.id).toBe('c2');
    expect(sendPackageProject('Caf\u00e9 mix', both)?.id).toBe('c1');
  });

  it('asks when two projects match loosely and none exactly', () => {
    const two = [{ id: 'c1', project_name: 'Caf\u00e9' }, { id: 'c3', project_name: 'Caf\u00e8' }];
    expect(runsOn('What changed in \u201ccafe\u201d?', two)).toBeUndefined();
    expect(resolveAgentProject('cafe', two)).toBeUndefined();
    // Two loose matches at the send package's suffix step find nothing either ("cafe mix" with two loose "cafe"
    // projects): the composer asks which project and nothing runs.
    expect(sendPackageProject('cafe', two)).toBeUndefined();
    expect(sendPackageProject('cafe mix', two)).toBeUndefined();
    // Exact still decides when one of them matches exactly.
    expect(resolveAgentProject('Caf\u00e8', two)?.id).toBe('c3');
  });

  it('keeps the send package order: said name exact, then loose, then without the suffix', () => {
    const projects = [{ id: 'g1', project_name: 'Glass Harbor' }, { id: 'm1', project_name: 'Caf\u00e9 Mix' }];
    // "cafe mix" loosely equals the project "Café Mix", so the suffix step never runs.
    expect(sendPackageProject('cafe mix', [...projects, { id: 'c1', project_name: 'Caf\u00e9' }])?.id).toBe('m1');
    expect(sendPackageProject('Glass Harbor mix', projects)?.id).toBe('g1');
  });

  it('strips accents only, not the vowel signs other scripts write as marks', () => {
    expect(looseProjectName('Caf\u00e9')).toBe('cafe');
    expect(looseProjectName('\u1f08\u03b8\u1fc6\u03bd\u03b1\u03b9')).toBe('\u03b1\u03b8\u03b7\u03bd\u03b1\u03b9');
    expect(looseProjectName('Stra\u00dfe')).toBe('strasse');
    expect(looseProjectName('\u0915\u0941\u0932')).not.toBe(looseProjectName('\u0915\u0932'));
  });
});
