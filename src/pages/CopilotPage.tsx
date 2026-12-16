import { useState, useEffect, useRef, useCallback } from 'react';
import { Send, Zap, Trash2, BookOpen, Plus, ScanSearch, Loader2, X, FolderGit2 } from 'lucide-react';
import { api } from '../lib/api';
import { copilotHistory } from '../lib/copilotHistory';
import { Button } from '../components/ui/Button';

interface Msg { id: string; role: 'user'|'assistant'; content: string; ts: string; localOnly?: boolean; }

interface DiscoveryProgress {
  phase: 'scanning' | 'importing' | 'done' | 'cancelled' | 'limit_reached';
  scanned?: number;
  found?: number;
  imported?: number;
  duplicates?: number;
  permissionErrors?: number;
  currentDir?: string;
}

const PROMPTS = [
  'What have I been working on recently?',
  'Open my latest mix',
  'Find all my stems from last week',
  'What BPM is my project?',
  'Pre-release checklist for this project',
  'Generate a trap chord progression in Am',
];

// Human-readable search capability disclaimer shown in empty state
const SEARCH_NOTE = 'Searches filename, project name, role, BPM, and key — not audio content.';

export function CopilotPage({ visible, draft }: { visible?: boolean; draft?: { projectId: string; prompt: string } | null }) {
  const [messages, setMessages] = useState<Msg[]>([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [memories, setMemories] = useState<any[]>([]);
  const [showMemory, setShowMemory] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [discoveryProgress, setDiscoveryProgress] = useState<DiscoveryProgress | null>(null);
  const [newKey, setNewKey] = useState('');
  const [newVal, setNewVal] = useState('');
  // One card serves both paths. `proposalId` marks an AGENT proposal, which
  // is confirmed by id alone — the cloud copilot path still re-sends its
  // arguments, which is why the agent path deliberately does not.
  const [pendingConfirm, setPendingConfirm] = useState<{ tool: string; params: Record<string, unknown>; summary: string; ctx: any; proposalId?: string } | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  // Explicit, user-visible active-project selection. There is NO implicit
  // "last project" — the assistant acts only on the project chosen here, and
  // this exact id is threaded to every context/chat/tool call. When empty,
  // project-sensitive tools fail closed.
  const [projectList, setProjectList] = useState<Array<{ id: string; name: string }>>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string>('');
  const bottomRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!draft) return;
    setSelectedProjectId(draft.projectId);
    setInput(draft.prompt);
  }, [draft]);

  const loadProjects = useCallback(async () => {
    try {
      const rows = await api.projects.getAll();
      const list = (Array.isArray(rows) ? rows : []).map((p: any) => ({ id: p.id, name: p.project_name ?? p.name ?? 'Untitled' }));
      setProjectList(list);
      // Preselect the most recent project as a VISIBLE default the user can
      // change; the selection (not projects[0] silently) is what tools receive.
      setSelectedProjectId((cur) => cur || (list[0]?.id ?? ''));
    } catch { setProjectList([]); }
  }, []);

  useEffect(() => { if (visible) { inputRef.current?.focus(); loadMemories(); loadProjects(); } }, [visible]);
  useEffect(() => { bottomRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [messages]);

  // Listen for discovery progress events from main process
  useEffect(() => {
    const handler = (progress: unknown) => {
      setDiscoveryProgress(progress as DiscoveryProgress);
    };
    api.on('discovery:progress', handler);
    return () => api.off('discovery:progress', handler);
  }, []);

  /**
   * Honest local-AI state. Deliberately a single quiet badge rather than a
   * panel: the user needs to know whether answers are being phrased by a local
   * model, not to be given an AI dashboard. Never blocks anything — Project
   * Brain answers in every state.
   */
  const [aiState, setAiState] = useState<{ label: string; usable: boolean; detail?: string } | null>(null);
  useEffect(() => {
    let live = true;
    api.brain?.modelStatus?.()
      .then((s: any) => { if (live && s) setAiState({ label: s.label, usable: s.usable, detail: s.detail }); })
      .catch(() => { /* status is cosmetic; never surface a failure here */ });
    return () => { live = false; };
  }, []);

  const loadMemories = useCallback(async () => {
    try { setMemories(await api.memory.list()); } catch {}
  }, []);

  const send = useCallback(async (text?: string) => {
    const content = (text ?? input).trim();
    if (!content || loading) return;
    setInput('');
    const userMsg: Msg = { id: crypto.randomUUID(), role: 'user', content, ts: new Date().toISOString() };
    setMessages(prev => [...prev, userMsg]);
    setLoading(true);
    try {
      // Explicit project context — the selected project id, never an implicit default.
      const ctx = await api.copilot.getContext(selectedProjectId || null).catch(() => null);

      // Agent Actions v1 — local, deterministic, and asked FIRST. "Share
      // Sunshine" is a request to do something, and the local path can resolve
      // the target and propose it without a round trip to the cloud. Anything
      // it does not recognise falls straight through to the assistant below,
      // so this narrows nothing.
      const plan = await api.brain.proposeAction?.({
        question: content, projectId: selectedProjectId || null,
      }).catch(() => null);
      if (plan && plan.kind !== 'none') {
        if (plan.kind === 'needs_confirmation' || plan.kind === 'ready') {
          setMessages(prev => [...prev, {
            id: crypto.randomUUID(), role: 'assistant',
            content: plan.summary, ts: new Date().toISOString(),
          }]);
          setPendingConfirm({ tool: plan.tool, params: {}, summary: plan.summary, ctx, proposalId: plan.proposalId });
        } else {
          // Refused, rejected or ambiguous: say so plainly and stop. Guessing
          // past any of these is how an agent shares the wrong song.
          const text = plan.kind === 'clarify'
            ? `${plan.message}\n${plan.options.map(o => `• ${o.label}`).join('\n')}`
            : plan.kind === 'refused' ? plan.message
            : plan.kind === 'rejected' ? plan.reason
            : 'Wavi did not act on that.';
          setMessages(prev => [...prev, { id: crypto.randomUUID(), role: 'assistant', content: text, ts: new Date().toISOString() }]);
        }
        await api.memory.set('last_chat', content, 'context').catch(() => {});
        setLoading(false);
        return;
      }

      const history = copilotHistory([...messages, userMsg]);
      const reply = await api.copilot.chat(history, ctx).catch(() => 'Copilot unavailable — ensure you are signed in.' as const);
      if (typeof reply === 'object' && reply !== null && 'pendingConfirmation' in reply) {
        // Gated tool: show the confirmation card. Nothing has executed yet —
        // the envelope enforces this in the main process.
        setMessages(prev => [...prev, { id: crypto.randomUUID(), role: 'assistant', content: reply.content, ts: new Date().toISOString() }]);
        setPendingConfirm({ ...reply.pendingConfirmation, ctx });
      } else if (typeof reply === 'object' && reply?.localOnly) {
        setMessages(prev => [
          ...prev.map(m => m.id === userMsg.id ? { ...m, localOnly: true } : m),
          { id: crypto.randomUUID(), role: 'assistant', content: reply.content, ts: new Date().toISOString(), localOnly: true },
        ]);
      } else {
        setMessages(prev => [...prev, { id: crypto.randomUUID(), role: 'assistant', content: reply as string, ts: new Date().toISOString() }]);
      }
      await api.memory.set('last_chat', content, 'context').catch(() => {});
    } catch {
      setMessages(prev => [...prev, { id: crypto.randomUUID(), role: 'assistant', content: 'Error reaching Copilot. Check your connection.', ts: new Date().toISOString() }]);
    }
    setLoading(false);
  }, [input, loading, messages, selectedProjectId]);

  const handleConfirm = async () => {
    if (!pendingConfirm || confirmBusy) return;
    setConfirmBusy(true);
    try {
      const r = pendingConfirm.proposalId
        ? await api.brain.confirmAction({ proposalId: pendingConfirm.proposalId })
        : await api.copilot.confirmTool(pendingConfirm.tool, pendingConfirm.params, pendingConfirm.ctx);
      setMessages(prev => [...prev, {
        id: crypto.randomUUID(), role: 'assistant',
        content: r.message ?? r.error ?? (r.status === 'done' ? 'Done.' : 'Something went wrong.'),
        ts: new Date().toISOString(),
      }]);
    } catch (e) {
      setMessages(prev => [...prev, { id: crypto.randomUUID(), role: 'assistant', content: `Error: ${(e as Error)?.message ?? 'unknown'}`, ts: new Date().toISOString() }]);
    } finally {
      setPendingConfirm(null);
      setConfirmBusy(false);
    }
  };

  const handleCancelConfirm = () => {
    // Explicit cancel: the gated action never runs. For an agent proposal the
    // binding is discarded in main too, so a late confirmation finds nothing.
    if (pendingConfirm?.proposalId) {
      api.brain.cancelAction({ proposalId: pendingConfirm.proposalId }).catch(() => {});
    }
    setPendingConfirm(null);
    setMessages(prev => [...prev, { id: crypto.randomUUID(), role: 'assistant', content: 'Cancelled — no action was taken.', ts: new Date().toISOString() }]);
  };

  const handleKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
  };

  const saveMemory = async () => {
    if (!newKey.trim() || !newVal.trim()) return;
    await api.memory.set(newKey.trim(), newVal.trim(), 'note');
    setNewKey(''); setNewVal('');
    loadMemories();
  };

  const deleteMemory = async (key: string) => {
    await api.memory.delete(key);
    loadMemories();
  };

  const handleDiscoverAll = useCallback(async () => {
    setDiscovering(true);
    setDiscoveryProgress({ phase: 'scanning', scanned: 0, found: 0 });
    try {
      const result = await api.files.discoverAll();
      const parts: string[] = [];
      parts.push(`Scan complete in ${(result.durationMs / 1000).toFixed(1)}s.`);
      parts.push(`Scanned ${result.scanned.toLocaleString()} files, found ${result.found.toLocaleString()} audio files.`);
      if (result.imported > 0) parts.push(`Imported ${result.imported} new file${result.imported !== 1 ? 's' : ''}.`);
      if (result.duplicates > 0) parts.push(`${result.duplicates} already in library (skipped).`);
      if (result.permissionErrors > 0) parts.push(`${result.permissionErrors} folder${result.permissionErrors !== 1 ? 's' : ''} could not be read (permission denied).`);
      if (result.limitReached) parts.push('File limit reached — some files may not have been scanned. You can raise the limit in Settings.');
      if (result.cancelled) parts.push('Scan was cancelled.');
      setMessages(prev => [...prev, {
        id: crypto.randomUUID(), role: 'assistant' as const,
        content: parts.join(' '),
        ts: new Date().toISOString(),
      }]);
    } catch {
      setMessages(prev => [...prev, {
        id: crypto.randomUUID(), role: 'assistant' as const,
        content: 'Scan failed. Make sure the app has Full Disk Access in System Settings → Privacy & Security → Full Disk Access.',
        ts: new Date().toISOString(),
      }]);
    }
    setDiscovering(false);
    setDiscoveryProgress(null);
  }, []);

  const handleCancelDiscover = useCallback(async () => {
    await api.files.discoverCancel();
  }, []);

  const progressLabel = (() => {
    if (!discoveryProgress) return '';
    const p = discoveryProgress;
    if (p.phase === 'scanning') return `Scanning… ${(p.scanned ?? 0).toLocaleString()} files checked, ${(p.found ?? 0)} audio found`;
    if (p.phase === 'importing') return `Importing ${(p.found ?? 0)} files…`;
    return '';
  })();

  return (
    <div className="h-full flex">
      <div className="flex-1 flex flex-col min-w-0">
        <div className="flex-shrink-0 flex items-center justify-between px-6 py-4 border-b border-hairline">
          <div className="flex items-center gap-2">
            <Zap className="w-4 h-4 text-primary" />
            <h1 className="text-lg font-semibold tracking-tight text-fg">Agent</h1>
            {aiState && (
              <span
                title={`${aiState.detail ?? ''} Answers come from your local index either way.`.trim()}
                className={`ml-1 px-2 py-0.5 rounded-md text-meta border border-hairline-strong ${aiState.usable ? 'text-fg-tertiary' : 'text-fg-quaternary'}`}
              >
                {aiState.label}
              </span>
            )}
            {/* Explicit active-project selector. Tools act ONLY on this project;
                the selection is threaded to every context/chat/tool call. */}
            <label className="ml-2 flex items-center gap-1 px-2 py-0.5 rounded-md text-meta border border-hairline-strong text-fg-quaternary" title="Tools act on this project">
              <FolderGit2 className="w-3 h-3" />
              <select
                aria-label="Active project"
                value={selectedProjectId}
                onChange={(e) => setSelectedProjectId(e.target.value)}
                className="bg-transparent text-fg-tertiary text-meta focus:outline-none max-w-[160px]"
              >
                <option value="">No project selected</option>
                {projectList.map((p) => (
                  <option key={p.id} value={p.id} className="bg-[#111]">{p.name}</option>
                ))}
              </select>
            </label>
          </div>
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" onClick={() => void api.copilot.toggle()}>Open overlay</Button>
            {discovering ? (
              <div className="flex items-center gap-2">
                <span className="text-meta text-fg-quaternary max-w-[200px] truncate">{progressLabel}</span>
                <button
                  onClick={handleCancelDiscover}
                  className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs border border-hairline-strong text-destructive/70 hover:text-destructive transition-colors"
                >
                  <X className="w-3 h-3" />Cancel
                </button>
              </div>
            ) : (
              <button
                onClick={handleDiscoverAll}
                title="Scan this computer for audio files"
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs border border-hairline-strong text-fg-quaternary hover:text-fg-secondary hover:border-hairline-focus transition-all"
              >
                <ScanSearch className="w-3.5 h-3.5" />
                Discover
              </button>
            )}
            <button onClick={() => setShowMemory(s => !s)}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs border transition-all ${showMemory?'bg-primary/20 text-primary border-primary/30':'text-fg-quaternary border-hairline-strong hover:text-fg-secondary'}`}>
              <BookOpen className="w-3.5 h-3.5" />Memory
            </button>
            <button onClick={() => setMessages([])} className="text-fg-quaternary hover:text-fg-tertiary transition-colors p-1.5 rounded-lg hover:bg-layer-2">
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-4 space-y-4">
          {messages.length === 0 && (
            <div className="py-6">
              <div className="text-center mb-5">
                <Zap className="w-8 h-8 text-primary/40 mx-auto mb-2" />
                <p className="text-fg-quaternary text-sm font-medium">Wavi Copilot</p>
                <p className="text-fg-quaternary text-xs mt-1">{SEARCH_NOTE}</p>
              </div>
              <div className="grid grid-cols-1 gap-1.5">
                {PROMPTS.map(p => (
                  <button key={p} onClick={() => send(p)}
                    className="w-full text-left px-4 py-2.5 rounded-xl bg-layer-1 hover:bg-layer-3 border border-hairline hover:border-primary/20 text-sm text-fg-tertiary hover:text-fg-secondary transition-all">
                    {p}
                  </button>
                ))}
              </div>
              <p className="text-center text-meta text-fg-quaternary mt-4">
                Use <span className="font-mono bg-layer-2 px-1 rounded">Discover</span> to scan this computer for audio files.
              </p>
            </div>
          )}
          {messages.map(m => (
            <div key={m.id} className={`flex ${m.role==='user'?'justify-end':'justify-start'}`}>
              <div className={`max-w-[80%] px-4 py-3 rounded-2xl text-sm whitespace-pre-wrap ${m.role==='user'?'bg-primary/20 text-white rounded-br-sm':'bg-layer-2 text-fg rounded-bl-sm'}`}>
                {m.content}
              </div>
            </div>
          ))}
          {loading && (
            <div className="flex justify-start">
              <div className="bg-layer-2 px-4 py-3 rounded-2xl rounded-bl-sm flex gap-1">
                {[0,1,2].map(i => <span key={i} className="w-1.5 h-1.5 bg-layer-10 rounded-full animate-bounce" style={{animationDelay:`${i*0.15}s`}} />)}
              </div>
            </div>
          )}
          {pendingConfirm && (
            <div className="mx-1 my-2 bg-warning/5 border border-warning/30 rounded-xl p-4 space-y-3" role="alertdialog" aria-label="Confirm Copilot action">
              <p className="text-xs font-semibold text-warning">
                Copilot wants to run: <span className="font-mono">{pendingConfirm.tool.replace(/_/g, ' ')}</span>
              </p>
              <p className="text-xs text-fg-secondary leading-relaxed">{pendingConfirm.summary}</p>
              <div className="text-meta text-fg-quaternary space-y-0.5">
                {pendingConfirm.ctx?.projectName && <p>Project: {pendingConfirm.ctx.projectName}</p>}
                {typeof pendingConfirm.ctx?.files?.length === 'number' && <p>Files in project: {pendingConfirm.ctx.files.length}</p>}
                {pendingConfirm.ctx?.versionId && <p>Selected version: {pendingConfirm.ctx.versionId}</p>}
                <p>{pendingConfirm.tool === 'publish_version'
                  ? 'Publishing uploads a snapshot to your Wavi account.'
                  : 'This may use significant network bandwidth.'}</p>
              </div>
              <div className="flex items-center justify-end gap-2">
                <button onClick={handleCancelConfirm} disabled={confirmBusy}
                  className="px-3 py-1.5 rounded-lg text-xs font-medium text-fg-tertiary hover:text-fg border border-hairline-strong">
                  Cancel
                </button>
                <button onClick={handleConfirm} disabled={confirmBusy}
                  className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-warning/20 hover:bg-warning/30 text-warning disabled:opacity-40">
                  {confirmBusy ? 'Running…' : 'Confirm'}
                </button>
              </div>
            </div>
          )}
          <div ref={bottomRef} />
        </div>

        <div className="flex-shrink-0 px-6 pb-6 pt-2">
          <div className="flex gap-2 items-end bg-layer-2 border border-hairline-strong rounded-2xl px-4 py-3 focus-within:border-primary/30 transition-all">
            <textarea ref={inputRef} value={input} onChange={e => setInput(e.target.value)} onKeyDown={handleKey}
              placeholder="Ask about your project, find tracks, get mix advice…"
              rows={1} className="flex-1 bg-transparent text-sm text-white placeholder-white/25 resize-none focus:outline-none leading-relaxed" />
            <button onClick={() => send()} disabled={!input.trim() || loading}
              className="flex-shrink-0 w-8 h-8 bg-primary hover:bg-primary disabled:opacity-30 rounded-xl flex items-center justify-center transition-all">
              <Send className="w-3.5 h-3.5 text-black" />
            </button>
          </div>
          <p className="text-meta text-fg-quaternary mt-1.5 text-center">⌘⇧W for overlay · Enter to send · Shift+Enter for newline</p>
        </div>
      </div>

      {showMemory && (
        <div className="w-72 flex-shrink-0 border-l border-hairline flex flex-col">
          <div className="flex-shrink-0 px-4 py-4 border-b border-hairline">
            <h2 className="text-sm font-semibold text-white">Memory</h2>
            <p className="text-xs text-fg-quaternary mt-0.5">Copilot remembers these</p>
          </div>
          <div className="flex-1 overflow-y-auto px-4 py-3 space-y-2">
            {memories.length === 0 && <p className="text-xs text-fg-quaternary py-4 text-center">No memories yet</p>}
            {memories.map(m => (
              <div key={m.key} className="flex items-start gap-2 group">
                <div className="flex-1 min-w-0 bg-layer-1 rounded-lg px-3 py-2">
                  <p className="text-meta text-fg-quaternary truncate">{m.key}</p>
                  <p className="text-xs text-fg-secondary mt-0.5 line-clamp-2">{m.value}</p>
                </div>
                <button onClick={() => deleteMemory(m.key)} className="flex-shrink-0 opacity-0 group-hover:opacity-100 p-1 text-fg-quaternary hover:text-destructive transition-all">
                  <Trash2 className="w-3 h-3" />
                </button>
              </div>
            ))}
          </div>
          <div className="flex-shrink-0 px-4 py-3 border-t border-hairline space-y-2">
            <input value={newKey} onChange={e => setNewKey(e.target.value)} placeholder="Key"
              className="w-full bg-layer-2 border border-hairline-strong rounded-lg px-3 py-1.5 text-xs text-white placeholder-white/25 focus:outline-none focus:border-primary/30" />
            <input value={newVal} onChange={e => setNewVal(e.target.value)} placeholder="Value"
              className="w-full bg-layer-2 border border-hairline-strong rounded-lg px-3 py-1.5 text-xs text-white placeholder-white/25 focus:outline-none focus:border-primary/30" />
            <button onClick={saveMemory} className="w-full flex items-center justify-center gap-1.5 py-1.5 bg-layer-2 hover:bg-layer-3 border border-hairline-strong rounded-lg text-xs text-fg-tertiary hover:text-white transition-all">
              <Plus className="w-3 h-3" />Save Memory
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
