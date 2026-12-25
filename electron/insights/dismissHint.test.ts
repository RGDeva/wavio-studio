import { describe, expect, it, vi } from 'vitest';
import { COMPANION_DISMISSALS_MAX, COMPANION_DISMISSALS_WINDOW_MS, ISSUED_HINTS_MAX, createDismissalLimit, createIssuedHints, dismissStudioHint, type DismissHintDeps } from './dismissHint';
import { companionHintId } from './currentHint';
import { createAgentCommandExecutor } from '../agentCommands';
import { createStudioActionExecutor } from '../studioActions';

const ID = 'hint_0123456789abcdef';
const input = { projectId: 'p1', projectName: 'Glass Harbor', hintId: ID };
const issuedHint = { session: 's1', projectId: 'p1', projectName: 'Glass Harbor', composerId: 'followup:p1:c1:bbbbbbbbbbbb', at: 1000, expiresAt: 601_000 };

function setup(answer: unknown, overrides: Partial<DismissHintDeps> = {}, clock = { now: 2000 }) {
  const issued = createIssuedHints(() => clock.now);
  issued.remember(ID, issuedHint);
  const dismiss = vi.fn(async () => answer);
  return { deps: { issued, session: 's1', dismiss, current: () => true, ...overrides } as DismissHintDeps, dismiss, issued, clock };
}

describe('issued hints', () => {
  it('finds a hint only for its session and project, and only while it is offered', () => {
    const clock = { now: 2000 };
    const issued = createIssuedHints(() => clock.now);
    issued.remember(ID, issuedHint);
    expect(issued.lookup(ID, 's1', 'p1')).toEqual(issuedHint);
    expect(issued.lookup(ID, 's2', 'p1')).toBeNull();
    expect(issued.lookup(ID, 's1', 'p2')).toBeNull();
    clock.now = issuedHint.expiresAt;
    expect(issued.lookup(ID, 's1', 'p1')).toBeNull();
    expect(issued.size).toBe(0);
  });

  it('keeps only real ids and stays bounded', () => {
    const issued = createIssuedHints(() => 0);
    issued.remember('hint_xyz', issuedHint);
    expect(issued.size).toBe(0);
    for (let i = 0; i <= ISSUED_HINTS_MAX; i++) issued.remember(`hint_${i.toString(16).padStart(16, '0')}`, issuedHint);
    expect(issued.size).toBe(ISSUED_HINTS_MAX);
    expect(issued.lookup('hint_0000000000000000', 's1', 'p1')).toBeNull();
  });
});

describe('dismiss_hint', () => {
  it('records the dismissal in the window with the composer id and event time, never the companion id', async () => {
    const { deps, dismiss } = setup({ outcome: 'dismissed' });
    const result = await dismissStudioHint(deps, input);
    expect(dismiss).toHaveBeenCalledWith({ projectId: 'p1', projectName: 'Glass Harbor', composerId: issuedHint.composerId, at: 1000 });
    expect(result).toEqual({
      summary: 'Dismissed in Studio too: Wavi Studio won’t show this hint for Glass Harbor again. A newer bounce of the same file or the next digest still shows there.',
      evidence: ['Changed only which hints Studio shows, kept on this computer until this hint would have expired. Nothing was sent.'],
      dismissal: { id: ID, outcome: 'dismissed' },
    });
    expect(JSON.stringify(result)).not.toContain('bbbbbbbbbbbb');
  });

  it('says nothing changed when Studio already had it dismissed, or no longer offers it', async () => {
    expect(await dismissStudioHint(setup({ outcome: 'already' }).deps, input)).toMatchObject({
      summary: expect.stringMatching(/^Already dismissed in Studio/), evidence: ['Nothing changed in Studio.'], dismissal: { id: ID, outcome: 'already_dismissed' } });
    expect(await dismissStudioHint(setup({ outcome: 'gone' }).deps, input)).toMatchObject({
      summary: expect.stringMatching(/^Nothing to dismiss in Studio: Studio no longer offers this hint/), evidence: ['Nothing changed in Studio.'],
      dismissal: { id: ID, outcome: 'nothing_to_dismiss' } });
  });

  it('answers an unknown, expired, other-session or other-project id with a verified "nothing to dismiss", asking no window', async () => {
    for (const [overrides, args, clock] of [
      [{}, { ...input, hintId: 'hint_ffffffffffffffff' }, { now: 2000 }],
      [{}, input, { now: issuedHint.expiresAt + 1 }],
      [{ session: 's2' }, input, { now: 2000 }],
      [{}, { ...input, projectId: 'p2' }, { now: 2000 }],
    ] as const) {
      const { deps, dismiss } = setup({ outcome: 'dismissed' }, overrides, { ...clock });
      expect(await dismissStudioHint(deps, args)).toMatchObject({ summary: expect.stringMatching(/^Nothing to dismiss in Studio: /),
        evidence: ['Nothing changed in Studio.'], dismissal: { outcome: 'nothing_to_dismiss' } });
      expect(dismiss).not.toHaveBeenCalled();
    }
  });

  it('slice 29 audit I3: refuses an id that is not one Studio could have issued, without echoing it or asking the window', async () => {
    for (const hintId of ['not-a-hint', 'hint_0123', `${ID}x`, '<b>hint</b>']) {
      const { deps, dismiss } = setup({ outcome: 'dismissed' });
      const result = await dismissStudioHint(deps, { ...input, hintId });
      expect(result).toEqual({ status: 'denied', reason: 'That is not a hint id Studio gave out.' });
      expect(JSON.stringify(result)).not.toContain(hintId);
      expect(dismiss).not.toHaveBeenCalled();
    }
  });

  it('slice 29 audit I1/L2: an already-dismissed answer names the surface that hid it', async () => {
    expect(await dismissStudioHint(setup({ outcome: 'already', by: 'desktop' }).deps, input)).toMatchObject({
      summary: 'Already dismissed in Studio: Wavi Studio already hides this hint for Glass Harbor, because it was dismissed or answered there before.',
      dismissal: { id: ID, outcome: 'already_dismissed' } });
    expect(await dismissStudioHint(setup({ outcome: 'already', by: 'companion' }).deps, input)).toMatchObject({
      summary: 'Already dismissed in Studio: this hint for Glass Harbor was dismissed from the Wavi Agent companion before.',
      dismissal: { id: ID, outcome: 'already_dismissed' } });
  });

  it('slice 29 audit L1: refuses beyond the per-project cap in the rolling window, honestly, asking no window', async () => {
    const clock = { now: 2000 };
    const limit = createDismissalLimit(() => clock.now);
    for (let i = 0; i < COMPANION_DISMISSALS_MAX; i++) {
      const { deps } = setup({ outcome: 'dismissed' }, { limit }, clock);
      expect(await dismissStudioHint(deps, input)).toMatchObject({ dismissal: { outcome: 'dismissed' } });
    }
    const over = setup({ outcome: 'dismissed' }, { limit }, clock);
    const refused = await dismissStudioHint(over.deps, input);
    expect(refused).toEqual({ status: 'denied', reason: expect.stringMatching(new RegExp(`^Studio already took ${COMPANION_DISMISSALS_MAX} dismissals for Glass Harbor from the companion in the last 10 minutes, so this hint still shows in Wavi Studio\\. Nothing changed in Studio`)) });
    expect(over.dismiss).not.toHaveBeenCalled();
    // Another project and another session have their own count; an answer that changed nothing does not count.
    expect(limit.allowed('s1', 'p2')).toBe(true);
    expect(limit.allowed('s2', 'p1')).toBe(true);
    const already = createDismissalLimit(() => clock.now);
    for (let i = 0; i <= COMPANION_DISMISSALS_MAX; i++) await dismissStudioHint(setup({ outcome: 'already' }, { limit: already }, clock).deps, input);
    expect(already.allowed('s1', 'p1')).toBe(true);
    // The window rolls: once the oldest dismissal is ten minutes old, one more is allowed.
    clock.now = 2000 + COMPANION_DISMISSALS_WINDOW_MS;
    expect(limit.allowed('s1', 'p1')).toBe(true);
  });

  it('is unavailable, without claiming either way, when the window is silent or its answer is not one Studio reads', async () => {
    const silent = setup(null, { dismiss: async () => { throw new Error('timeout'); } });
    expect(await dismissStudioHint(silent.deps, input)).toEqual({ status: 'unavailable', reason: expect.stringContaining('cannot say whether Studio recorded') });
    for (const answer of [null, 'dismissed', { outcome: 'yes' }, [{ outcome: 'dismissed' }]]) {
      expect(await dismissStudioHint(setup(answer).deps, input)).toMatchObject({ status: 'unavailable' });
    }
    expect(await dismissStudioHint(setup({ outcome: 'dismissed' }, { current: () => false }).deps, input)).toMatchObject({ status: 'unavailable', reason: 'The Studio session changed.' });
    expect(await dismissStudioHint(setup({ outcome: 'dismissed' }, { dismiss: undefined }).deps, input)).toMatchObject({ status: 'unavailable' });
  });
});

describe('dismiss_hint through the executor', () => {
  const composerHint = { id: 'followup:p1:c1:bbbbbbbbbbbb', event: 'followup_insight', projectId: 'p1', text: 'Glass Harbor Mix v5.wav after Maya’s note. Draft a reply?',
    command: null, reason: '', at: 1000, expiresAt: 601_000 };
  const build = (dismissHint = vi.fn(async () => ({ outcome: 'dismissed' })), session = { value: 's1' }) => {
    const agentCommand = createAgentCommandExecutor({
      session: () => session.value, now: () => 2000,
      project: id => (id === 'p1' ? { name: 'Glass Harbor', source: '/Music/Glass Harbor/Glass Harbor.als' } : null),
      versions: () => [], files: () => [], package: async () => null,
      currentHint: async () => ({ hints: [composerHint] }),
      dismissHint,
    });
    const execute = createStudioActionExecutor({
      navigateToComment: async () => ({ status: 'unavailable', reason: '' }), playLatestMix: async () => ({ status: 'unavailable', reason: '' }),
      runSavedSkill: () => ({ status: 'not_found', reason: '' }), agentCommand,
    });
    return { agentCommand, execute, dismissHint, session };
  };

  it('dismisses a hint current_hint issued, and only that one', async () => {
    const { execute, dismissHint } = build();
    const shown = await execute({ version: 1, tool: 'current_hint', arguments: { projectId: 'p1' } }) as { receipt: { hint: { id: string } } };
    const id = shown.receipt.hint.id;
    expect(id).toBe(companionHintId('p1', composerHint.id, composerHint.at));
    expect(await execute({ version: 1, tool: 'dismiss_hint', arguments: { projectId: 'p1', hintId: id } })).toMatchObject({
      status: 'verified', receipt: { tool: 'dismiss_hint', projectId: 'p1', dismissal: { id, outcome: 'dismissed' } } });
    expect(dismissHint).toHaveBeenCalledOnce();
    expect(await execute({ version: 1, tool: 'dismiss_hint', arguments: { projectId: 'p1', hintId: 'hint_ffffffffffffffff' } })).toMatchObject({
      status: 'verified', receipt: { dismissal: { outcome: 'nothing_to_dismiss' } } });
    expect(dismissHint).toHaveBeenCalledOnce();
  });

  it('refuses arguments beyond one hint id', async () => {
    const { execute } = build();
    for (const args of [{ projectId: 'p1' }, { projectId: 'p1', hintId: 'hint_0123' }, { projectId: 'p1', hintId: 'HINT_0123456789ABCDEF' },
      { projectId: 'p1', hintId: `${ID},${ID}` }, { projectId: 'p1', hintId: ID, text: 'x' }]) {
      expect(await execute({ version: 1, tool: 'dismiss_hint', arguments: args })).toMatchObject({ status: 'denied' });
    }
  });

  it('forgets what it issued when the Studio session changes', async () => {
    const { execute, dismissHint, session } = build();
    const shown = await execute({ version: 1, tool: 'current_hint', arguments: { projectId: 'p1' } }) as { receipt: { hint: { id: string } } };
    session.value = 's2';
    expect(await execute({ version: 1, tool: 'dismiss_hint', arguments: { projectId: 'p1', hintId: shown.receipt.hint.id } })).toMatchObject({
      status: 'verified', receipt: { dismissal: { outcome: 'nothing_to_dismiss' } } });
    expect(dismissHint).not.toHaveBeenCalled();
  });

  it('slice 29 audit I2: keeps issued hints across an access-token refresh, and forgets them on a new sign-in generation', async () => {
    const dismissHint = vi.fn(async () => ({ outcome: 'dismissed' }));
    const state = { token: 't1', generation: '1' };
    const agentCommand = createAgentCommandExecutor({
      session: () => `${state.generation}:${state.token}`, hintSession: () => state.generation, now: () => 2000,
      project: id => (id === 'p1' ? { name: 'Glass Harbor', source: '/Music/Glass Harbor/Glass Harbor.als' } : null),
      versions: () => [], files: () => [], package: async () => null,
      currentHint: async () => ({ hints: [composerHint] }),
      dismissHint,
    });
    const shown = await agentCommand('current_hint', { projectId: 'p1' }) as { receipt: { hint: { id: string } } };
    state.token = 't2';
    expect(await agentCommand('dismiss_hint', { projectId: 'p1', hintId: shown.receipt.hint.id })).toMatchObject({
      status: 'verified', receipt: { dismissal: { outcome: 'dismissed' } } });
    state.generation = '2';
    expect(await agentCommand('dismiss_hint', { projectId: 'p1', hintId: shown.receipt.hint.id })).toMatchObject({
      status: 'verified', receipt: { summary: expect.stringContaining('switched accounts'), dismissal: { outcome: 'nothing_to_dismiss' } } });
    expect(dismissHint).toHaveBeenCalledOnce();
  });

  it('slice 29 audit L1: a client looping current_hint and dismiss_hint is refused after the cap', async () => {
    let n = 0;
    const agentCommand = createAgentCommandExecutor({
      session: () => 's1', now: () => 2000,
      project: id => (id === 'p1' ? { name: 'Glass Harbor', source: '/Music/Glass Harbor/Glass Harbor.als' } : null),
      versions: () => [], files: () => [], package: async () => null,
      // A fresh hint every time, as if each dismissal surfaced the next one.
      currentHint: async () => ({ hints: [{ ...composerHint, at: 1000 + n }] }),
      dismissHint: async () => { n++; return { outcome: 'dismissed' }; },
    });
    const statuses: string[] = [];
    for (let i = 0; i <= COMPANION_DISMISSALS_MAX; i++) {
      const shown = await agentCommand('current_hint', { projectId: 'p1' }) as { receipt: { hint: { id: string } } };
      statuses.push((await agentCommand('dismiss_hint', { projectId: 'p1', hintId: shown.receipt.hint.id })).status);
    }
    expect(statuses).toEqual([...Array(COMPANION_DISMISSALS_MAX).fill('verified'), 'denied']);
    expect(n).toBe(COMPANION_DISMISSALS_MAX);
  });

  it('refuses Studio Remote', async () => {
    const { agentCommand, dismissHint } = build();
    expect(await agentCommand('dismiss_hint', { projectId: 'p1', hintId: ID }, { remote: true })).toMatchObject({ status: 'denied' });
    expect(dismissHint).not.toHaveBeenCalled();
  });
});
