import { Activity, AudioLines, Bot, FolderKanban, Link2, Settings } from 'lucide-react';
import { STUDIO_SECTIONS, studioSection } from '../lib/studioNavigation';
import { cn } from '../lib/utils';
import type { Page } from '../types';

const icons = { library: AudioLines, dashboard: FolderKanban, links: Link2, activity: Activity, copilot: Bot, settings: Settings };

export function Sidebar({ currentPage, onNavigate, pendingAssociations = 0 }: {
  currentPage: Page;
  onNavigate: (page: Page) => void;
  pendingAssociations?: number;
}) {
  const activeSection = studioSection(currentPage);
  return (
    <nav aria-label="Primary" className="flex w-44 shrink-0 flex-col border-r border-border-subtle bg-background px-3 py-5">
      <p className="mb-3 px-2.5 font-mono text-meta uppercase tracking-widest text-fg-quaternary">Workspace</p>
      <div className="space-y-1">
        {STUDIO_SECTIONS.map(({ id, label }) => {
          const active = id === activeSection.id;
          const Icon = icons[id];
          return (
            <button key={id} type="button" onClick={() => onNavigate(id)}
              aria-current={active ? 'page' : undefined}
              className={cn('control-focus flex h-9 w-full items-center gap-2.5 rounded-md border px-2.5 text-left text-sm font-medium transition-colors duration-fast',
                active ? 'border-primary/20 bg-primary/10 text-fg' : 'border-transparent text-fg-tertiary hover:bg-layer-2 hover:text-fg')}>
              <Icon size={16} strokeWidth={1.7} aria-hidden className={active ? 'text-primary' : undefined} />
              {label}
              {id === 'dashboard' && pendingAssociations > 0 && (
                <span className="ml-auto font-mono text-meta text-warning" title="Files awaiting review">{pendingAssociations > 99 ? '99+' : pendingAssociations}</span>
              )}
            </button>
          );
        })}
      </div>
      <div className="mt-auto flex items-center gap-2 border-t border-border-subtle px-2.5 pt-4 text-xs text-fg-quaternary">
        <span className="size-1.5 rounded-full bg-primary" aria-hidden />
        Desktop workspace
      </div>
    </nav>
  );
}
