import { Pause, Play } from 'lucide-react';
import { IconButton } from './ui/IconButton';

export function LibraryTransport({ fileName, playing, canPlay, onToggle }: {
  fileName: string;
  playing: boolean;
  canPlay: boolean;
  onToggle: () => void;
}) {
  return (
    <div role="group" aria-label="Library playback" className="sticky top-0 z-10 flex items-center gap-2 border-b border-border-subtle bg-surface px-6 py-1.5">
      <IconButton label={playing ? 'Pause playback' : 'Resume playback'} disabled={!playing && !canPlay} onClick={onToggle}>
        {playing ? <Pause /> : <Play />}
      </IconButton>
      <span className="shrink-0 text-meta text-fg-tertiary">Now playing</span>
      <span className="truncate text-sm text-fg">{fileName}</span>
    </div>
  );
}
