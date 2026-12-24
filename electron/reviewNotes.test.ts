import { describe, expect, it, vi } from 'vitest';
import { createDesktopReviewNotesSource, createReviewNotesService, formatNavigateToComment, typedCommentAction } from './reviewNotes';
import { createStudioActionExecutor, typedStudioAction } from './studioActions';
import { appendReviewNotices, createReviewAccountChangeTracker, createReviewNotificationTracker } from '../src/lib/reviewNotifications';

describe('review notifications', () => {
  it('counts undismissed notes from earlier polls in the current notice', () => {
    const pending = appendReviewNotices(null, ['First']);
    expect(pending).toEqual({ count: 1, first: 'First' });
    expect(appendReviewNotices(pending, ['Second', 'Third'])).toEqual({ count: 3, first: 'First' });
  });

  it('preserves the baseline when the active account is first identified or repeated', () => {
    const changed = createReviewAccountChangeTracker();
    expect(changed('owner')).toBe(false);
    expect(changed('owner')).toBe(false);
    expect(changed('different-owner')).toBe(true);
    expect(changed(null)).toBe(true);
    expect(changed('owner')).toBe(false);
  });

  it('treats first snapshots as history and reports each comment only once across projects', () => {
    const track = createReviewNotificationTracker();
    expect(track('a', ['old'])).toEqual(new Set());
    expect(track('b', [])).toEqual(new Set());
    expect(track('a', ['old', 'new', 'new'])).toEqual(new Set(['new']));
    expect(track('a', ['new'])).toEqual(new Set());
    expect(track('a', ['old', 'new'])).toEqual(new Set());
    expect(track('b', ['new', 'different'])).toEqual(new Set(['different']));
  });
});

const query = "Take me to Maya’s vocal note";
const projectId = 'glass-harbor';
const voiceAction = { version: 1, tool: 'navigate_to_comment', arguments: { projectId, query } };
const note = { commentId: 'note-a', author: 'Maya Chen', text: 'Bring the vocal up at 0:12', timestampSeconds: 12 };
const v1 = { versionId: 'published-v1', versionNumber: 1, playerUrl: '/project-link/v1-link', notes: [note] };
const v2 = { versionId: 'published-v2', versionNumber: 2, playerUrl: '/project-link/v2-link', notes: [] };

describe('latest author comment', () => {
  const action = { version: 1, tool: 'navigate_to_comment', arguments: { projectId, author: 'maya chen' } };
  const older = { ...note, commentId: 'older', createdAt: '2026-12-01T00:00:00Z' };
  const newer = { ...note, commentId: 'newer', createdAt: '2026-12-02T00:00:00Z' };

  it('opens the latest note across authors when no author or topic is specified', async () => {
    const { service } = setup(async () => Response.json({ versions: [
      { ...v2, notes: [older] }, { ...v1, notes: [{ ...newer, author: 'Rishi' }] },
    ] }));
    expect(await service.execute(typedCommentAction('Open the latest note', projectId)))
      .toMatchObject({ status: 'opened_player', note: { commentId: 'newer', author: 'Rishi' } });
  });

  it.each(['latest', 'last', 'newest', 'most recent'])('filters the topic and then chooses the %s note', async ordinal => {
    const { service } = setup(async () => Response.json({ versions: [
      { ...v2, notes: [newer, { ...newer, commentId: 'bass', text: 'Bass is muddy', createdAt: '2026-12-03T00:00:00Z' }] },
      { ...v1, notes: [older] },
    ] }));
    expect(await service.execute(typedCommentAction(`Take me to Maya’s ${ordinal} vocal note`, projectId)))
      .toMatchObject({ status: 'opened_player', note: { commentId: 'newer' } });
  });

  it('uses the posting date rather than the version number or audio offset', async () => {
    const { service, openExternal } = setup(async () => Response.json({ versions: [
      { ...v2, notes: [older] }, { ...v1, notes: [newer] },
    ] }));
    expect(await service.execute(action)).toMatchObject({ status: 'opened_player', note: { commentId: 'newer' } });
    expect(openExternal).toHaveBeenCalledWith('https://review.test/project-link/v1-link?t=12');
  });

  it('does not guess if the service does not expose posting chronology', async () => {
    const { service, openExternal } = setup(async () => Response.json({ versions: [
      { ...v1, notes: [note, newer] },
    ] }));
    expect(await service.execute(action)).toMatchObject({ status: 'unavailable' });
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('takes a typed latest comment to the newest posting and compares its mix publication to the Set', async () => {
    const seek = vi.fn(async () => ({ modifiedAtMs: Date.parse('2026-12-01T12:00:00Z') }));
    const { service } = setup(async () => Response.json({ versions: [
      { ...v2, notes: [older] },
      { ...v1, publishedAt: '2026-11-30T00:00:00Z', notes: [newer] },
    ] }), seek);
    expect(await service.execute(typedCommentAction('Take me to Maya’s latest comment', projectId)))
      .toMatchObject({ status: 'seek_verified', note: { commentId: 'newer' }, warning: 'Set changed since this mix' });
    expect(seek).toHaveBeenCalledWith(projectId, newer.timestampSeconds, expect.any(Function));
  });

  it('accepts an unambiguous first name and asks for a full name when needed', async () => {
    const firstName = { ...action, arguments: { projectId, author: 'Maya' } };
    const { service } = setup(async () => Response.json({ versions: [
      { ...v1, notes: [older, newer] },
    ] }));
    expect(await service.execute(firstName)).toMatchObject({ status: 'opened_player', note: { commentId: 'newer' } });
    const ambiguous = setup(async () => Response.json({ versions: [
      { ...v1, notes: [older, { ...newer, author: 'Maya Smith' }] },
    ] }));
    expect(await ambiguous.service.execute(firstName)).toMatchObject({ status: 'ambiguous' });
    expect(ambiguous.openExternal).not.toHaveBeenCalled();
  });

  it('matches the first name rather than a surname and ranks exact names before checking the topic', async () => {
    const { service } = setup(async () => Response.json({ versions: [
      { ...v1, notes: [
        { ...older, author: 'Maya', text: 'Bass is too loud' },
        newer,
        { ...newer, commentId: 'surname', author: 'Alex Maya', createdAt: '2026-12-03T00:00:00Z' },
      ] },
    ] }));
    expect(await service.execute(typedCommentAction('Take me to Maya’s latest comment', projectId)))
      .toMatchObject({ status: 'opened_player', note: { commentId: 'older' } });
    expect(await service.execute(typedCommentAction(query, projectId))).toMatchObject({ status: 'not_found' });
    const withoutExact = setup(async () => Response.json({ versions: [
      { ...v1, notes: [newer, { ...older, author: 'Alex Maya' }] },
    ] }));
    expect(await withoutExact.service.execute(typedCommentAction('Take me to Maya’s latest comment', projectId)))
      .toMatchObject({ status: 'opened_player', note: { commentId: 'newer' } });
  });

  it('matches a multi-word display-name prefix at a word boundary', async () => {
    const { service } = setup(async () => Response.json({ versions: [
      { ...v1, notes: [{ ...older, author: 'Maya Anne Chen' }, { ...newer, author: 'Maya Annette Garcia' }] },
    ] }));
    expect(await service.execute(typedCommentAction('Take me to Maya Anne’s latest note', projectId)))
      .toMatchObject({ status: 'opened_player', note: { commentId: 'older' } });
  });
});

function setup(
  fetcher: typeof fetch = vi.fn(async () => Response.json({ versions: [v2, v1] })),
  seekAbleton?: Parameters<typeof createReviewNotesService>[0]['seekAbleton'],
  seekFl?: Parameters<typeof createReviewNotesService>[0]['seekFl'],
) {
  const openExternal = vi.fn(async (_url: string) => {});
  let generation = 0;
  const service = createReviewNotesService({
    source: createDesktopReviewNotesSource('https://review.test/api', fetcher),
    webBase: 'https://review.test',
    getCloudProjectId: id => id === projectId ? 'cloud-project' : null,
    getToken: () => 'desktop-test-token',
    generation: () => generation,
    openExternal,
    seekAbleton,
    seekFl,
  });
  return { service, openExternal, changeSession: () => generation++ };
}

describe('section playback by author', () => {
  it.each([['Maya', 'ambiguous'], ['Maya Chen', 'opened_player']])(
    'validates the spoken author %s before using a preferred note', async (author, status) => {
      const { service, openExternal } = setup(async () => Response.json({ versions: [{ ...v1, notes: [
        note, { ...note, commentId: 'patel-note', author: 'Maya Patel' },
      ] }] }));
      const execute = createStudioActionExecutor({
        navigateToComment: service.execute, playLatestMix: service.playLatestMix, runSavedSkill: vi.fn(),
      });
      expect(await execute({ version: 1, tool: 'play_section', arguments: { projectId, author, commentId: note.commentId } }))
        .toMatchObject({ status });
      expect(openExternal).toHaveBeenCalledTimes(status === 'opened_player' ? 1 : 0);
    },
  );
  it.each([1, 2])('plays only when there is one matching note (%s notes)', async count => {
    const { service, openExternal } = setup(async () => Response.json({ versions: [{ ...v1, notes: [
      { ...note, createdAt: '2026-12-01' },
      { ...note, commentId: 'note-b', createdAt: '2026-12-02' },
    ].slice(0, count) }] }));
    const execute = createStudioActionExecutor({
      navigateToComment: service.execute, playLatestMix: service.playLatestMix, runSavedSkill: vi.fn(),
    });
    expect(await execute({ version: 1, tool: 'play_section', arguments: { projectId, author: 'Maya' } }))
      .toMatchObject({ status: count === 1 ? 'opened_player' : 'ambiguous' });
    expect(openExternal).toHaveBeenCalledTimes(count === 1 ? 1 : 0);
  });

  it('can play the already identified note even if the author left other notes', async () => {
    const { service, openExternal } = setup(async () => Response.json({ versions: [{ ...v1, notes: [
      note, { ...note, commentId: 'note-b', timestampSeconds: 30 },
    ] }] }));
    const execute = createStudioActionExecutor({
      navigateToComment: service.execute, playLatestMix: service.playLatestMix, runSavedSkill: vi.fn(),
    });
    expect(await execute({ version: 1, tool: 'play_section', arguments: { projectId, commentId: note.commentId } }))
      .toMatchObject({ status: 'opened_player', note: { commentId: note.commentId } });
    expect(openExternal.mock.calls).toEqual([['https://review.test/project-link/v1-link?t=12']]);
  });
});

describe('FL playback of a pinned Room note', () => {
  const input = (versionId: string) => ({
    version: 1, tool: 'navigate_to_comment', arguments: { projectId, versionId, commentId: note.commentId },
  });

  it('passes the resolved note timestamp to FL only for the pinned version', async () => {
    const seekFl = vi.fn(async () => true);
    const { service, openExternal } = setup(undefined, undefined, seekFl);
    expect(await service.execute(input(v2.versionId))).toMatchObject({ status: 'not_found' });
    expect(seekFl).not.toHaveBeenCalled();
    expect(await service.execute(input(v1.versionId))).toMatchObject({ status: 'seek_verified', target: 'fl_studio' });
    expect(seekFl).toHaveBeenCalledWith({ projectId, versionId: v1.versionId, seconds: note.timestampSeconds }, expect.any(Function));
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('opens the pinned player at the original timestamp when FL cannot verify playback', async () => {
    const { service, openExternal } = setup(undefined, undefined, async () => false);
    expect(await service.execute(input(v1.versionId))).toMatchObject({ status: 'opened_player', target: 'player' });
    expect(openExternal).toHaveBeenCalledWith('https://review.test/project-link/v1-link?t=' + note.timestampSeconds);
  });
});

describe('play_latest_mix', () => {
  const action = { version: 1, tool: 'play_latest_mix', arguments: { projectId } };

  it('uses the same action for typed and bridge callers and opens the newest published version', async () => {
    const { service, openExternal } = setup(async () => Response.json({ versions: [v1, v2] }));
    const execute = createStudioActionExecutor({
      navigateToComment: service.execute, playLatestMix: service.playLatestMix, runSavedSkill: vi.fn(),
    });
    const typed = typedStudioAction('Please play my newest published mix.', projectId);
    expect(typed).toEqual(action);
    const expected = { status: 'opened_player', target: 'player', version: {
      projectId, versionId: v2.versionId, versionNumber: 2,
    } };
    expect(await execute(typed)).toEqual(expected);
    expect(await execute(action)).toEqual(expected);
    expect(openExternal.mock.calls).toEqual([
      ['https://review.test/project-link/v2-link'],
      ['https://review.test/project-link/v2-link'],
    ]);
  });

  it.each([null, 'https://other.test/project-link/v2-link'])('does not fall back to an older player: %s', async playerUrl => {
    const fetcher = vi.fn(async () => Response.json({ versions: [v1, { ...v2, playerUrl }] }));
    const { service, openExternal } = setup(fetcher);
    expect(await service.playLatestMix({ ...action, arguments: { ...action.arguments, playerUrl: v1.playerUrl } }))
      .toMatchObject({ status: 'denied' });
    expect(await service.playLatestMix({ ...action, arguments: { projectId: 'wrong-project' } })).toEqual({ status: 'not_found' });
    expect(fetcher).not.toHaveBeenCalled();
    expect(await service.playLatestMix(action)).toMatchObject({ status: 'unavailable' });
    expect(openExternal).not.toHaveBeenCalled();
  });
});

describe('play_section', () => {
  it('opens the authorized player at a note or an explicit position; does not guess a position', async () => {
    const { service, openExternal } = setup();
    const execute = createStudioActionExecutor({
      navigateToComment: service.execute, playSection: service.playSection, playLatestMix: service.playLatestMix, runSavedSkill: vi.fn(),
    });
    const send = (args = {}) => execute({ version: 1, tool: 'play_section', arguments: { projectId, ...args } });
    expect(await send()).toMatchObject({ status: 'unavailable' });
    expect(await send({ position: '2:90' })).toMatchObject({ status: 'denied' });
    expect(await send({ commentId: note.commentId })).toMatchObject({ status: 'opened_player', note: { commentId: note.commentId } });
    expect(await send({ position: '1:02', versionId: v1.versionId })).toMatchObject({ status: 'opened_player' });
    expect(openExternal.mock.calls.map(([url]) => new URL(url).searchParams.get('t'))).toEqual([String(note.timestampSeconds), '62']);
  });
});

describe('navigate_to_comment', () => {
  it.each(["Take me to Maya's note", "Take me to Maya’s note", "Take me to Maya’s note about the vocal"])(
    'resolves an author-only or filtered possessive command: %s',
    async text => {
      const { service } = setup();
      expect(await service.execute(typedCommentAction(text, projectId)))
        .toMatchObject({ status: 'opened_player', note: { commentId: note.commentId, versionId: v1.versionId } });
    },
  );
  it('matches about-text in the note body and only uses explicit authors', async () => {
    const bass = { ...note, text: 'Raise the bass' };
    const aboutMaya = { ...note, commentId: 'about-maya', author: 'Rishi', text: 'Ask Maya to sing the outro' };
    const { service } = setup(async () => Response.json({ versions: [{ ...v1, notes: [bass, aboutMaya] }] }));
    const open = (text: string) => service.execute(typedCommentAction(text, projectId));
    expect(await open('Take me to the note about Maya'))
      .toMatchObject({ status: 'opened_player', note: { commentId: aboutMaya.commentId } });
    expect(await open('Take me to the note from Maya about bass'))
      .toMatchObject({ status: 'opened_player', note: { commentId: bass.commentId } });
    expect(await open('Take me to the note about Rishi')).toEqual({ status: 'not_found' });
    expect(await open("Take me to Maya’s note about Rishi")).toEqual({ status: 'not_found' });
  });
  it('accepts initials with periods in an explicit author name', async () => {
    const cole = { ...note, author: 'J. Cole', text: 'Raise the bass' };
    const other = { ...cole, author: 'Cole Smith', commentId: 'other-cole' };
    const { service } = setup(async () => Response.json({ versions: [{ ...v1, notes: [other, cole] }] }));
    const command = 'Take me to the note from J. Cole about bass.';
    expect(await service.execute(typedCommentAction(command, projectId)))
      .toMatchObject({ status: 'opened_player', note: { commentId: cole.commentId } });
  });
  it('distinguishes A minor from other minor keys without matching the article a', async () => {
    const aMinor = { ...note, text: 'Try an A minor chord' };
    const dMinor = { ...note, commentId: 'd-minor', text: 'Try a different D minor chord' };
    const splitKeys = { ...note, commentId: 'split-keys', text: 'Try A major here and D minor in the chorus' };
    const { service } = setup(async () => Response.json({ versions: [{ ...v1, notes: [aMinor, dMinor, splitKeys] }] }));
    expect(await service.execute(typedCommentAction("Take me to Maya’s note about A minor", projectId)))
      .toMatchObject({ status: 'opened_player', note: { commentId: aMinor.commentId } });
  });
  it('treats a minor tweak as a topic, not a musical key', async () => {
    const { service } = setup(async () => Response.json({
      versions: [{ ...v1, notes: [{ ...note, text: 'Minor tweak: bring up the vocal' }] }],
    }));
    expect(await service.execute(typedCommentAction("Take me to Maya's note about a minor tweak", projectId)))
      .toMatchObject({ status: 'opened_player', note: { commentId: note.commentId } });
  });
  it('runs typed and Agent proposals identically and opens v1 when v2 exists and no DAW can seek', async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json({ versions: [v2, v1] }));
    const { service, openExternal } = setup(fetcher);
    const typedAction = typedCommentAction(query, projectId);
    expect(typedAction).toEqual(voiceAction);
    const expected = { status: 'opened_player', target: 'player', note: { ...note, projectId, versionId: v1.versionId } };
    expect(await service.execute(typedAction)).toEqual(expected);
    expect(await service.execute(voiceAction)).toEqual(expected);
    expect(openExternal.mock.calls).toEqual([
      ['https://review.test/project-link/v1-link?t=12'],
      ['https://review.test/project-link/v1-link?t=12'],
    ]);
    expect(fetcher).toHaveBeenCalledWith('https://review.test/api/desktop/projects/cloud-project/review-notes',
      expect.objectContaining({ headers: { Authorization: 'Bearer desktop-test-token' }, redirect: 'error' }));
    expect(await service.listNotes(projectId)).toEqual({
      status: 'ok',
      versions: [
        { versionId: v2.versionId, versionNumber: 2, notes: [] },
        { versionId: v1.versionId, versionNumber: 1, notes: [note] },
      ],
    });
  });

  it('keeps the optional resolved and author-is-viewer flags only when they are booleans, without refusing the payload', async () => {
    const { service } = setup(async () => Response.json({ versions: [{ ...v1, notes: [
      { ...note, commentId: 'flagged', resolved: true, authorIsViewer: false },
      { ...note, commentId: 'odd', resolved: 'yes', authorIsViewer: 1 },
    ] }] }));
    expect(await service.listNotes(projectId)).toEqual({ status: 'ok', versions: [{ versionId: v1.versionId, versionNumber: 1, notes: [
      { ...note, commentId: 'flagged', resolved: true, authorIsViewer: false },
      { ...note, commentId: 'odd' },
    ] }] });
  });

  it.each([
    ['published before the Set save', '2026-12-01', undefined, '2026-12-02', true],
    ['published after the Set save', '2026-12-03', undefined, '2026-12-02', false],
    ['unknown publish time but the note predated the save', undefined, '2026-12-01', '2026-12-02', true],
    ['invalid publish time and no note timestamp', 'invalid', undefined, '2026-12-02', false],
    ['unavailable Set modification time', '2026-12-01', undefined, undefined, false],
  ])('still seeks when %s', async (_case, publishedAt, createdAt, modifiedAt, shouldWarn) => {
    const seekAbleton = vi.fn(async () => ({ modifiedAtMs: modifiedAt ? Date.parse(modifiedAt) : null }));
    const { service, openExternal } = setup(async () => Response.json({
      versions: [{ ...v2, publishedAt: '2026-12-05' }, { ...v1, publishedAt, notes: [{ ...note, createdAt }] }],
    }), seekAbleton);
    const result = await service.execute(voiceAction);
    expect(result).toMatchObject({ status: 'seek_verified', target: 'ableton', note: { versionId: v1.versionId } });
    expect(result.warning).toBe(shouldWarn ? 'Set changed since this mix' : undefined);
    expect(formatNavigateToComment(result).startsWith('Set changed since this mix.')).toBe(shouldWarn);
    expect(seekAbleton).toHaveBeenCalledWith(projectId, 12, expect.any(Function));
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('does not act on ambiguity or an unauthorized or unavailable source', async () => {
    const { service, openExternal } = setup(vi.fn()
      .mockResolvedValueOnce(Response.json({ versions: [v1, { ...v2, notes: [{ ...note, commentId: 'note-b' }] }] }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ versions: [{ ...v1, notes: [] }] })));
    expect((await service.execute(voiceAction)).status).toBe('ambiguous');
    expect(await service.execute(voiceAction)).toEqual({ status: 'denied' });
    expect(await service.execute(voiceAction)).toEqual({ status: 'unavailable' });
    expect(await service.execute(voiceAction)).toEqual({ status: 'not_found' });
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('supports a selected note but rejects caller offsets and off-origin player URLs', async () => {
    const { service, openExternal } = setup(async () => Response.json({
      versions: [{ ...v1, playerUrl: 'https://other.test/project-link/v1-link' }],
    }));
    const select = { ...voiceAction, arguments: { projectId, commentId: note.commentId } };
    expect((await service.execute({ ...select, arguments: { ...select.arguments, timestampSeconds: 1 } })).status).toBe('denied');
    expect((await service.execute(select)).status).toBe('unavailable');
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('rejects in-flight note data after logout or account change', async () => {
    let respond!: (response: Response) => void;
    const { service, openExternal, changeSession } = setup(() => new Promise(resolve => { respond = resolve; }));
    const pending = service.execute(voiceAction);
    changeSession();
    respond(Response.json({ versions: [v1] }));
    expect((await pending).status).toBe('denied');
    expect(openExternal).not.toHaveBeenCalled();
  });
});
