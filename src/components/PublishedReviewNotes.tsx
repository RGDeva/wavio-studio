import type { ReviewNotesResult } from '../../electron/reviewNotes';
import { SectionHeader } from './ui/SectionHeader';

export function PublishedReviewNotes({ review }: { review: ReviewNotesResult | null }) {
  return (
    <section className="min-w-0 [overflow-wrap:anywhere]">
      <SectionHeader label="Published review notes" />
      {!review ? (
        <p role="status" className="text-body text-fg-secondary">Loading review notes…</p>
      ) : review.status !== 'ok' ? (
        <p role="alert" className="text-body text-warning">
          {review.status === 'denied' ? 'Sign in with an account that can review this project.'
            : review.status === 'not_found' ? 'Project not found. Check the shared project.'
            : 'Review notes unavailable. Check your connection and reopen the project.'}
        </p>
      ) : review.versions.length === 0 ? (
        <p role="status" className="text-body text-fg-secondary">Publish a version to collect review notes.</p>
      ) : review.versions.map(version => (
        <section key={version.versionId} className="border-b border-border-subtle py-2" aria-label={`v${version.versionNumber} Review Notes`}>
          <h4 className="text-title font-semibold text-fg">v{version.versionNumber} · Review Notes</h4>
          {version.notes.length === 0 ? (
            <p className="text-body text-fg-tertiary">No review notes on this version.</p>
          ) : version.notes.map(note => (
            <div key={note.commentId} className="py-1">
              <p className="text-body text-fg-tertiary">{note.author} · {Math.floor(note.timestampSeconds / 60)}:{String(Math.floor(note.timestampSeconds % 60)).padStart(2, '0')}</p>
              <p className="text-title text-fg">{note.text}</p>
            </div>
          ))}
        </section>
      ))}
    </section>
  );
}
