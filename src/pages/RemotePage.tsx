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
import { api } from '../lib/api';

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
          <h1 className="text-lg font-semibold text-white flex items-center gap-2">
            <Radio className="w-5 h-5 text-cyan-400" />
            Studio Remote & Pending References
          </h1>
          <p className="text-xs text-white/40 mt-0.5">
            Paired owner-only mobile remote control and collaborator reference-take review before DAW import.
          </p>
        </div>
        <button
          onClick={loadAll}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-xs text-white/70 transition-colors"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          Refresh
        </button>
      </div>

      {statusMsg && (
        <div className="rounded-lg border border-emerald-500/20 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
          {statusMsg}
        </div>
      )}
      {errorMsg && (
        <div className="rounded-lg border border-red-500/20 bg-red-500/10 px-3 py-2 text-xs text-red-300">
          {errorMsg}
        </div>
      )}

      {/* Studio Remote Pairing */}
      <section className="rounded-xl border border-white/10 bg-[#111] p-4 space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-sm font-medium text-white">Mobile Device Pairing</h2>
            <p className="text-xs text-white/40">
              Scoped, expiring sessions over authenticated HTTPS. No raw DAW ports are exposed.
            </p>
          </div>
          <button
            onClick={handleGenerateCode}
            disabled={busy}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-black text-xs font-semibold disabled:opacity-50 transition-colors"
          >
            <KeyRound className="w-3.5 h-3.5" />
            Generate Pairing Code
          </button>
        </div>

        {pairingCode && (
          <div className="rounded-lg border border-cyan-500/30 bg-cyan-500/10 p-3 flex items-center justify-between">
            <div>
              <div className="text-[11px] uppercase tracking-wider text-cyan-300">Pairing Code (5 min TTL)</div>
              <div className="font-mono text-2xl font-bold tracking-[0.25em] text-white mt-0.5">
                {pairingCode}
              </div>
            </div>
            {pairingExpiresAt && (
              <div className="text-xs text-cyan-200/70">
                Expires {new Date(pairingExpiresAt).toLocaleTimeString()}
              </div>
            )}
          </div>
        )}

        <div className="space-y-2">
          {sessions.length === 0 ? (
            <p className="text-xs text-white/30">No paired mobile sessions yet.</p>
          ) : (
            sessions.map((s) => (
              <div
                key={s.id}
                className="flex items-center justify-between rounded-lg border border-white/5 bg-black/50 px-3 py-2.5 text-xs"
              >
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <ShieldCheck className="w-3.5 h-3.5 text-cyan-400" />
                    <span className="font-medium text-white">
                      {s.mobile_device_name || 'Awaiting mobile claim'}
                    </span>
                    <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] text-white/60">
                      {s.status}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {s.scopes.map((sc) => (
                      <span key={sc} className="rounded bg-cyan-500/10 px-1.5 py-0.5 font-mono text-[10px] text-cyan-300">
                        {sc}
                      </span>
                    ))}
                  </div>
                </div>
                {s.status === 'active' && (
                  <button
                    onClick={() => handleRevoke(s.id)}
                    disabled={busy}
                    className="flex items-center gap-1 text-red-400 hover:text-red-300"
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
      <section className="rounded-xl border border-white/10 bg-[#111] p-4 space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Mic className="w-4 h-4 text-cyan-400" />
            <h2 className="text-sm font-medium text-white">
              Pending Reference Takes ({pendingTakes.length})
            </h2>
          </div>
          <span className="text-[11px] text-white/40">Preview & approve before DAW import</span>
        </div>

        {takes.length === 0 ? (
          <p className="text-xs text-white/30">
            No mobile reference takes uploaded yet. Collaborators can record reference takes from the mobile review page.
          </p>
        ) : (
          <div className="space-y-2.5">
            {takes.map((take) => (
              <div
                key={take.id}
                className="rounded-lg border border-white/10 bg-black/60 p-3 space-y-2 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <span className="font-medium text-white">{take.recorded_by_name}</span>
                    <span className="text-white/40">
                      {' '}· Project {take.project_id} ({take.version_id || 'latest'})
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {take.input_source === 'controlled_test_input' && (
                      <span className="rounded bg-purple-500/15 px-1.5 py-0.5 text-[10px] text-purple-300">
                        Controlled Test Input
                      </span>
                    )}
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                        take.review_status === 'approved'
                          ? 'bg-emerald-500/15 text-emerald-300'
                          : take.review_status === 'rejected'
                            ? 'bg-red-500/15 text-red-300'
                            : 'bg-amber-500/15 text-amber-300'
                      }`}
                    >
                      {take.review_status}
                    </span>
                  </div>
                </div>

                <div className="text-white/50 font-mono text-[11px]">
                  Anchor {take.playback_position_sec.toFixed(2)}s · {take.duration_sec.toFixed(2)}s @ {take.sample_rate} Hz
                  {take.latency_ms !== null ? ` · Latency ${take.latency_ms} ms` : ' · Latency unknown'}
                </div>

                <div
                  className={`flex items-center gap-1.5 rounded px-2 py-1 text-[11px] ${
                    take.alignment_status === 'aligned'
                      ? 'bg-emerald-500/10 text-emerald-300'
                      : 'bg-amber-500/10 text-amber-300'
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

                {take.notes && <p className="text-white/70">{take.notes}</p>}

                {take.audio_url && (
                  <audio controls src={take.audio_url} className="w-full h-8" />
                )}

                {take.review_status === 'pending' && (
                  <div className="flex items-center gap-2 pt-1">
                    <button
                      onClick={() => handleReviewTake(take.id, 'approved')}
                      disabled={busy}
                      className="flex items-center gap-1 rounded-md bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/30 px-2.5 py-1 text-emerald-300 font-medium"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      Approve for DAW Import
                    </button>
                    <button
                      onClick={() => handleReviewTake(take.id, 'rejected')}
                      disabled={busy}
                      className="flex items-center gap-1 rounded-md bg-red-500/10 hover:bg-red-500/20 border border-red-500/20 px-2.5 py-1 text-red-300"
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
