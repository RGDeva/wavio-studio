import { useState, useEffect, useRef, useCallback, lazy, Suspense } from 'react';
import { Sidebar } from './components/Sidebar';
import { isUiPreviewEnabled } from './dev/uiPreview/isPreviewEnabled';
import { TitleBar } from './components/TitleBar';
import { Dashboard } from './pages/Dashboard';
import { LibraryPage } from './pages/LibraryPage';
import { FoldersPage } from './pages/FoldersPage';
import { LinksPage } from './pages/LinksPage';
import { ActivityPage } from './pages/ActivityPage';
import { StudioSyncPage } from './pages/StudioSyncPage';
import { RemotePage } from './pages/RemotePage';
import { SettingsPage } from './pages/SettingsPage';
import { LoginPage } from './pages/LoginPage';
import { FileReviewPage } from './pages/FileReviewPage';
import { SearchPage } from './pages/SearchPage';
import { CopilotPage } from './pages/CopilotPage';
import { AbletonPage } from './pages/AbletonPage';
import { DiagnosticsPage } from './pages/DiagnosticsPage';
import { api } from './lib/api';
import { appendReviewNotices, createReviewAccountChangeTracker, createReviewNotificationTracker, type ReviewNotice } from './lib/reviewNotifications';
import { createReviewNotePollSchedule } from './lib/reviewNotePollSchedule';
import { studioSection } from './lib/studioNavigation';
import { cn } from './lib/utils';
import { ErrorBoundary } from './components/ErrorBoundary';
import { AgentComposer } from './components/AgentComposer';
import RestoreWindow from './components/RestoreWindow';
import type { Page, SyncProgress } from './types';

/** The fields of a project row the review-note poll reads. */
type PolledProject = { id: string; cloud_id?: string | null; project_name: string };

const UiPreview = import.meta.env.DEV ? lazy(() => import('./dev/uiPreview/UiPreview')) : null;

export default function App() {
  const [page, setPage] = useState<Page>('library');
  const section = studioSection(page);
  const [openProjectId, setOpenProjectId] = useState<string | null>(null);
  const [agentDraft, setAgentDraft] = useState<{ projectId: string; prompt: string } | null>(null);
  const navigate = (destination: Page) => {
    if (destination === 'dashboard') setOpenProjectId(null);
    setPage(destination);
  };
  // tri-state: null = loading, false = logged out, true = authed
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [syncProgresses, setSyncProgresses] = useState<Record<string, SyncProgress>>({});
  const [pendingAssociations, setPendingAssociations] = useState(0);
  const [restoreToken, setRestoreToken] = useState<string | null>(null);
  const [online, setOnline] = useState(typeof navigator !== 'undefined' ? navigator.onLine : true);
  const [reviewNotice, setReviewNotice] = useState<ReviewNotice | null>(null);
  const authChecked = useRef(false);

  useEffect(() => {
    const up = () => setOnline(true);
    const down = () => setOnline(false);
    window.addEventListener('online', up);
    window.addEventListener('offline', down);
    return () => { window.removeEventListener('online', up); window.removeEventListener('offline', down); };
  }, []);

  useEffect(() => {
    if (authChecked.current) return;
    authChecked.current = true;
    api.auth.getToken()
      .then((token) => setAuthed(!!token))
      .catch(() => {
        // IPC error ≠ logged out — keep loading state briefly then default to logged out
        setTimeout(() => setAuthed((prev) => prev === null ? false : prev), 500);
      });
  }, []);

  const [updateReady, setUpdateReady] = useState(false);

  useEffect(() => {
    const handleProgress = (progress: unknown) => {
      const p = progress as SyncProgress;
      setSyncProgresses((prev) => ({ ...prev, [p.itemId]: p }));
    };
    api.on('sync:progress', handleProgress);
    return () => api.off('sync:progress', handleProgress);
  }, []);

  // Deep-link auth: main process receives deep link, exchanges JWT for wv_ token,
  // then sends the wv_ token here to update UI state.
  useEffect(() => {
    const handleToken = (token: unknown) => {
      if (typeof token === 'string' && token.length > 0) {
        // Token is already stored encrypted in the main process.
        // setToken here is idempotent — keeps syncAgent reference consistent.
        api.auth.setToken(token).then(() => setAuthed(true));
      }
    };
    // When a previously valid token becomes invalid (revoked / expired),
    // main process pauses the sync agent and signals the renderer.
    const handleAuthError = () => {
      setAuthed(false); // drop to login screen
    };
    api.on('auth:token-received', handleToken);
    api.on('auth:error', handleAuthError);
    return () => {
      api.off('auth:token-received', handleToken);
      api.off('auth:error', handleAuthError);
    };
  }, []);

  // Deep-link project open: wavi://open-project?share=<token>
  useEffect(() => {
    const consumeLink = () => { void api.project.takeOpenLink().then(token => { if (token) setRestoreToken(token); }); };
    api.project.onOpenLink(consumeLink);
    consumeLink();
  }, []);

  // Auto-updater: notify when update is downloaded and ready to install
  useEffect(() => {
    const handleUpdate = () => setUpdateReady(true);
    api.on('update:ready', handleUpdate);
    return () => api.off('update:ready', handleUpdate);
  }, []);

  // Poll pending association count every 60s
  const refreshPendingCount = useCallback(async () => {
    try {
      const items = await api.association.getPending();
      setPendingAssociations(Array.isArray(items) ? items.length : 0);
    } catch { /* non-fatal */ }
  }, []);

  useEffect(() => {
    if (authed) {
      refreshPendingCount();
      const interval = setInterval(refreshPendingCount, 60_000);
      return () => clearInterval(interval);
    }
  }, [authed, refreshPendingCount]);

  useEffect(() => {
    if (!authed) return;
    let generation = 0;
    let disposed = false;
    let track = createReviewNotificationTracker();
    const accountChanged = createReviewAccountChangeTracker();
    const pollSchedule = createReviewNotePollSchedule<PolledProject>({
      // Read each pass so a newly linked project is picked up without a restart.
      listProjects: async () => (await api.projects.getAll()).filter(project => !!project.cloud_id),
      idOf: project => project.id,
      isOnline: () => navigator.onLine,
      // This effect only lives while signed in; sign out disposes it.
      isSignedIn: () => !disposed,
      poll: async (project) => {
        const current = generation;
        const result = await api.review.listNotes(project.id).catch(() => null);
        if (disposed || current !== generation) return 'ignored';
        // not_found is a real answer (nothing published), not a fault worth backing off for.
        if (result?.status === 'not_found') return 'answered';
        if (result?.status !== 'ok' || !project.cloud_id) return 'failed';
        const notes = result.versions.flatMap(version => version.notes.map(note => ({ note, version })));
        const added = track(project.cloud_id, notes.map(({ note }) => note.commentId));
        const notices: string[] = [];
        for (const { note, version } of notes) {
          if (added.delete(note.commentId)) notices.push(`${note.author} left a review note on ${project.project_name} v${version.versionNumber}.`);
        }
        if (notices.length) setReviewNotice(pending => appendReviewNotices(pending, notices));
        return 'answered';
      },
    });
    const reset = () => {
      generation++;
      pollSchedule.reset();
      track = createReviewNotificationTracker();
      setReviewNotice(null);
    };
    const handleAccount = (data: unknown) => {
      const { accountId } = data as { accountId: string | null };
      if (accountChanged(accountId)) reset();
    };
    const refresh = () => pollSchedule.focus();
    reset();
    pollSchedule.start();
    window.addEventListener('focus', refresh);
    api.on('auth:account', handleAccount);
    return () => {
      disposed = true;
      pollSchedule.stop();
      window.removeEventListener('focus', refresh);
      api.off('auth:account', handleAccount);
    };
  }, [authed]);

  // Dev-only visual preview harness — opt-in via ?ui-preview on a dev build.
  if (import.meta.env.DEV && UiPreview && isUiPreviewEnabled({ dev: true }, window.location.search)) {
    return <Suspense fallback={null}><UiPreview /></Suspense>;
  }

  // Show nothing while auth state is loading (prevents flash-of-login)
  if (authed === null) {
    return (
      <div className="flex items-center justify-center h-screen bg-background">
        <div className="w-5 h-5 border-2 border-hairline-focus border-t-primary rounded-full animate-spin" />
      </div>
    );
  }

  if (authed === false) {
    return <>
      <LoginPage onLogin={() => setAuthed(true)} />
      {restoreToken && <RestoreWindow token={restoreToken} onClose={() => setRestoreToken(null)} />}
    </>;
  }

  return (
    <div className="flex flex-col h-screen bg-background overflow-hidden">
      <TitleBar />
      {reviewNotice && (
        <div role="status" className="flex items-center justify-between gap-2 border-b border-border-subtle bg-layer-2 px-4 py-2 text-sm text-fg-secondary">
          <span>{reviewNotice.count === 1 ? reviewNotice.first : `${reviewNotice.count} new review notes.`}</span>
          <button type="button" className="text-primary underline" onClick={() => setReviewNotice(null)}>Dismiss</button>
        </div>
      )}
      {!online && (
        <div role="status" className="flex items-center gap-2 px-4 py-1.5 bg-warning/10 border-b border-warning/20 text-xs text-warning">
          <span className="w-1.5 h-1.5 rounded-full bg-warning" />
          You are offline — changes will sync when the connection returns.
        </div>
      )}
      {updateReady && (
        <div className="flex items-center justify-between px-4 py-1.5 bg-primary/10 border-b border-primary/20 text-xs text-primary">
          <span>A new version of Wavi Studio is ready to install.</span>
          <button
            className="underline hover:text-primary transition-colors"
            onClick={() => (window as any).waviAPI?.app?.relaunch?.()}
          >
            Restart to update
          </button>
        </div>
      )}
      <div className="flex flex-1 overflow-hidden">
        <Sidebar currentPage={page} onNavigate={navigate} pendingAssociations={pendingAssociations} />
        <main className="relative flex min-w-0 flex-1 flex-col overflow-hidden bg-surface">
          {restoreToken && (
            <RestoreWindow token={restoreToken} onClose={() => setRestoreToken(null)} />
          )}
          {section.pages.length > 1 && (
            <nav aria-label={`${section.label} sections`} className="flex shrink-0 items-center gap-5 overflow-x-auto border-b border-border-subtle bg-surface px-5">
              {section.pages.map(item => (
                <button key={item.id} type="button" aria-current={page === item.id ? 'page' : undefined}
                  onClick={() => navigate(item.id)}
                  className={cn('h-10 shrink-0 border-b-2 px-0.5 text-xs font-medium focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
                    page === item.id ? 'border-primary text-fg' : 'border-transparent text-fg-tertiary hover:text-fg')}>
                  {item.label}
                </button>
              ))}
            </nav>
          )}
          <div className="relative min-h-0 flex-1 overflow-hidden">
          <div className={page === 'dashboard' ? 'h-full' : 'hidden'}><ErrorBoundary fallbackLabel="Projects error"><Dashboard syncProgresses={syncProgresses} visible={page === 'dashboard'} onNavigate={setPage}
            openProjectId={openProjectId} onProjectChange={setOpenProjectId} onAskAgent={(projectId, prompt) => {
              setAgentDraft({ projectId, prompt });
              setPage('copilot');
            }} /></ErrorBoundary></div>
          <div className={page === 'library' ? 'h-full' : 'hidden'}><ErrorBoundary fallbackLabel="Library error"><LibraryPage visible={page === 'library'} onNavigate={setPage} onOpenProject={projectId => { setOpenProjectId(projectId); setPage('dashboard'); }} /></ErrorBoundary></div>
          <div className={page === 'links' ? 'h-full' : 'hidden'}><ErrorBoundary fallbackLabel="Links error"><LinksPage visible={page === 'links'} /></ErrorBoundary></div>
          <div className={page === 'folders' ? 'h-full' : 'hidden'}><ErrorBoundary fallbackLabel="Folders error"><FoldersPage visible={page === 'folders'} /></ErrorBoundary></div>
          <div className={page === 'studio' ? 'h-full' : 'hidden'}><ErrorBoundary fallbackLabel="Studio Sync error"><StudioSyncPage syncProgresses={syncProgresses} visible={page === 'studio'} /></ErrorBoundary></div>
          <div className={page === 'review' ? 'h-full' : 'hidden'}><ErrorBoundary fallbackLabel="File Review error"><FileReviewPage visible={page === 'review'} onPendingCountChange={setPendingAssociations} /></ErrorBoundary></div>
          {page === 'remote' && <RemotePage />}
          <div className={page === 'activity' ? 'h-full' : 'hidden'}><ErrorBoundary fallbackLabel="Activity error"><ActivityPage visible={page === 'activity'} /></ErrorBoundary></div>
          <div className={page === 'settings' ? 'h-full' : 'hidden'}><ErrorBoundary fallbackLabel="Settings error"><SettingsPage onLogout={() => setAuthed(false)} visible={page === 'settings'} /></ErrorBoundary></div>
          <div className={page === 'search' ? 'h-full' : 'hidden'}><ErrorBoundary fallbackLabel="Search error"><SearchPage visible={page === 'search'} /></ErrorBoundary></div>
          <div className={page === 'copilot' ? 'h-full' : 'hidden'}><ErrorBoundary fallbackLabel="Agent error"><CopilotPage visible={page === 'copilot'} draft={agentDraft} /></ErrorBoundary></div>
          <div className={page === 'ableton' ? 'h-full' : 'hidden'}><ErrorBoundary fallbackLabel="DAW Sync error"><AbletonPage visible={page === 'ableton'} /></ErrorBoundary></div>
          <div className={page === 'diagnostics' ? 'h-full' : 'hidden'}><ErrorBoundary fallbackLabel="Diagnostics error"><DiagnosticsPage visible={page === 'diagnostics'} /></ErrorBoundary></div>
          </div>
        </main>
      </div>
      <AgentComposer />
    </div>
  );
}
