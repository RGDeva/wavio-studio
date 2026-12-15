import type { ReviewNotesResult } from '../../electron/reviewNotes';
import { SectionHeader } from './ui/SectionHeader';

export function PublishedReviewNotes({ review }: { review: ReviewNotesResult | null }) {
  return (
    <section>
      <SectionHeader label="Published review notes" />
      {!review ? (
        <p className="text-meta text-muted-fg">Loading review notes…</p>
      ) : review.status !== 'ok' ? (
        <p className="text-meta text-muted-fg">Review notes are unavailable for this project.</p>
      ) : review.versions.length === 0 ? (
        <p className="text-meta text-muted-fg">No published versions to review yet.</p>
      ) : review.versions.map(version => (
        <section key={version.versionId} className="border-b border-border-subtle py-2" aria-label={`v${version.versionNumber} Review Notes`}>
          <h4 className="text-sm text-foreground/75">v{version.versionNumber} · Review Notes</h4>
          {version.notes.length === 0 ? (
            <p className="text-meta text-muted-fg">No review notes on this version.</p>
          ) : version.notes.map(note => (
            <div key={note.commentId} className="py-1">
              <p className="text-meta text-muted-fg">{note.author} · {Math.floor(note.timestampSeconds / 60)}:{String(Math.floor(note.timestampSeconds % 60)).padStart(2, '0')}</p>
              <p className="text-sm text-foreground/75">{note.text}</p>
            </div>
          ))}
        </section>
      ))}
    </section>
  );
}
