import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { api, LinkListItem } from '../lib/api';
import {
  X, FolderOpen, Music, FileText, Image, Archive, File, Play, Pause,
  Package, AlertTriangle, CheckCircle2, Zap, Sparkles,
  ExternalLink, RefreshCw, ChevronDown, ChevronRight, Copy, Link2, Puzzle, ArrowRight,
} from 'lucide-react';
import type { Project, Page } from '../types';
import { formatBytes } from '../lib/utils';
import { DawLogo } from './DawLogo';
import { SyncStatusBadge } from './SyncStatusBadge';
import {
  DetailFile, ROLE_LABELS, groupFilesByRole, pickLatestBounce, expiryToIso, pickShareAsset, ROLE_ORDER,
  buildBounceMediaUrl, listComparisonBounces, deriveProjectSummary, formatFileSize, deriveNextAction, projectStudioFacts,
} from '../lib/projectDetailView';
import { linkDisplayName } from '../lib/linksView';
import { deriveLinkState, linkGroupForState, LINK_STATE_PRESENTATION, type LinkResult } from '../lib/projectLinks';
import { createProjectLinkClient } from '../lib/projectLinkClientFactory';
import { StatusBadge } from './ui/StatusBadge';
import { Button } from './ui/Button';
import { Input } from './ui/Input';
import { IconButton } from './ui/IconButton';
import { WaveformPreview } from './ui/Waveform';
import { Tabs } from './ui/Tabs';
import { CollaboratorsPanel, CollaboratorActivityFeed, ContributionsList } from './CollaboratorsPanel';
import { lineageCaption } from '../lib/collaborationView';
import { resolveReturnAffordance, type AdoptionInfo } from '../lib/returnAffordance';
import type { SafeContribution } from '../lib/api';
import type { ReviewNotesResult } from '../../electron/reviewNotes';
import { Progress } from './ui/Progress';
import { SectionHeader } from './ui/SectionHeader';
import { PublishedReviewNotes } from './PublishedReviewNotes';
import { SavedSkillsPanel } from './SavedSkillsPanel';
import { LoudnessABPlayer } from './LoudnessABPlayer';
import { FileRow } from './ui/FileRow';
import { EmptyState } from './ui/EmptyState';
import { Skeleton } from './ui/Skeleton';
import { deriveCompatibilityRows, compatibilityHeadline, DawCapabilityReport } from '../lib/compatibilityView';
import {
  deriveHandoffRows, deriveAvailableLines, handoffHeadline, deriveHandoffProblems,
  dawDisplayName, type HandoffResult,
} from '../lib/handoffView';

/** Honest one-line explanation for a non-confirmed link mutation. */
function describeLinkResult(r: LinkResult): string {
  switch (r.kind) {
    case 'confirmed': return 'Project Link created and copied.';
    case 'offline': return "You appear to be offline — nothing was created on the server.";
    case 'unauthorized': return 'Not authorized — sign in again and retry.';
    case 'rejected': return `Server rejected the request: ${r.message}`;
    case 'retryable': return `Temporary server problem: ${r.message}. Try again shortly.`;
    case 'unsupported': return `Not supported yet: ${r.message}`;
    case 'malformed': return 'The server response could not be confirmed, so nothing was created.';
    case 'permanent': return r.message;
  }
}

const ROLE_ICONS: Record<string, React.FC<any>> = {
  project: FolderOpen, audio: Music, stem: Music, sample: Music, midi: FileText,
  artwork: Image, document: FileText, archive: Archive, missing: AlertTriangle, other: File,
};

const TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'files', label: 'Files' },
  { id: 'versions', label: 'Versions' },
  { id: 'collaborators', label: 'Collaborators' },
  { id: 'dependencies', label: 'Dependencies' },
  { id: 'compatibility', label: 'Compatibility' },
  { id: 'activity', label: 'Activity' },
];
type Tab = 'overview' | 'files' | 'versions' | 'collaborators' | 'dependencies' | 'compatibility' | 'activity';

interface ProjectDetailProps {
  project: Project;
  onClose: () => void;
  onNavigate?: (page: Page) => void;
  workspace?: boolean;
  onAskAgent?: (projectId: string, prompt: string) => void;
}

export function ProjectDetail({ project, onClose, onNavigate, workspace, onAskAgent }: ProjectDetailProps) {
  useEffect(() => {
    window.dispatchEvent(new CustomEvent('wavi:active-project', { detail: project.id }));
    return () => { window.dispatchEvent(new CustomEvent('wavi:active-project', { detail: '' })); };
  }, [project.id]);
  const [tab, setTab] = useState<Tab>('overview');
  const [agentInput, setAgentInput] = useState('');
  const [files, setFiles] = useState<DetailFile[]>([]);
  const [versions, setVersions] = useState<any[]>([]);
  const [sessionMetadata, setSessionMetadata] = useState<{ projectId: string; bpm: number | null; key: string | null } | null>(null);
  const [reviewNotes, setReviewNotes] = useState<{ projectId: string; result: ReviewNotesResult } | null>(null);
  // Multiplayer v1. Ownership is server-authoritative: it comes from the
  // roster's own `owner` row, never from a local guess. Until the roster
  // loads we assume NOT owner, so owner-only controls never flash on.
  const [isProjectOwner, setIsProjectOwner] = useState(false);
  // Session-scoped only — see the note in the Contributions section (P3-4-CL).
  const [contributions, setContributions] = useState<SafeContribution[]>([]);
  const [links, setLinks] = useState<LinkListItem[]>([]);
  const [activity, setActivity] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [sharingProject, setSharingProject] = useState(false);
  const [shareSelection, setShareSelection] = useState<{ projectId: string; excluded: string[] } | null>(null);
  const [savingShareSelection, setSavingShareSelection] = useState(false);
  const selectionReady = shareSelection?.projectId === project.id;
  const excludedFileIds = selectionReady ? shareSelection.excluded : [];
  const [prioritizing, setPrioritizing] = useState(false);
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set(ROLE_ORDER));
  const [showListenPanel, setShowListenPanel] = useState(false);
  const [listenBusy, setListenBusy] = useState(false);
  const [allowDownload, setAllowDownload] = useState(true);
  const [expiry, setExpiry] = useState<'never' | '24h' | '7d' | '30d'>('never');
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [playError, setPlayError] = useState(false);
  const [bounceProgress, setBounceProgress] = useState(0);
  const [comparisonProjectId, setComparisonProjectId] = useState<string | null>(null);
  const [compat, setCompat] = useState<DawCapabilityReport | null>(null);
  // Cross-DAW handoff. Null until the user asks for one: building it writes a
  // folder to disk, which is not something to do on merely opening a tab.
  const [handoffTarget, setHandoffTarget] = useState<string>('');
  const [handoff, setHandoff] = useState<HandoffResult | null>(null);
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [online, setOnline] = useState(typeof navigator === 'undefined' ? true : navigator.onLine);

  // One honest Project Link boundary for this view — typed results, session-scoped
  // server-confirmation tracking (invalidated on account switch inside the client).
  const linkClientRef = useRef(createProjectLinkClient());

  // Guards against stale async: a load() resolving after the user switched
  // projects must not paint the previous project's files (which would let the
  // media element load a bounce from the prior project).
  const loadedProjectRef = useRef<string>(project.id);

  // A handoff belongs to one project; showing the previous project's verdict
  // would be worse than showing none.
  useEffect(() => { setHandoff(null); setHandoffBusy(false); }, [project.id]);

  const buildHandoff = useCallback(async () => {
    if (handoffBusy) return;
    setHandoffBusy(true);
    try {
      const r = await api.daw.buildPortableHandoff({
        projectId: project.id,
        targetDawType: handoffTarget || null,
      });
      setHandoff(r as HandoffResult);
    } catch (e) {
      setHandoff({ ok: false, error: (e as Error)?.message ?? 'The handoff could not be prepared.' });
    } finally {
      setHandoffBusy(false);
    }
  }, [project.id, handoffTarget, handoffBusy]);

  const load = useCallback(async () => {
    const forProject = project.id;
    setLoading(true);
    try {
      const [f, v, l, a] = await Promise.all([
        api.files.getByProject(forProject),
        api.versions.getByProject(forProject).catch(() => []),
        api.links.getAll().catch(() => []),
        api.activity.getAll().catch(() => []),
      ]);
      if (loadedProjectRef.current !== forProject) return; // switched away mid-flight
      setFiles(f as unknown as DetailFile[]);
      setVersions(Array.isArray(v) ? v : []);
      setLinks((Array.isArray(l) ? l : []).filter((x: LinkListItem) => x.project_id === forProject));
      setActivity((Array.isArray(a) ? a : []).filter((x: any) => x.project_id === forProject).slice(0, 50));
    } catch { /* individual sections degrade */ }
    if (loadedProjectRef.current === forProject) setLoading(false);
  }, [project.id]);

  // On project switch: stop playback, clear the previous media source and
  // player state, then reload for the new project.
  useEffect(() => {
    loadedProjectRef.current = project.id;
    const el = audioRef.current;
    if (el) { el.pause(); el.removeAttribute('src'); el.load(); }
    setFiles([]);
    setVersions([]);
    setPlaying(false);
    setPlayError(false);
    setBounceProgress(0);
    setComparisonProjectId(null);
    setTab('overview');
    load();
  }, [project.id, load]);

  useEffect(() => {
    let active = true;
    api.projects.getSessionMetadata?.(project.id).then(metadata => {
      if (active) setSessionMetadata(metadata ? { projectId: project.id, ...metadata } : null);
    }).catch(() => { if (active) setSessionMetadata(null); });
    return () => { active = false; };
  }, [project.id, project.file_path, project.modified_at]);

  useEffect(() => {
    let active = true;
    setShareSelection(null);
    api.project.getShareExclusions(project.id).then(excluded => {
      if (active) setShareSelection({ projectId: project.id, excluded });
    }).catch(() => {
      if (active) setStatusMsg('Could not load the saved Project Link file selection.');
    });
    return () => { active = false; };
  }, [project.id]);

  useEffect(() => {
    if (tab !== 'versions') return;
    const projectId = project.id;
    let active = true;
    let request = 0;
    const refresh = async () => {
      const current = ++request;
      const result = await api.review.listNotes(projectId).catch(() => ({ status: 'unavailable' } as const));
      if (active && current === request) setReviewNotes({ projectId, result });
    };
    const accountChanged = () => { setReviewNotes(null); void refresh(); };
    const versionPublished = (event: unknown) => {
      const update = event as { type?: string; projectId?: string } | null;
      if (update?.type === 'version_created' && update.projectId === projectId) void refresh();
    };
    void refresh();
    window.addEventListener('focus', refresh);
    api.on('auth:account', accountChanged);
    api.on('watcher:event', versionPublished);
    return () => {
      active = false;
      window.removeEventListener('focus', refresh);
      api.off('auth:account', accountChanged);
      api.off('watcher:event', versionPublished);
      setReviewNotes(null);
    };
  }, [project.id, tab]);

  const projectReview = reviewNotes?.projectId === project.id ? reviewNotes.result : null;

  const updateShareSelection = async (fileId: string, excluded: boolean) => {
    const forProject = project.id;
    setSavingShareSelection(true);
    setStatusMsg(null);
    try {
      const saved = await api.project.setShareExclusion(forProject, fileId, excluded);
      if (loadedProjectRef.current === forProject) setShareSelection({ projectId: forProject, excluded: saved });
    } catch {
      if (loadedProjectRef.current === forProject) setStatusMsg('Could not save the Project Link file selection.');
    } finally {
      setSavingShareSelection(false);
    }
  };

  useEffect(() => {
    let active = true;
    let request = 0;
    const refresh = (progress: unknown) => {
      const p = progress as { projectId?: string; type?: string; status?: string };
      if (p?.projectId !== project.id || (p.type !== 'version_created' && (p.type !== 'file' || p.status !== 'completed'))) return;
      const current = ++request;
      api.versions.getByProject(project.id).then((rows) => {
        if (active && current === request && Array.isArray(rows)) setVersions(rows);
      }).catch(() => {});
    };
    api.on('sync:progress', refresh);
    api.on('watcher:event', refresh);
    return () => { active = false; api.off('sync:progress', refresh); api.off('watcher:event', refresh); };
  }, [project.id]);

  // DAW compatibility report for this project (stale-async guarded by project id).
  useEffect(() => {
    let active = true;
    setCompat(null);
    api.daw.getCapabilities({ dawType: project.daw_type, filePath: project.file_path })
      .then((r) => { if (active) setCompat(r); })
      .catch(() => { if (active) setCompat(null); });
    return () => { active = false; };
  }, [project.id, project.daw_type, project.file_path]);

  // Track connectivity so link states flip to/from `offline` honestly.
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off); };
  }, []);

  const projectRoot = project.file_path ? project.file_path.split(/[/\\]/).slice(0, -1).join('/') + '/' : '';
  const groups = useMemo(() => groupFilesByRole(files, projectRoot), [files, projectRoot]);
  const summary = useMemo(() => deriveProjectSummary(files, projectRoot), [files, projectRoot]);
  const bounce = useMemo(() => pickLatestBounce(files, projectRoot), [files, projectRoot]);
  // Opaque, id-only media URL — never a raw filesystem path. null → no playable
  // bounce, so we never hand the <audio> element an empty or file:// src.
  const bounceMediaUrl = useMemo(() => buildBounceMediaUrl(project.id, bounce), [project.id, bounce]);
  const comparisonBounces = useMemo(() => listComparisonBounces(project.id, files, versions, projectRoot), [project.id, files, versions, projectRoot]);
  const comparisonOpen = comparisonBounces.length >= 2 && comparisonProjectId === project.id;
  const missingFiles = useMemo(() => files.filter((f) => f.local_status === 'missing'), [files]);

  // Reconcile the displayed links to THIS project with an honest per-record state.
  // `links` is already project-scoped in load() (no cross-project leakage); here we
  // add the derived state so nothing offline/legacy is shown as server-confirmed.
  const linkViews = useMemo(() => {
    const client = linkClientRef.current;
    return links
      .filter((l) => l.project_id === project.id) // defense-in-depth against stale
      .map((l) => {
        const state = deriveLinkState(l as any, { online, confirmedThisSession: client.confirmedIds() });
        return { record: l, state, group: linkGroupForState(state) };
      });
  }, [links, project.id, online]);
  const activeLinks = useMemo(() => linkViews.filter((v) => v.group === 'active'), [linkViews]);

  const togglePlay = () => {
    const el = audioRef.current;
    if (!el) return;
    setComparisonProjectId(null);
    if (playing) { el.pause(); setPlaying(false); }
    else { el.play().then(() => setPlaying(true)).catch(() => setPlayError(true)); }
  };

  const handleOpenInDaw = () => { if (project.file_path) api.shell.openPath(project.file_path); };
  const handleRevealFolder = () => { if (project.file_path) api.shell.revealInFinder(project.file_path); };

  const handlePrioritize = async () => {
    setPrioritizing(true);
    setStatusMsg(null);
    try {
      let result = await api.sync.prioritizeProject(project.id);
      if (result.needsConfirmation) {
        const ok = window.confirm(
          `Retry ${result.retryCount} failed uploads for “${project.project_name}”?\n\nThis may use significant network bandwidth.`,
        );
        if (!ok) return;
        result = await api.sync.prioritizeProject(project.id, { force: true });
      }
      if (!result.needsConfirmation) {
        if (result.bumped + result.requeued === 0) {
          if (result.skippedMissing > 0) setStatusMsg('Local files are missing on disk — nothing to retry.');
          else if (result.blockedPermanent > 0) setStatusMsg('Uploads are blocked by permission or not-found errors — see Activity.');
          else setStatusMsg('Nothing is queued for this project.');
        } else {
          setStatusMsg('Project moved to the front of the sync queue.');
        }
      }
    } catch (e) {
      setStatusMsg(`Error: ${(e as Error)?.message ?? 'unknown'}`);
    } finally { setPrioritizing(false); }
  };

  // ── Return step: publish this checkout's changes back as a CHILD version ──
  // Only meaningful for a project adopted from a Project Link. For an ordinary
  // local project the affordance is hidden entirely rather than disabled.
  const [adoption, setAdoption] = useState<(AdoptionInfo & { cloudId?: string | null; syncedFileCount?: number }) | null>(null);
  const [publishingBack, setPublishingBack] = useState(false);

  useEffect(() => {
    let live = true;
    api.projects.getAdoptionInfo(project.id)
      .then((info) => { if (live) setAdoption(info ?? null); })
      .catch(() => { if (live) setAdoption(null); });
    return () => { live = false; };
  }, [project.id]);

  const returnAffordance = useMemo(() => resolveReturnAffordance(adoption, {
    cloudId: adoption?.cloudId ?? project.cloud_id ?? null,
    syncedFileCount: adoption?.syncedFileCount ?? 0,
  }), [adoption, project.cloud_id]);

  const handlePublishBack = async () => {
    if (!returnAffordance.show || !returnAffordance.enabled) return;
    setPublishingBack(true);
    setStatusMsg(null);
    try {
      const r = await api.multiplayer.publishContribution({
        localProjectId: project.id,
        parentVersionId: returnAffordance.parentVersionId,
      });
      if (!r?.ok) setStatusMsg(`Could not publish changes: ${r?.error ?? r?.reason ?? 'unknown'}`);
      else if (r.alreadySubmitted) setStatusMsg('These changes were already sent — the original is unchanged.');
      else setStatusMsg('Changes sent back as a new version. The version you received is unchanged.');
    } catch (e: any) {
      setStatusMsg(`Could not publish changes: ${e?.message ?? 'unknown'}`);
    }
    setPublishingBack(false);
  };

  const handlePublish = async () => {
    setPublishing(true);
    setStatusMsg(null);
    try {
      const r = await api.project.publishVersion({ localProjectId: project.id });
      if (r.error) setStatusMsg(`Error: ${r.error}`);
      else if (r.skipped) setStatusMsg(`Already up to date (v${r.versionNumber})`);
      else { setStatusMsg(`Published v${r.versionNumber} — ${r.fileCount} files`); await load(); }
    } catch (e: any) { setStatusMsg(`Error: ${e?.message ?? 'unknown'}`); }
    setPublishing(false);
  };

  const handleShareProject = async () => {
    setSharingProject(true);
    setStatusMsg(null);
    try {
      // Typed result via the honest client: nothing is announced as created unless
      // the server confirmed it. Offline → `offline`, never a false "created".
      const result = await linkClientRef.current.create({
        projectId: project.id,
        cloudProjectId: project.cloud_id ?? undefined,
        excludedFileIds,
        allowDownload: true,
      });
      if (result.kind === 'confirmed') {
        if (result.url) await navigator.clipboard.writeText(result.url);
        setStatusMsg('Project Link created and copied.');
        await load();
      } else {
        setStatusMsg(describeLinkResult(result));
      }
    } catch (e: any) { setStatusMsg(`Error: ${e?.message ?? 'unknown'}`); }
    setSharingProject(false);
  };

  const handleCreateListenLink = async () => {
    setListenBusy(true);
    setStatusMsg(null);
    try {
      const best = pickShareAsset(files);
      if (!best) { setStatusMsg('No synced audio yet — wait for the upload to complete.'); return; }
      const assetId = (best.cloud_asset_id ?? null) as string | null;
      if (!assetId) { setStatusMsg('Audio not yet registered with Wavi. Sync the project first.'); return; }
      const result = await api.share.createLink({ assetId, projectId: project.id, allowDownload, expiresAt: expiryToIso(expiry) });
      if (result.error) setStatusMsg(`Error: ${result.error}`);
      else if (result.shareUrl) {
        await navigator.clipboard.writeText(result.shareUrl);
        setStatusMsg('Listen Link created and copied.');
        setShowListenPanel(false);
        await load();
      }
    } catch (e: any) { setStatusMsg(`Error: ${e?.message ?? 'unknown'}`); }
    finally { setListenBusy(false); }
  };

  const cloudReady = !!project.cloud_id && project.sync_status === 'synced';
  const facts = useMemo(() => projectStudioFacts(files, versions, sessionMetadata?.projectId === project.id ? sessionMetadata : null, projectRoot),
    [files, versions, sessionMetadata, project.id, projectRoot]);
  const [invalidArtwork, setInvalidArtwork] = useState<string | null>(null);
  const artworkUrl = facts.artwork?.cloud_url?.startsWith('https://') ? facts.artwork.cloud_url : null;

  // Honest next recommended action (uses only present data).
  const nextAction = useMemo(() => loading ? null : deriveNextAction({
    missingCount: missingFiles.length,
    cloudReady,
    versionCount: versions.length,
    activeLinkCount: activeLinks.length,
  }), [loading, missingFiles.length, cloudReady, versions.length, activeLinks.length]);

  const relOf = (f: DetailFile) => f.file_path.startsWith(projectRoot)
    ? f.file_path.slice(projectRoot.length).replace(/^[/\\]/, '') : f.file_name;

  const lastUpdated = project.modified_at ? new Date(project.modified_at).toLocaleDateString() : null;

  const player = bounce && (
    <div className="flex items-center gap-3 bg-surface-2 border border-border rounded-lg px-3 py-2">
      <button type="button" onClick={togglePlay} disabled={playError || !bounceMediaUrl} aria-label={playing ? 'Pause' : 'Play'}
        className="w-8 h-8 rounded-full bg-primary hover:bg-primary/90 disabled:opacity-30 text-primary-foreground flex items-center justify-center flex-shrink-0 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        {playing ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5 ml-0.5" />}
      </button>
      <div className="flex-1 min-w-0">
        <p className="text-xs text-foreground/80 truncate">{bounce.file_name}</p>
        <p className="text-meta text-muted-fg">
          {!bounceMediaUrl ? 'Bounce unavailable — file is missing on disk.'
            : playError ? "Couldn't play this file — use Open instead."
            : 'Latest bounce'}
        </p>
      </div>
      {bounceMediaUrl && !playError && bounce.file_size <= 16 * 1024 * 1024 && (
        <div className="w-2/5"><WaveformPreview key={bounceMediaUrl} source={bounceMediaUrl} progress={bounceProgress} eager /></div>
      )}
      {/* Opaque protocol URL only; never file://. Element omitted (no src="") when unplayable. */}
      {bounceMediaUrl && (
        <audio ref={audioRef} src={bounceMediaUrl} onEnded={() => setPlaying(false)} onError={() => setPlayError(true)}
          onTimeUpdate={event => {
            const { currentTime, duration } = event.currentTarget;
            setBounceProgress(Number.isFinite(duration) && duration ? currentTime / duration : 0);
          }} />
      )}
    </div>
  );

  return (
    <div className={workspace ? 'flex h-full' : 'fixed inset-0 z-50 flex justify-end bg-overlay/60'} onClick={workspace ? undefined : onClose}>
      <div className={workspace ? 'flex h-full min-w-0 flex-1 flex-col bg-surface' : 'flex h-full w-[560px] max-w-full flex-col border-l border-border bg-surface shadow-lg'} onClick={(e) => e.stopPropagation()}>

        <div className="flex shrink-0 items-start gap-4 border-b border-border-subtle px-5 py-5">
          <div className="flex size-20 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border bg-surface-2">
            {artworkUrl && invalidArtwork !== artworkUrl ? (
              <img src={artworkUrl} alt="Project artwork" className="size-full object-cover" onError={() => setInvalidArtwork(artworkUrl)} />
            ) : facts.artwork ? (
              <IconButton label="Reveal project artwork" onClick={() => void api.shell.revealInFinder(facts.artwork!.file_path)}><Image /></IconButton>
            ) : (
              <Music size={25} className="text-primary/75" role="img" aria-label="No indexed project artwork" />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="truncate text-2xl font-semibold tracking-tight text-fg">{project.project_name}</h1>
              <SyncStatusBadge status={project.sync_status} />
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-fg-tertiary">
              <span className="flex items-center gap-1.5"><DawLogo daw={project.daw_type ?? 'Unknown'} size={17} />{project.daw_type ?? 'Unknown DAW'}</span>
              <span>Tempo <b className="font-mono font-medium text-fg">{facts.bpm ? `${facts.bpm} BPM` : 'Unknown'}</b>{facts.bpmEstimated && ' (est.)'}</span>
              <span>Key <b className="font-mono font-medium text-fg">{facts.key ?? 'Unknown'}</b>{facts.keyEstimated && ' (est.)'}</span>
              <span>Latest synced <b className="font-mono font-medium text-fg">{facts.syncedVersion ?? (project.last_synced_at ? new Date(project.last_synced_at).toLocaleDateString() : 'Not synced yet')}</b></span>
              {lastUpdated && <span>Modified {lastUpdated}</span>}
            </div>
          </div>
          <IconButton label={workspace ? 'Back to projects' : 'Close project'} onClick={onClose}><X /></IconButton>
        </div>

        {/* Primary + secondary actions */}
        <div className="px-5 py-3 border-b border-border-subtle space-y-2.5">
          <div className="flex items-center gap-2 flex-wrap">
            <Button variant="primary" onClick={handleOpenInDaw} disabled={!project.file_path || project.sync_status === 'missing'}
              title={project.file_path ? 'Open the project in its DAW' : 'No local project file on this device to open'}>
              <ExternalLink /> Open in DAW
            </Button>
            <Button variant="secondary" onClick={handlePrioritize} loading={prioritizing}
              disabled={!(project.sync_status === 'pending' || project.sync_status === 'failed')}
              title="Move this project to the front of the sync queue">
              {!prioritizing && <Zap />} Sync Changes
            </Button>
            <Button variant="secondary" onClick={handlePublish} loading={publishing} disabled={!cloudReady}
              title={cloudReady ? 'Create an immutable version of this project' : 'Available once the project is synced'}>
              {!publishing && <RefreshCw />} Publish Version
            </Button>
            {returnAffordance.show && (
              <Button
                variant="secondary"
                onClick={handlePublishBack}
                loading={publishingBack}
                disabled={!returnAffordance.enabled}
                title={returnAffordance.blockedReason ?? 'Send your changes back as a new version of the original project'}
              >
                {!publishingBack && <ArrowRight />} {returnAffordance.label}
              </Button>
            )}
            <Button variant="secondary" onClick={handleShareProject} loading={sharingProject} disabled={!cloudReady || loading || !selectionReady || savingShareSelection}
              title={cloudReady ? 'Share a version with the selected files' : 'Available once the project is synced'}>
              {!sharingProject && <Package />} Share Project
            </Button>
          </div>
          {onAskAgent ? (
            <form className="flex max-w-xl items-center gap-2" onSubmit={event => { event.preventDefault(); onAskAgent(project.id, agentInput.trim()); }}>
              <Input aria-label="Ask about this project" placeholder="Ask the Wavi Agent about this project…" value={agentInput}
                onChange={event => setAgentInput(event.target.value)} className="flex-1" />
              <Button type="submit" variant="outline"><Sparkles /> Open Agent</Button>
            </form>
          ) : onNavigate && <Button variant="ghost" size="compact" onClick={() => onNavigate('copilot')}><Sparkles /> Agent</Button>}
          <details className="text-xs text-foreground/70">
            <summary className="cursor-pointer">Project Link files{selectionReady ? ` · ${excludedFileIds.length} excluded` : ''}</summary>
            <p className="my-2">Uncheck files to keep them out of the new Project Link. This does not change existing links.</p>
            <div className="max-h-36 overflow-y-auto space-y-1">
              {files.filter(file => file.role !== 'project').map(file => (
                <label key={file.id} className="flex gap-2 items-center" title={file.file_path}>
                  <input type="checkbox" checked={!excludedFileIds.includes(file.id)}
                    disabled={sharingProject || !selectionReady || savingShareSelection}
                    onChange={event => void updateShareSelection(file.id, !event.target.checked)} />
                  {file.file_name}
                </label>
              ))}
            </div>
          </details>
          <div className="flex items-center gap-2 flex-wrap">
            <Button variant="ghost" size="compact" onClick={() => setShowListenPanel((v) => !v)} disabled={!cloudReady}
              title={cloudReady ? 'Share a playable Listen Link' : 'Available once the project is synced'}>
              <Link2 /> Copy Listen Link
            </Button>
            <Button variant="ghost" size="compact" onClick={handleRevealFolder} disabled={!project.file_path} title="Reveal the project folder in Finder">
              <FolderOpen /> Reveal Folder
            </Button>
          </div>

          {showListenPanel && (
            <div className="bg-surface-2 border border-border rounded-lg p-3 space-y-2">
              <label className="flex items-center justify-between text-xs text-foreground/70">
                Allow download
                <input type="checkbox" checked={allowDownload} onChange={(e) => setAllowDownload(e.target.checked)} />
              </label>
              <label className="flex items-center justify-between text-xs text-foreground/70">
                Expires
                <select value={expiry} onChange={(e) => setExpiry(e.target.value as any)}
                  className="bg-input border border-border rounded px-2 py-1 text-xs text-foreground/80">
                  <option value="never">Never</option>
                  <option value="24h">In 24 hours</option>
                  <option value="7d">In 7 days</option>
                  <option value="30d">In 30 days</option>
                </select>
              </label>
              <div className="flex justify-end">
                <Button variant="secondary" size="compact" onClick={handleCreateListenLink} loading={listenBusy}>Create &amp; Copy</Button>
              </div>
            </div>
          )}

          {statusMsg && (
            <p role="status" className={`text-meta ${statusMsg.startsWith('Error') ? 'text-destructive' : 'text-primary'}`}>{statusMsg}</p>
          )}
        </div>

        {/* Workspace tabs */}
        <Tabs tabs={TABS} value={tab} onValueChange={(id) => setTab(id as Tab)} />

        {/* Content */}
        <div className="flex-1 overflow-y-auto" role="tabpanel" aria-labelledby={`tab-${tab}`}>
          {loading ? (
            <div className="p-5 space-y-3" aria-busy>
              <Skeleton className="h-16" />
              <Skeleton lines={4} />
            </div>
          ) : tab === 'overview' ? (
            <div className="p-5 space-y-5">
              {player}
              {comparisonBounces.length >= 2 && (
                <section className="space-y-2">
                  <Button type="button" variant="secondary" aria-expanded={comparisonOpen} onClick={() => {
                    if (!comparisonOpen) {
                      audioRef.current?.pause();
                      setPlaying(false);
                    }
                    setComparisonProjectId(comparisonOpen ? null : project.id);
                  }}>
                    {comparisonOpen ? 'Close A/B' : 'Compare A/B'}
                  </Button>
                  {comparisonOpen && <LoudnessABPlayer key={project.id} versions={comparisonBounces} />}
                </section>
              )}
              {nextAction && (
                <div className={`flex items-start gap-2 text-xs rounded-lg px-3 py-2 border ${
                  nextAction.tone === 'warn' ? 'text-warning border-warning/20 bg-warning/[0.06]'
                  : nextAction.tone === 'ok' ? 'text-success border-success/20 bg-success/[0.06]'
                  : 'text-foreground/70 border-border bg-surface-2'}`}>
                  <ArrowRight className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" /> {nextAction.text}
                </div>
              )}
              <div>
                <SectionHeader label="Package" action={<span className="text-meta text-muted-fg font-mono">{formatFileSize(summary.totalSize)}</span>} />
                <Progress value={summary.packageCompleteness} label="Completeness" />
                <div className="grid grid-cols-3 gap-x-4 gap-y-1.5 mt-3 text-meta">
                  <Stat label="Native project" value={summary.hasNativeProject ? 'Yes' : 'No'} warn={!summary.hasNativeProject} />
                  <Stat label="Latest bounce" value={summary.hasBounce ? 'Yes' : 'No'} />
                  <Stat label="Stems" value={String(summary.stemCount)} />
                  <Stat label="MIDI" value={String(summary.midiCount)} />
                  <Stat label="Synced" value={`${summary.syncedCount}/${summary.totalFiles}`} />
                  <Stat label="Missing" value={String(summary.missingCount)} warn={summary.missingCount > 0} />
                </div>
              </div>
              {activity.length > 0 && (
                <div>
                  <SectionHeader label="Recent activity" action={<button onClick={() => setTab('activity')} className="text-meta text-primary/80 hover:text-primary">View all</button>} />
                  <div className="space-y-1">
                    {activity.slice(0, 3).map((a: any) => (
                      <div key={a.id} className="flex items-start gap-2 text-meta">
                        <span className="text-muted-fg w-24 flex-shrink-0 font-mono">{a.created_at ? new Date(a.created_at).toLocaleDateString() : ''}</span>
                        <span className="text-foreground/60 min-w-0 truncate" title={a.message}>{a.message}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {activeLinks.length > 0 && (
                <div>
                  <SectionHeader label="Links" count={activeLinks.length} action={<button onClick={() => onNavigate?.('links')} className="text-meta text-primary/80 hover:text-primary">Manage</button>} />
                  <div className="space-y-1">
                    {activeLinks.slice(0, 3).map(({ record: l, state }) => {
                      const pres = LINK_STATE_PRESENTATION[state];
                      return (
                        <div key={l.tracking_id} className="flex items-center gap-2 text-meta">
                          <Link2 className="w-3 h-3 text-primary/50 flex-shrink-0" />
                          <span className="text-foreground/70 truncate">{linkDisplayName(l)}</span>
                          <StatusBadge tone={pres.tone} label={pres.label} title={pres.note} className="flex-shrink-0" />
                          <button onClick={() => navigator.clipboard.writeText(l.url)} title="Copy" className="ml-auto p-0.5 rounded hover:bg-layer-3 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"><Copy className="w-3 h-3 text-fg-quaternary" /></button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          ) : tab === 'files' ? (
            <div className="py-2">
              {groups.length === 0 ? (
                <EmptyState icon={File} title="No files indexed" description="This project has no associated files yet, or they are still being discovered." />
              ) : groups.map(({ role, files: roleFiles }) => {
                const Icon = ROLE_ICONS[role] ?? File;
                const expanded = expandedGroups.has(role);
                return (
                  <div key={role}>
                    <button type="button" onClick={() => setExpandedGroups((p) => { const n = new Set(p); n.has(role) ? n.delete(role) : n.add(role); return n; })}
                      aria-expanded={expanded}
                      className="w-full flex items-center gap-2 px-4 py-2 text-left hover:bg-layer-1 transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring">
                      {expanded ? <ChevronDown className="w-3 h-3 text-fg-quaternary" /> : <ChevronRight className="w-3 h-3 text-fg-quaternary" />}
                      <Icon className="w-3.5 h-3.5 text-fg-quaternary" />
                      <span className="text-xs font-medium text-fg-quaternary uppercase tracking-wider">{ROLE_LABELS[role] ?? role}</span>
                      <span className="text-meta text-muted-fg ml-auto font-mono">{roleFiles.length}</span>
                    </button>
                    {expanded && roleFiles.map((fl) => (
                      <FileRow
                        key={fl.id}
                        fileName={fl.file_name}
                        relPath={relOf(fl)}
                        size={formatBytes(fl.file_size)}
                        missing={fl.local_status === 'missing'}
                        synced={fl.sync_status === 'synced' && !!fl.cloud_asset_id}
                        checksum={fl.checksum}
                        onOpen={() => api.shell.openPath(fl.file_path)}
                        onReveal={() => api.shell.revealInFinder(fl.file_path)}
                      />
                    ))}
                  </div>
                );
              })}
            </div>
          ) : tab === 'versions' ? (
            <div className="p-4 space-y-6">
              <section>
                <SectionHeader label="Versions" count={versions.length} />
                {versions.length === 0 ? (
                  <EmptyState icon={CheckCircle2} title="No versions yet"
                    description="Synced bounces appear here. Publish Version creates an immutable snapshot you can share and restore." />
                ) : (
                  <div className="space-y-2">
                    {versions.map((v: any, i: number) => {
                      // Compact lineage: the server stays authoritative; this
                      // only labels what it already told us. Restoring an older
                      // version creates a NEW descendant — never a rewrite.
                      const parentLabel = v.version_type !== 'bounce' && versions[i + 1]?.version_type !== 'bounce' && i + 1 < versions.length
                        ? (versions[i + 1].label ?? `v${versions.length - i - 1}`)
                        : null;
                      const caption = lineageCaption({ parentVersionLabel: parentLabel, isContribution: false });
                      return (
                        <div key={v.id} className="flex items-center gap-3 py-2.5 border-b border-border-subtle">
                          <CheckCircle2 className="w-3.5 h-3.5 text-primary/50 flex-shrink-0" />
                          <div className="flex-1 min-w-0">
                            <p className="text-sm text-foreground/75">{v.label ?? 'Version'} <span className="text-meta text-muted-fg ml-1 font-mono">{v.created_at ? new Date(v.created_at).toLocaleString() : ''}</span></p>
                            <p className="text-meta text-muted-fg font-mono">
                              {caption ? `${caption}${v.file_size ? ' · ' : ''}` : ''}{v.file_size ? formatBytes(v.file_size) : ''}
                            </p>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              <PublishedReviewNotes review={projectReview} />
              <SavedSkillsPanel key={project.id} projectId={project.id} />

              <section>
                <SectionHeader label="Contributions" />
                {/* P3-4-CL: the authoritative server queue. The component loads
                    and paginates it itself; visibility is the server's call. */}
                <ContributionsList projectId={project.id} isOwner={isProjectOwner} />
              </section>
            </div>
          ) : tab === 'collaborators' ? (
            // Server-authoritative roster + invite flow. Ownership comes from
            // the server's own membership rows, not a local guess.
            <CollaboratorsPanel projectId={project.id} isOwner={isProjectOwner} onOwnershipResolved={setIsProjectOwner} />
          ) : tab === 'dependencies' ? (
            <div className="p-5 space-y-4">
              <div>
                <SectionHeader label="Missing files" count={missingFiles.length} />
                {missingFiles.length === 0 ? (
                  <p className="text-meta text-muted-fg">All indexed files are present on disk.</p>
                ) : (
                  <div className="space-y-1">
                    {missingFiles.map((f) => (
                      <div key={f.id} className="flex items-center gap-2 text-meta">
                        <AlertTriangle className="w-3 h-3 text-warning flex-shrink-0" />
                        <span className="text-foreground/70 truncate">{f.file_name}</span>
                        <span className="ml-auto font-mono text-muted-fg truncate max-w-[180px]" title={relOf(f)}>{relOf(f)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              <div>
                <SectionHeader label="Plugins" />
                <div className="flex items-center gap-2 text-meta text-muted-fg">
                  <Puzzle className="w-3.5 h-3.5" />
                  {compat?.capabilities.scanPlugins
                    ? 'Plugin scan available.'
                    : 'Plugin scanning is not yet implemented — plugin dependencies are unknown.'}
                </div>
              </div>
              <p className="text-meta text-fg-quaternary">
                Portable-session dependency reports arrive with the DAWproject packaging pipeline.
              </p>
            </div>
          ) : tab === 'compatibility' ? (
            <div className="p-5">
              {!compat ? (
                <p className="text-meta text-muted-fg">Checking compatibility…</p>
              ) : (
                <>
                  <p className="text-xs font-semibold text-foreground/75 mb-3">{compatibilityHeadline(compat)}</p>
                  <div className="space-y-1.5">
                    {deriveCompatibilityRows(compat).map((row) => (
                      <div key={row.label} className="flex items-center justify-between text-meta py-1 border-b border-border-subtle last:border-0">
                        <span className="text-muted-fg">{row.label}</span>
                        <span className={row.tone === 'ok' ? 'text-success' : row.tone === 'warn' ? 'text-warning' : 'text-fg-quaternary'}>{row.value}</span>
                      </div>
                    ))}
                  </div>

                  {/* Cross-DAW handoff. Concise by intent: what you get, what
                      you do not, and nothing resembling a dashboard. */}
                  <div className="mt-5 pt-4 border-t border-hairline-strong space-y-3">
                    <p className="text-xs font-semibold text-foreground/75">Open in another DAW</p>
                    <p className="text-meta text-fg-quaternary leading-relaxed">
                      {handoffHeadline(project.daw_type ?? null, handoffTarget || null, handoff)}
                    </p>

                    <div className="flex items-center gap-2">
                      <select
                        value={handoffTarget}
                        onChange={(e) => { setHandoffTarget(e.target.value); setHandoff(null); }}
                        className="bg-layer-2 border border-hairline-strong rounded-lg px-2 py-1.5 text-meta text-fg-secondary"
                        aria-label="DAW to prepare the handoff for"
                      >
                        <option value="">Any DAW</option>
                        {['ableton', 'fl-studio', 'logic', 'pro-tools', 'reaper'].map((id) => (
                          <option key={id} value={id}>{dawDisplayName(id)}</option>
                        ))}
                      </select>
                      <button
                        onClick={buildHandoff}
                        disabled={handoffBusy}
                        className="px-3 py-1.5 rounded-lg text-meta font-semibold bg-primary/15 hover:bg-primary/25 text-primary disabled:opacity-40"
                      >
                        {handoffBusy ? 'Preparing…' : handoff ? 'Rebuild' : 'Prepare handoff'}
                      </button>
                      {handoff?.root && (
                        <button
                          onClick={() => api.shell.revealInFinder(handoff.root!)}
                          className="px-3 py-1.5 rounded-lg text-meta font-medium text-fg-tertiary hover:text-fg border border-hairline-strong"
                        >
                          Reveal
                        </button>
                      )}
                    </div>

                    {handoff && (
                      <div className="space-y-2">
                        <div className="space-y-1">
                          {deriveHandoffRows(project.daw_type ?? null, handoffTarget || null, handoff).map((row) => (
                            <div key={row.label} className="flex items-center justify-between text-meta py-1 border-b border-border-subtle last:border-0">
                              <span className="text-muted-fg">{row.label}</span>
                              <span className={row.tone === 'ok' ? 'text-success' : row.tone === 'warn' ? 'text-warning' : 'text-fg-quaternary'}>{row.value}</span>
                            </div>
                          ))}
                        </div>

                        {deriveAvailableLines(handoff).length > 0 && (
                          <div>
                            <p className="text-meta text-muted-fg mb-1">Available</p>
                            <ul className="text-meta text-fg-tertiary space-y-0.5">
                              {deriveAvailableLines(handoff).map((l) => <li key={l}>{l}</li>)}
                            </ul>
                          </div>
                        )}

                        {(handoff.losses?.length ?? 0) > 0 && (
                          <div>
                            <p className="text-meta text-muted-fg mb-1">Not preserved</p>
                            <ul className="text-meta text-fg-quaternary space-y-0.5">
                              {handoff.losses!.map((l) => <li key={l}>{l}</li>)}
                            </ul>
                          </div>
                        )}

                        {/* A broken handoff is a different thing from a lossy
                            one, and must not read as more boilerplate. */}
                        {deriveHandoffProblems(handoff).length > 0 && (
                          <div className="bg-warning/5 border border-warning/30 rounded-lg p-2.5">
                            <p className="text-meta font-semibold text-warning mb-1">These files are missing or unreliable</p>
                            <ul className="text-meta text-fg-tertiary space-y-0.5">
                              {deriveHandoffProblems(handoff).map((l) => <li key={l}>{l}</li>)}
                            </ul>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          ) : (
            <div className="p-4 space-y-6">
              {/* Server-authoritative collaborator events (Multiplayer v1). */}
              <CollaboratorActivityFeed projectId={project.id} />

              {/* This machine's own local sync/publish history — kept separate
                  so a local event is never mistaken for a collaborator's. */}
              <section>
                <SectionHeader label="This device" count={activity.length} />
                {activity.length === 0 ? (
                  <EmptyState icon={AlertTriangle} title="No local activity yet" description="Sync, publish, and link events from this device will appear here." />
                ) : (
                  <div className="space-y-1">
                    {activity.map((a: any) => (
                      <div key={a.id} className="flex items-start gap-2 py-1.5 border-b border-border-subtle last:border-0">
                        <span className="text-meta text-muted-fg w-32 flex-shrink-0 font-mono">{a.created_at ? new Date(a.created_at).toLocaleString() : ''}</span>
                        <span className="text-meta text-foreground/55 min-w-0 truncate" title={a.message}>{a.message}</span>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function Stat({ label, value, warn }: { label: string; value: string; warn?: boolean }) {
  return (
    <div>
      <p className="text-meta text-muted-fg">{label}</p>
      <p className={`text-xs font-medium ${warn ? 'text-warning' : 'text-foreground/80'}`}>{value}</p>
    </div>
  );
}
