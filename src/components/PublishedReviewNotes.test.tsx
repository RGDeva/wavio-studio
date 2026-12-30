import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { PublishedReviewNotes } from './PublishedReviewNotes';

it('announces loading and distinguishes missing access from a connection problem', () => {
  expect(renderToStaticMarkup(<PublishedReviewNotes review={null} />)).toContain('role="status"');
  const denied = renderToStaticMarkup(<PublishedReviewNotes review={{ status: 'denied' }} />);
  expect(denied).toContain('role="alert"');
  expect(denied).toContain('account');
  const unavailable = renderToStaticMarkup(<PublishedReviewNotes review={{ status: 'unavailable' }} />);
  expect(unavailable).toContain('connection');
  expect(unavailable).not.toContain('No published versions');
});

it('keeps Maya’s note under v1 when the newly published v2 appears first', () => {
  const v1 = {
    versionId: 'published-v1',
    versionNumber: 1,
    notes: [{ commentId: 'maya-vocal', author: 'Maya', text: 'Bring the vocal up at 0:12', timestampSeconds: 12 }],
  };
  const v2 = { versionId: 'published-v2', versionNumber: 2, notes: [] };
  const before = renderToStaticMarkup(<PublishedReviewNotes review={{ status: 'ok', versions: [v1] }} />);
  const after = renderToStaticMarkup(<PublishedReviewNotes review={{ status: 'ok', versions: [v2, v1] }} />);
  expect(before.split('aria-label="v1 Review Notes"')[1]).toContain('Bring the vocal up at 0:12');
  const [newSection, oldSection] = after.split('aria-label="v2 Review Notes"')[1].split('aria-label="v1 Review Notes"');
  expect(newSection).toContain('No review notes on this version.');
  expect(newSection).not.toContain('Bring the vocal up');
  expect(oldSection).toContain('Maya · 0:12');
  expect(oldSection).toContain('Bring the vocal up at 0:12');
});
