import { useState, useEffect, useRef } from 'react';
import { LogOut, ExternalLink, Shield, Cpu, HardDrive, Zap, BarChart2, Music2, FolderOpen, Pause, Play } from 'lucide-react';
import { api } from '../lib/api';
import { BridgeStatusPanel } from '../components/BridgeStatusPanel';
import { PageHeader } from '../components/ui/PageHeader';

interface PlanInfo {
  plan: string;
  usage: { file_count: number; total_bytes: number };
  limits: { max_files: number; max_storage_bytes: number; display_name: string; price_monthly_cents: number; stem_splitting: boolean; version_history: boolean };
}

function formatBytes(b: number) {
  if (b >= 1e9) return `${(b / 1e9).toFixed(1)} GB`;
  if (b >= 1e6) return `${(b / 1e6).toFixed(0)} MB`;
  return `${(b / 1e3).toFixed(0)} KB`;
}

interface SettingsPageProps {
  onLogout: () => void;
  visible?: boolean;
}

export function SettingsPage({ onLogout, visible = true }: SettingsPageProps) {
  const [autoStart, setAutoStart] = useState(false);
  const [maxConcurrent, setMaxConcurrent] = useState(2);
  const [planInfo, setPlanInfo] = useState<PlanInfo | null | undefined>(undefined);
  const [planAttempt, setPlanAttempt] = useState(0);
  const [dawPaths, setDawPaths] = useState<Record<string, string>>({});
  const [syncPaused, setSyncPaused] = useState(false);
  const [systemPause, setSystemPause] = useState<'auth' | 'limit' | null>(null);
  const [signOutError, setSignOutError] = useState<string | null>(null);

  useEffect(() => {
    api.sync.isPausedByUser().then(setSyncPaused);
    // Distinguish a user pause from system pauses so the UI can explain
    // accurately why nothing is uploading — Resume cannot clear auth/limit.
    api.sync.getStatus().then((s) => {
      if (s === 'paused:auth') setSystemPause('auth');
      else if (s === 'paused:limit') setSystemPause('limit');
    });
  }, []);

  useEffect(() => {
    Promise.all([
      api.settings.get('autoStart'),
      api.settings.get('maxConcurrent'),
      api.settings.get('dawPaths'),
    ]).then(([a, m, d]) => {
      if (a !== undefined) setAutoStart(a);
      if (m !== undefined) setMaxConcurrent(m);
      if (d !== undefined) setDawPaths(d ?? {});
    });
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    let active = true;
    setPlanInfo(undefined);
    async function loadPlan() {
      const token = await api.auth.getToken();
      if (!token) return null;
      const res = await fetch(`${api.config.apiBase}/desktop/index`, {
        headers: { Authorization: `Bearer ${token}`, 'X-Desktop-Action': 'plan' },
        signal: controller.signal,
      });
      if (!res.ok) return null;
      const data = await res.json();
      return data?.usage && data?.limits ? data as PlanInfo : null;
    }
    loadPlan().catch(() => null).then(plan => {
      clearTimeout(timeout);
      if (active) setPlanInfo(plan);
    });
    return () => {
      active = false;
      clearTimeout(timeout);
      controller.abort();
    };
  }, [planAttempt]);

  const handleLogout = async () => {
    setSignOutError(null);
    try {
      await api.auth.clearToken();
      onLogout();
    } catch (error) {
      setSignOutError(error instanceof Error ? error.message : 'Could not sign out.');
    }
  };

  const Toggle = ({ value, onChange }: { value: boolean; onChange: (v: boolean) => void }) => (
    <button
      aria-label="Launch at login" role="switch" aria-checked={value}
      onClick={() => onChange(!value)}
      className={`relative w-10 h-5 rounded-full transition-colors ${value ? 'bg-primary' : 'bg-layer-3'}`}
    >
      <span
        className={`absolute top-0.5 w-4 h-4 rounded-full bg-white transition-transform ${value ? 'left-5' : 'left-0.5'}`}
      />
    </button>
  );

  return (
    <div className="h-full overflow-y-auto">
      <div className="p-6 max-w-2xl mx-auto space-y-6">
        <PageHeader title="Settings" subtitle="Manage sync, desktop preferences, and your account." className="p-0" />

        {visible && <InvitationInbox />}

        {/* Sync settings */}
        <Section title="Sync" icon={<Cpu className="w-4 h-4 text-primary" />}>
          <SettingRow
            label="Max concurrent uploads"
            description="Number of files uploaded simultaneously"
          >
            <select
              aria-label="Max concurrent uploads"
              value={maxConcurrent}
              onChange={(e) => { const v = Number(e.target.value); setMaxConcurrent(v); api.settings.set('maxConcurrent', v); }}
              className="bg-[#1a1a1a] border border-[#2a2a2a] rounded-lg px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-primary/50"
            >
              {[1, 2, 3, 4].map((n) => (
                <option key={n} value={n}>{n}</option>
              ))}
            </select>
          </SettingRow>
          <SettingRow
            label={systemPause ? 'Sync blocked' : syncPaused ? 'Sync paused' : 'Sync running'}
            description={systemPause === 'auth'
              ? 'Sync is blocked because your session expired. Sign in again to continue — Resume alone won\'t restart uploads.'
              : systemPause === 'limit'
              ? 'Sync is blocked because your plan storage limit was reached. Free up space or upgrade — Resume alone won\'t restart uploads.'
              : syncPaused
              ? 'You paused sync. Nothing uploads until you resume — this persists across app restarts. In-flight uploads finish first.'
              : 'Pause to stop all uploads until you resume. The pause persists across app restarts.'}
          >
            <button
              onClick={async () => {
                if (syncPaused) { await api.sync.resume(); setSyncPaused(false); }
                else { await api.sync.pause(); setSyncPaused(true); }
              }}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors ${
                syncPaused ? 'bg-primary hover:bg-primary text-white' : 'bg-layer-3 hover:bg-layer-4 text-fg-secondary'
              }`}
            >
              {syncPaused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
              {syncPaused ? 'Resume Sync' : 'Pause Sync'}
            </button>
          </SettingRow>
        </Section>

        {/* System */}
        <Section title="System" icon={<HardDrive className="w-4 h-4 text-accent" />}>
          <SettingRow
            label="Launch at login"
            description="Start Wavi Studio automatically when you log in"
          >
            <Toggle value={autoStart} onChange={(v) => { setAutoStart(v); api.settings.set('autoStart', v); }} />
          </SettingRow>
        </Section>

        {/* Plan & Usage */}
        <div className="bg-[#111] border border-[#1a1a1a] rounded-xl overflow-hidden">
          <div className="flex items-center gap-2 px-4 py-3 border-b border-[#1a1a1a]">
            <BarChart2 className="w-4 h-4 text-warning" />
            <h2 className="text-sm font-semibold text-fg-tertiary">Plan & Storage</h2>
          </div>
          <div className="px-4 py-4 space-y-4">
            {planInfo ? (() => {
              const { plan, usage, limits } = planInfo;
              const filePct = limits.max_files === -1 ? 0
                : Math.min(100, Math.round((usage.file_count / limits.max_files) * 100));
              const storagePct = limits.max_storage_bytes === -1 ? 0
                : Math.min(100, Math.round((usage.total_bytes / limits.max_storage_bytes) * 100));
              const nearLimit = filePct >= 80 || storagePct >= 80;
              return (
                <>
                  <div className="flex items-center justify-between">
                    <span className={`text-xs font-bold px-2.5 py-1 rounded-full ${
                      plan === 'free' ? 'bg-layer-3 text-fg-tertiary'
                      : plan === 'pro' ? 'bg-primary/20 text-primary'
                      : 'bg-accent/20 text-accent'
                    }`}>
                      {limits.display_name}
                    </span>
                    {plan === 'free' && (
                      <button
                        onClick={() => api.shell.openExternal('https://wavi.stream/pricing')}
                        className="flex items-center gap-1.5 text-xs bg-primary hover:bg-primary text-black font-semibold px-3 py-1.5 rounded-lg transition-colors"
                      >
                        <Zap className="w-3 h-3" />
                        Upgrade to Pro
                      </button>
                    )}
                  </div>

                  {/* Files bar */}
                  <div className="space-y-1">
                    <div className="flex justify-between text-meta">
                      <span className="text-fg-quaternary">Files</span>
                      <span className={nearLimit && filePct >= 80 ? 'text-warning' : 'text-fg-quaternary'}>
                        {usage.file_count} / {limits.max_files === -1 ? '∞' : limits.max_files}
                      </span>
                    </div>
                    <div className="h-1.5 bg-layer-2 rounded-full overflow-hidden">
                      <div
                        className={`h-full rounded-full transition-all ${filePct >= 90 ? 'bg-destructive' : filePct >= 80 ? 'bg-warning' : 'bg-primary'}`}
                        style={{ width: limits.max_files === -1 ? '10%' : `${filePct}%` }}
                      />
                    </div>
                  </div>

                  {/* Storage bar */}
                  <div className="space-y-1">
                    <div className="flex justify-between text-meta">
                      <span className="text-fg-quaternary">Storage</span>
                      <span className={nearLimit && storagePct >= 80 ? 'text-warning' : 'text-fg-quaternary'}>
                        {formatBytes(usage.total_bytes)} / {limits.max_storage_bytes === -1 ? '∞' : formatBytes(limits.max_storage_bytes)}
                      </span>
                    </div>
                    <div className="h-1.5 bg-layer-2 rounded-full overflow-hidden">
                      <div
                        className={`h-full rounded-full transition-all ${storagePct >= 90 ? 'bg-destructive' : storagePct >= 80 ? 'bg-warning' : 'bg-success'}`}
                        style={{ width: limits.max_storage_bytes === -1 ? '10%' : `${storagePct}%` }}
                      />
                    </div>
                  </div>

                  {nearLimit && (
                    <p className="text-meta text-warning/80">
                      You're approaching your limit. Upgrade to keep syncing.
                    </p>
                  )}

                  <div className="flex flex-wrap gap-2 pt-1">
                    {[
                      { label: 'Stem splitting', ok: limits.stem_splitting },
                      { label: 'Version history', ok: limits.version_history },
                    ].map(({ label, ok }) => (
                      <span key={label} className={`text-meta px-2 py-0.5 rounded-full border ${ok ? 'border-success/30 text-success' : 'border-hairline-strong text-fg-quaternary line-through'}`}>
                        {label}
                      </span>
                    ))}
                  </div>
                </>
              );
            })() : planInfo === null ? (
              <div role="status" className="flex items-center justify-between text-xs text-fg-secondary">
                Plan and storage details unavailable.
                <button className="text-primary" onClick={() => setPlanAttempt(n => n + 1)}>Retry plan</button>
              </div>
            ) : (
              <p className="text-xs text-fg-quaternary">Loading plan info…</p>
            )}
          </div>
        </div>

        {/* DAW Configuration */}
        <Section title="DAW Applications" icon={<Music2 className="w-4 h-4 text-pink-400" />}>
          <p className="text-xs text-fg-quaternary mb-3">
            Configure which DAW to use when opening a file. Click a slot to browse for the app.
          </p>
          <div className="space-y-2">
            {(['FL Studio', 'Ableton Live', 'Pro Tools', 'Logic Pro'] as const).map((name) => {
              const key = name.toLowerCase().replace(/\s+/g, '_');
              const saved = dawPaths[key];
              return (
                <div key={name} className="flex items-center gap-3 rounded-lg border border-hairline-strong bg-layer-1 px-3 py-2.5">
                  <Music2 className="w-3.5 h-3.5 text-fg-quaternary shrink-0" />
                  <div className="flex-1 min-w-0">
                    <p className="text-xs font-medium text-fg-secondary">{name}</p>
                    {saved
                      ? <p className="text-meta text-primary/70 truncate">{saved}</p>
                      : <p className="text-meta text-fg-quaternary">Not configured</p>
                    }
                  </div>
                  <button
                    onClick={async () => {
                      const picked = await api.shell.pickApp();
                      if (!picked) return;
                      const next = { ...dawPaths, [key]: picked };
                      setDawPaths(next);
                      api.settings.set('dawPaths', next);
                    }}
                    className="flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-layer-2 hover:bg-layer-3 text-meta text-fg-tertiary hover:text-white transition-colors"
                  >
                    <FolderOpen className="w-3 h-3" />
                    {saved ? 'Change' : 'Browse'}
                  </button>
                  {saved && (
                    <button
                      onClick={() => {
                        const next = { ...dawPaths };
                        delete next[key];
                        setDawPaths(next);
                        api.settings.set('dawPaths', next);
                      }}
                      className="text-meta text-fg-quaternary hover:text-destructive transition-colors"
                    >✕</button>
                  )}
                </div>
              );
            })}
          </div>
        </Section>

        {/* Local Bridge */}
        <BridgeStatusPanel />

        {/* Security */}
        <Section title="Security" icon={<Shield className="w-4 h-4 text-success" />}>
          <div className="space-y-3">
            <p className="text-xs text-fg-quaternary">
              Your session is encrypted and stored locally using the system keychain.
            </p>
            <button
              onClick={() => api.shell.openExternal('https://wavi.stream/settings/integrations')}
              className="flex items-center gap-2 text-xs text-primary hover:text-primary transition-colors"
            >
              <ExternalLink className="w-3 h-3" />
              Open account settings
            </button>
          </div>
        </Section>

        {/* Account */}
        <div className="bg-[#111] border border-[#1a1a1a] rounded-xl p-4">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-sm font-medium text-fg-secondary">Sign out</p>
              <p className="text-xs text-fg-quaternary mt-0.5">Remove your API token from this device</p>
              {signOutError && <p role="alert" className="text-xs text-destructive">{signOutError}</p>}
            </div>
            <button
              onClick={handleLogout}
              className="flex items-center gap-2 px-4 py-2 bg-destructive/10 hover:bg-destructive/20 border border-destructive/20 text-destructive text-sm rounded-lg transition-colors"
            >
              <LogOut className="w-3.5 h-3.5" />
              Sign out
            </button>
          </div>
        </div>

      </div>
    </div>
  );
}

function Section({ title, icon, children }: { title: string; icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="bg-[#111] border border-[#1a1a1a] rounded-xl overflow-hidden">
      <div className="flex items-center gap-2 px-4 py-3 border-b border-[#1a1a1a]">
        {icon}
        <h2 className="text-sm font-semibold text-fg-tertiary">{title}</h2>
      </div>
      <div className="divide-y divide-[#1a1a1a]">{children}</div>
    </div>
  );
}

function SettingRow({ label, description, children }: { label: string; description: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between px-4 py-3.5 gap-6">
      <div>
        <p className="text-sm text-fg-secondary">{label}</p>
        <p className="text-xs text-fg-quaternary mt-0.5">{description}</p>
      </div>
      <div className="flex-shrink-0">{children}</div>
    </div>
  );
}

function InvitationInbox() {
  const [projects, setProjects] = useState<{ ref: string; name: string }[]>([]);
  const [items, setItems] = useState<Awaited<ReturnType<typeof api.multiplayer.listInvitations>>['items']>([]);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const epoch = useRef(0);
  useEffect(() => {
    const clear = () => { epoch.current++; setProjects([]); setItems([]); setMessage(''); setBusy(false); };
    api.on('auth:account', clear);
    return () => { epoch.current++; api.off('auth:account', clear); };
  }, []);

  async function update(decision?: { ref: string; accept: boolean }) {
    const request = ++epoch.current;
    setBusy(true);
    setMessage('');
    try {
      if (decision) {
        const result = await api.multiplayer.respondInvite(decision);
        if (epoch.current !== request) return;
        if (!result.ok || result.accepted !== decision.accept) throw new Error();
        setItems(previous => previous?.filter(item => item.ref !== decision.ref));
        setMessage(decision.accept ? 'Invitation accepted. No files downloaded.' : 'Invitation declined.');
      } else {
        const result = await api.multiplayer.listInvitations();
        if (epoch.current !== request) return;
        if (!result.items) throw new Error();
        setItems(result.items);
        if (!result.items.length) setMessage('No pending invitations.');
      }
    } catch {
      if (epoch.current === request) {
        setItems([]);
        setMessage('Could not verify invitations. Check again.');
      }
    } finally {
      if (epoch.current === request) setBusy(false);
    }
  }
  async function checkout(ref?: string) {
    const request = ++epoch.current;
    setBusy(true);
    setMessage('');
    try {
      const result = await api.multiplayer.checkout(ref ? { command: 'restore', ref } : { command: 'list' });
      if (epoch.current !== request) return;
      if (result.items) {
        setProjects(result.items);
        if (!result.items.length) setMessage('No shared projects yet. Ask the owner to share V1 files.');
      } else if (result.restored) setMessage('Verified V1 restored. Open Projects to review your copy.');
      else if (!result.cancelled) throw new Error();
    } catch {
      if (epoch.current === request) {
        setProjects([]);
        setMessage('Could not restore shared files. Check access and try again.');
      }
    } finally { if (epoch.current === request) setBusy(false); }
  }
  const button = 'text-xs px-3 py-2 rounded bg-layer-3 hover:bg-layer-4 text-fg-secondary cursor-pointer disabled:opacity-50';
  return (
    <Section title="Project invitations" icon={<Music2 className="w-4 h-4 text-primary" />}>
      <div className="flex gap-2 p-3">
        <button className={button} disabled={busy} onClick={() => update()}>Check invitations</button>
        <button className={button} disabled={busy} onClick={() => checkout()}>Check shared projects</button>
      </div>
      {projects.map(project => <div key={project.ref} className="p-3 space-y-2 text-sm">
        <div>{project.name} · Shared V1</div>
        <p className="text-xs text-fg-tertiary">Restore a new local copy. Studio can sync edits privately. Sending a contribution is separate.</p>
        <button className={button} disabled={busy} onClick={() => checkout(project.ref)}>Restore V1</button>
      </div>)}
      {items?.map(item => (
        <div key={item.ref} className="flex items-center gap-2 py-3 text-sm">
          <span className="flex-1 break-all">{item.name} · {item.role}{item.canContribute && ' + contribute'}</span>
          <button className={button} disabled={busy} onClick={() => update({ ref: item.ref, accept: true })}>Accept</button>
          <button className={button} disabled={busy} onClick={() => update({ ref: item.ref, accept: false })}>Decline</button>
        </div>
      ))}
      <p role="status" className="text-xs text-fg-tertiary">{message}</p>
    </Section>
  );
}
