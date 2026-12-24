import { X } from 'lucide-react';

/**
 * The single quiet suggestion line under the Wavi Agent input. Shared by the
 * Sample Scout hint and proactive watcher hints so they look identical. Clicking
 * the text only fills the input; nothing runs until the producer submits.
 */
export function AgentSuggestionLine({ text, command, title, dismissLabel, onFill, onDismiss }: {
  text: string; command: string; title?: string; dismissLabel: string; onFill: () => void; onDismiss: () => void;
}) {
  return (
    <div className="mt-1 flex items-center gap-1 text-xs text-muted-foreground">
      <button type="button" className="cursor-pointer truncate text-left hover:text-foreground" title={title ?? `Fill in “${command}”`}
        onClick={onFill}>
        {text}
      </button>
      <button type="button" aria-label={dismissLabel} className="cursor-pointer shrink-0 rounded p-0.5 hover:text-foreground"
        onClick={onDismiss}>
        <X size={12} />
      </button>
    </div>
  );
}
