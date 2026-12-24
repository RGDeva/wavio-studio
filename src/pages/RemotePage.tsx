import { useState, useEffect, useCallback } from 'react';
import {
  Radio,
  ShieldCheck,
  ShieldOff,
  RefreshCw,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  KeyRound,
  Mic,
} from 'lucide-react';
import { api, type RemotePollStatus } from '../lib/api';

/** Plain words for the background poll. Never claims to listen when main says it is paused. */
export function describePollStatus(status: RemotePollStatus | null, now: number): { text: string; hint?: string } {
  if (!status) return { text: 'Phone remote status unavailable' };
  const seconds = (at: number) => {
    const s = Math.max(0, Math.round(Math.abs(at - now) / 1000));
    return s < 60 ? `${s} s` : `${Math.round(s / 60)} min`;
  };
  switch (status.state) {
    case 'listening':
      if (status.consecutiveErrors > 0) {
        return { text: status.nextCheckAt
          ? `Listening for phone commands (last check failed, retrying in ${seconds(status.nextCheckAt)})`
          : 'Listening for phone commands (last check failed)' };
      }
      return { text: status.lastCheckedAt
        ? `Listening for phone commands (checked ${seconds(status.lastCheckedAt)} ago)`
        : 'Listening for phone commands' };
    case 'waiting_for_phone':
      return { text: 'Paused: no active pairing', hint: 'Waiting for your phone to enter the code.' };
    case 'no_pairing':
      return { text: 'Paused: no active pairing', hint: 'Pair a phone with assistant access to use it while away.' };
    case 'sign_in_again':
      return { text: 'Paused: sign in again', hint: 'Sign in again to use the phone remote.' };
    case 'signed_out':
      return { text: 'Paused: not signed in' };
    case 'suspended':
      return { text: 'Paused: computer is asleep' };
    default:
      return { text: 'Paused' };
  }
}

interface RemoteSession {
  id: string;
  desktop_device_name: string;
  mobile_device_name: string | null;
  scopes: string[];
  status: string;
  expires_at: string;
}

interface ReferenceTake {
  id: string;
  project_id: string;
  version_id: string | null;
  recorded_by_name: string;
  audio_url: string | null;
  playback_position_sec: number;
  sample_rate: number;
  duration_sec: number;
  latency_ms: number | null;
  alignment_status: 'aligned' | 'needs_manual_adjustment';
  alignment_offset_ms: number;
  input_source: 'microphone' | 'controlled_test_input';
  review_status: 'pending' | 'approved' | 'rejected';
  notes: string | null;
  created_at: string;
}

export function RemotePage() {
  const [sessions, setSessions] = useState<RemoteSession[]>([]);
  const [pairingCode, setPairingCode] = useState<string | null>(null);
  const [pairingExpiresAt, setPairingExpiresAt] = useState<string | null>(null);
  const [takes, setTakes] = useState<ReferenceTake[]>([]);
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setErrorMsg(null);
    try {
      const [sessList, takeList] = await Promise.all([
        api.remote.listSessions(),
        api.remote.listReferenceTakes(),
      ]);
      setSessions(sessList ?? []);
      setTakes(takeList ?? []);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to load Studio Remote state');
    }
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  // Reads main's in-memory status once a second for the "checked N s ago" line. No network.
  const [pollStatus, setPollStatus] = useState<RemotePollStatus | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    let alive = true;
    const read = () => api.remote.pollStatus()
      .then((status) => { if (alive) { setPollStatus(status); setNow(Date.now()); } })
      .catch(() => { if (alive) setPollStatus(null); });
    read();
    const id = setInterval(read, 1000);
    return () => { alive = false; clearInterval(id); };
  }, []);
  const listening = describePollStatus(pollStatus, now);

  const [checking, setChecking] = useState(false);
  const checkCommands = async () => {
    setChecking(true);
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const { processed } = await api.remote.pollNow();
      setStatusMsg(processed
        ? `Checked ${processed} pending command${processed === 1 ? '' : 's'}. See the paired device for outcomes.`
        : 'No pending commands.');
    } catch {
      setErrorMsg('Could not confirm command results. Check the paired device.');
    } finally {
      setChecking(false);
      setBusy(false);
    }
  };

  const handleGenerateCode = async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await api.remote.createPairing(8);
      setPairingCode(res.pairingCode);
      setPairingExpiresAt(res.pairingExpiresAt);
      setStatusMsg('Enter this 6-character code on your mobile /remote page while signed in as the owner.');
      await loadAll();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to generate pairing code');
    } finally {
      setBusy(false);
    }
  };

  const handleRevoke = async (sessionId: string) => {
    setBusy(true);
    try {
      await api.remote.revokeSession(sessionId);
      setStatusMsg('Remote session revoked.');
      await loadAll();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to revoke session');
    } finally {
      setBusy(false);
    }
  };

  const handleReviewTake = async (takeId: string, decision: 'approved' | 'rejected') => {
    setBusy(true);
    try {
      await api.remote.reviewReferenceTake(takeId, decision);
      setStatusMsg(
        decision === 'approved'
          ? 'Reference take approved and staged for DAW import.'
          : 'Reference take rejected.',
      );
      await loadAll();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to review reference take');
    } finally {
      setBusy(false);
    }
  };

  const pendingTakes = takes.filter((t) => t.review_status === 'pending');

  return (
    <div className="h-full overflow-y-auto p-6 space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-lg font-semibold text-fg flex items-center gap-2">
            <Radio className="w-5 h-5 text-primary" />
            Studio Remote & Pending References
          </h1>
          <p className="text-xs text-fg-tertiary mt-0.5">
            Paired owner-only mobile remote control and collaborator reference-take review before DAW import.
          </p>
        </div>
        <button
          onClick={loadAll}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-layer-2 hover:bg-layer-3 text-xs text-fg-secondary transition-colors cursor-pointer"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          Refresh
        </button>
      </div>

      <div className="flex items-center gap-3">
        <button onClick={checkCommands} disabled={busy} aria-busy={checking}
          className="shrink-0 rounded-lg bg-layer-2 px-3 py-1.5 text-xs text-fg hover:bg-layer-3 disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed">
          {checking ? 'Checking commands…' : 'Check pending commands'}
        </button>
        <p className="text-xs text-fg-tertiary">Runs queued commands from paired devices and may start playback.</p>
      </div>
      <p className="text-xs text-fg-secondary" role="status" data-testid="remote-poll-status">
        <span className={pollStatus?.state === 'listening' && !pollStatus.consecutiveErrors ? 'text-success' : undefined}>
          {listening.text}
        </span>
        {listening.hint && <span className="text-fg-tertiary"> {listening.hint}</span>}
      </p>

      {statusMsg && (
        <div className="rounded-lg border border-success/20 bg-success/10 px-3 py-2 text-xs text-success">
          {statusMsg}
        </div>
      )}
      {errorMsg && (
        <div className="rounded-lg border border-destructive/20 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {errorMsg}
        </div>
      )}

      {/* Studio Remote Pairing */}
      <section className="rounded-xl border border-hairline-strong bg-surface p-4 space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-sm font-medium text-fg">Mobile Device Pairing</h2>
            <p className="text-xs text-fg-tertiary">
              Scoped, expiring sessions over authenticated HTTPS. No raw DAW ports are exposed.
            </p>
          </div>
          <button
            onClick={handleGenerateCode}
            disabled={busy}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground text-xs font-semibold disabled:opacity-50 transition-colors cursor-pointer disabled:cursor-not-allowed"
          >
            <KeyRound className="w-3.5 h-3.5" />
            Generate Pairing Code
          </button>
        </div>

        {pairingCode && (
          <div className="rounded-lg border border-primary/30 bg-primary/10 p-3 flex items-center justify-between">
            <div>
              <div className="text-meta uppercase tracking-wider text-primary">Pairing Code (5 min TTL)</div>
              <div className="font-mono text-2xl font-bold tracking-[0.25em] text-fg mt-0.5">
                {pairingCode}
              </div>
            </div>
            {pairingExpiresAt && (
              <div className="text-xs text-fg-secondary">
                Expires {new Date(pairingExpiresAt).toLocaleTimeString()}
              </div>
            )}
          </div>
        )}

        <div className="space-y-2">
          {sessions.length === 0 ? (
            <p className="text-xs text-fg-quaternary">No paired mobile sessions yet.</p>
          ) : (
            sessions.map((s) => (
              <div
                key={s.id}
                className="flex items-center justify-between rounded-lg border border-hairline bg-background/50 px-3 py-2.5 text-xs"
              >
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <ShieldCheck className="w-3.5 h-3.5 text-primary" />
                    <span className="font-medium text-fg">
                      {s.mobile_device_name || 'Awaiting mobile claim'}
                    </span>
                    <span className="rounded bg-layer-3 px-1.5 py-0.5 text-meta text-fg-secondary">
                      {s.status}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {s.scopes.map((sc) => (
                      <span key={sc} className="rounded bg-primary/10 px-1.5 py-0.5 font-mono text-meta text-primary">
                        {sc}
                      </span>
                    ))}
                  </div>
                </div>
                {s.status === 'active' && (
                  <button
                    onClick={() => handleRevoke(s.id)}
                    disabled={busy}
                    className="flex items-center gap-1 text-destructive hover:text-destructive/80 cursor-pointer disabled:cursor-not-allowed"
                  >
                    <ShieldOff className="w-3.5 h-3.5" />
                    Revoke
                  </button>
                )}
              </div>
            ))
          )}
        </div>
      </section>

      {/* Pending Mobile Reference Takes */}
      <section className="rounded-xl border border-hairline-strong bg-surface p-4 space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Mic className="w-4 h-4 text-primary" />
            <h2 className="text-sm font-medium text-fg">
              Pending Reference Takes ({pendingTakes.length})
            </h2>
          </div>
          <span className="text-meta text-fg-tertiary">Preview & approve before DAW import</span>
        </div>

        {takes.length === 0 ? (
          <p className="text-xs text-fg-quaternary">
            No mobile reference takes uploaded yet. Collaborators can record reference takes from the mobile review page.
          </p>
        ) : (
          <div className="space-y-2.5">
            {takes.map((take) => (
              <div
                key={take.id}
                className="rounded-lg border border-hairline-strong bg-background/60 p-3 space-y-2 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <span className="font-medium text-fg">{take.recorded_by_name}</span>
                    <span className="text-fg-tertiary">
                      {' '}· Project {take.project_id} ({take.version_id || 'latest'})
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {take.input_source === 'controlled_test_input' && (
                      <span className="rounded bg-info/15 px-1.5 py-0.5 text-meta text-info">
                        Controlled Test Input
                      </span>
                    )}
                    <span
                      className={`rounded px-1.5 py-0.5 text-meta font-medium ${
                        take.review_status === 'approved'
                          ? 'bg-success/15 text-success'
                          : take.review_status === 'rejected'
                            ? 'bg-destructive/15 text-destructive'
                            : 'bg-warning/15 text-warning'
                      }`}
                    >
                      {take.review_status}
                    </span>
                  </div>
                </div>

                <div className="text-fg-tertiary font-mono text-meta">
                  Anchor {take.playback_position_sec.toFixed(2)}s · {take.duration_sec.toFixed(2)}s @ {take.sample_rate} Hz
                  {take.latency_ms !== null ? ` · Latency ${take.latency_ms} ms` : ' · Latency unknown'}
                </div>

                <div
                  className={`flex items-center gap-1.5 rounded px-2 py-1 text-meta ${
                    take.alignment_status === 'aligned'
                      ? 'bg-success/10 text-success'
                      : 'bg-warning/10 text-warning'
                  }`}
                >
                  {take.alignment_status === 'aligned' ? (
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                  ) : (
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  )}
                  <span>
                    {take.alignment_status === 'aligned'
                      ? `Aligned (offset ${take.alignment_offset_ms} ms)`
                      : `Manual adjustment required before DAW import (offset ${take.alignment_offset_ms} ms)`}
                  </span>
                </div>

                {take.notes && <p className="text-fg-secondary">{take.notes}</p>}

                {take.audio_url && (
                  <audio controls src={take.audio_url} className="w-full h-8" />
                )}

                {take.review_status === 'pending' && (
                  <div className="flex items-center gap-2 pt-1">
                    <button
                      onClick={() => handleReviewTake(take.id, 'approved')}
                      disabled={busy}
                      className="flex items-center gap-1 rounded-md bg-success/20 hover:bg-success/30 border border-success/30 px-2.5 py-1 text-success font-medium cursor-pointer"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      Approve for DAW Import
                    </button>
                    <button
                      onClick={() => handleReviewTake(take.id, 'rejected')}
                      disabled={busy}
                      className="flex items-center gap-1 rounded-md bg-destructive/10 hover:bg-destructive/20 border border-destructive/20 px-2.5 py-1 text-destructive cursor-pointer"
                    >
                      <XCircle className="w-3.5 h-3.5" />
                      Reject
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
