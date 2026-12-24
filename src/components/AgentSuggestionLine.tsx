import { useState } from 'react';
import { X } from 'lucide-react';

/**
 * The single quiet suggestion line under the Wavi Agent input. Shared by the
 * Sample Scout hint and proactive watcher hints so they look identical. Clicking
 * the text only fills the input; nothing runs until the producer submits.
 *
 * A measured bounce hint is longer than the plain one. It stays on one line and
 * truncates, so its arrival never pushes the composer down; when the text is cut,
 * the tooltip carries it in full.
 */
export function AgentSuggestionLine({ text, command, title, dismissLabel, onFill, onDismiss }: {
  text: string; command: string; title?: string; dismissLabel: string; onFill: () => void; onDismiss: () => void;
}) {
  const [cut, setCut] = useState(false);
  const base = title ?? `Fill in “${command}”`;
  const measure = (element: HTMLElement) => setCut(element.scrollWidth > element.clientWidth);
  return (
    <div className="mt-1 flex items-center gap-1 text-xs text-muted-foreground">
      <button type="button" className="min-w-0 cursor-pointer truncate text-left hover:text-foreground" title={cut ? `${text}\n${base}` : base}
        onMouseEnter={event => measure(event.currentTarget)} onFocus={event => measure(event.currentTarget)}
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
