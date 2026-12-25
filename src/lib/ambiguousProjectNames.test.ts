import { describe, expect, it } from 'vitest';
import { DUPLICATE_PROJECT_NAME_QUESTION, ambiguousProjectAnswer, ambiguousProjectNameAnswer, matchAgentIntent, resolveAgentProjectId, shownProjectName } from './agentIntent';

// Slice 34: a name that fits two or more projects answers truthfully and helps the producer choose, and nothing runs.
// Projects sharing a folded name say so and point to selecting one; different names that only match loosely are listed
// (at most five, then "and N more"). Mirrored in the companion's AmbiguousProjectNamesTests.swift, same texts.
type Row = { id: string; project_name: string };
const rows = (...names: string[]): Row[] => names.map((project_name, index) => ({ id: `p${index}`, project_name }));
const SAY_IT_EXACTLY = 'Say the name exactly as it is spelled, or select the project in Wavi Studio and ask without the name.';

/** What the composer answers before anything would run: the matcher's question, or the resolver's when no project is found. */
function answer(text: string, projects: Row[]): string | undefined {
  const intent = matchAgentIntent(text, false, new Date(), projects.map(row => row.project_name));
  if (!intent) return 'unsupported';
  if ('clarify' in intent) return intent.clarify;
  if ('chooseMeaning' in intent) return 'choice';
  // The composer runs only with a resolved project id; an ambiguous name leaves it undefined, so nothing is executed.
  if (resolveAgentProjectId(intent, projects, '', undefined, '')) return undefined;
  return ambiguousProjectAnswer(intent, projects) ?? 'not found';
}

describe('ambiguous project names', () => {
  it('says that projects share the name and how to choose', () => {
    expect(DUPLICATE_PROJECT_NAME_QUESTION('The Wall'))
      .toBe('More than one project is named “The Wall”. Select the one you mean in Wavi Studio, then ask without the name.');
  });

  const wall = rows('The Wall', 'the wall', 'Glass Harbor');
  it.each([
    ['What changed in “The Wall”?', 'The Wall'],
    ["What's new in “The Wall”?", 'The Wall'],
    ['What should I fix next in “the wall”?', 'the wall'],
    ['Is "The Wall" ready to send?', 'The Wall'],
    ['Is “The Wall” ready to send to Maya?', 'The Wall'],
    ['Prepare “The Wall” for Maya', 'The Wall'],
    ["Did I address Maya's note on “The Wall”?", 'The Wall'],
    ["Draft a reply to Maya's note on “The Wall”", 'The Wall'],
    ['Check the mix in “The Wall”', 'The Wall'],
    ['Check delivery for “THE WALL”', 'THE WALL'],
    ['Compare the last two mixes in “The Wall”', 'The Wall'],
    ['What changed in the wall?', 'the wall'],
    ['What should I fix next in The Wall?', 'The Wall'],
    ['Is The Wall ready to send to Maya?', 'The Wall'],
    ['Check the mix in the wall', 'the wall'],
  ])('same-name duplicate: %s', (text, said) => {
    expect(answer(text, wall)).toBe(DUPLICATE_PROJECT_NAME_QUESTION(said));
  });

  it('runs on the selected one when asked without the name, and names the listed spelling otherwise', () => {
    expect(resolveAgentProjectId({ tool: 'project_changes' } as never, rows('The Wall', 'the wall'), 'p1', undefined, '')).toBe('p1');
    expect(ambiguousProjectAnswer({ tool: 'project_changes', project: 'The Wall.' } as never, wall)).toBe(DUPLICATE_PROJECT_NAME_QUESTION('The Wall'));
    expect(ambiguousProjectAnswer({ tool: 'project_changes', project: 'cafe' } as never, rows('Café', 'Café'))).toBe(DUPLICATE_PROJECT_NAME_QUESTION('Café'));
  });

  it('names two loose matches and asks which', () => {
    const two = rows('Café', 'Cafe', 'Glass Harbor');
    const expected = `“Cafè” could be “Café” or “Cafe”. ${SAY_IT_EXACTLY}`;
    for (const text of ['What changed in “Cafè”?', 'Is “Cafè” ready to send?', 'What should I fix next in “Cafè”?', 'Check the mix in “Cafè”',
      'Prepare “Cafè” for Maya', 'What changed in Cafè?', 'Prepare Cafè mix for Maya']) {
      expect(answer(text, two), text).toBe(expected);
    }
    // Saying either name exactly runs on it.
    expect(answer('What changed in “Café”?', two)).toBeUndefined();
    expect(answer('What changed in “Cafe”?', two)).toBeUndefined();
    expect(ambiguousProjectAnswer({ tool: 'project_changes', project: 'cafe' } as never, rows('Café', 'Cafè', 'Cafè', 'Cafê')))
      .toBe(`“cafe” could be “Café”, “Cafè” or “Cafê”. ${SAY_IT_EXACTLY}`);
    // A name that fits none keeps the composer's own not-found answer.
    expect(answer('What changed in “Moonlight”?', two)).toBe('not found');
  });

  it('counts the candidates past five', () => {
    const names = ['Café', 'Cafè', 'Cafê', 'Cafë', 'Càfe', 'Cáfe', 'Câfe'];
    expect(ambiguousProjectNameAnswer('cafe', names)).toBe(`“cafe” matches 7 projects: “Café”, “Cafè”, “Cafê”, “Cafë”, “Càfe” and 2 more. ${SAY_IT_EXACTLY}`);
    expect(ambiguousProjectAnswer({ tool: 'project_changes', project: 'cafe' } as never, rows(...names))).toBe(ambiguousProjectNameAnswer('cafe', names));
    expect(ambiguousProjectNameAnswer('cafe', names.slice(0, 5))).toBe(`“cafe” could be “Café”, “Cafè”, “Cafê”, “Cafë” or “Càfe”. ${SAY_IT_EXACTLY}`);
  });

  it('shows hostile names sanitized and never as ids', () => {
    expect(shownProjectName('Caf\u202eé\u200b\n')).toBe('Café');
    const long = 'é'.repeat(100);
    expect(shownProjectName(long)).toBe(`${'é'.repeat(80)}…`);
    const hostile = [{ id: 'secret-id-1', project_name: 'Café\u202eevil' }, { id: 'secret-id-2', project_name: 'Cafe\u202eevil' }, { id: 'g1', project_name: 'Glass Harbor' }];
    const text = ambiguousProjectAnswer({ tool: 'project_changes', project: 'cafè\u202eevil' } as never, hostile) ?? '';
    expect(text).toBe(`“cafèevil” could be “Caféevil” or “Cafeevil”. ${SAY_IT_EXACTLY}`);
    expect(text).not.toMatch(/secret-id|\u202e/u);
    expect(ambiguousProjectNameAnswer('Cafe', ['Cafe', 'Cafe\u200b'])).toBe(DUPLICATE_PROJECT_NAME_QUESTION('Cafe'));
    expect(DUPLICATE_PROJECT_NAME_QUESTION(long)).toContain(`${'é'.repeat(80)}…”`);
  });
});
