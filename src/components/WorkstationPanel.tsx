import { useState, useEffect, useCallback } from 'react';
import { Radio, RadioTower, Link2, Unlink, RefreshCw, AlertTriangle } from 'lucide-react';
import { api, type WorkstationRuntimeStatus, type WorkstationProviderInfo } from '../lib/api';

/**
 * Pairing controls and connection status for the workstation gateway.
 *
 * The panel's job is to make four distinguishable states distinguishable,
 * because they need four different actions from the user and every one of them
 * otherwise looks like "it isn't working":
 *
 *   not configured  — this build has no Preview origin; nothing to do here
 *   signed out      — sign in first
 *   stale sign-in   — pairing needs a session under five minutes old, so the
 *                     answer is "sign in again", not "press pair harder"
 *   paired, stopped — the gateway exists and is simply not listening
 *
 * It shows the workstation id because that is what the user matches against
 * the device list on the web, and it deliberately shows nothing else about the
 * account: no token, no email, no DID.
 */
export function WorkstationPanel() {
  const [status, setStatus] = useState<WorkstationRuntimeStatus | null>(null);
  const [providers, setProviders] = useState<WorkstationProviderInfo[]>([]);
  const [busy, setBusy] = useState(false);
  const [pairError, setPairError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [s, p] = await Promise.all([api.workstation.status(), api.workstation.providers()]);
      setStatus(s);
      setProviders(p);
    } catch {
      setStatus(null);
    }
  }, []);

  useEffect(() => {
    void refresh();
    // The heartbeat is every 20s, so polling faster than that would show the
    // same value repeatedly; slower and a failure sits on screen looking live.
    const t = setInterval(() => void refresh(), 10_000);
    return () => clearInterval(t);
  }, [refresh]);

  const pair = async () => {
    setBusy(true);
    setPairError(null);
    try {
      const res = await api.workstation.pair();
      if (!res.ok) setPairError(res.error);
      else await api.workstation.start();
    } catch (e: any) {
      setPairError(e?.message ?? 'Pairing failed.');
    } finally {
      setBusy(false);
      void refresh();
    }
  };

  const toggle = async () => {
    setBusy(true);
    try {
      setStatus(status?.running ? await api.workstation.stop() : await api.workstation.start());
    } finally {
      setBusy(false);
    }
  };

  const connected = !!status?.running && !status?.lastHeartbeatError;

  return (
    <div className="bg-[#111] border border-[#1a1a1a] rounded-xl overflow-hidden">
      <div className="flex items-center gap-2 px-4 py-3 border-b border-[#1a1a1a]">
        {connected
          ? <RadioTower className="w-4 h-4 text-success" />
          : <Radio className="w-4 h-4 text-fg-quaternary" />}
        <h2 className="text-sm font-semibold text-fg-tertiary">Workstation</h2>
        <span className="ml-auto flex items-center gap-2">
          <span className={`text-meta ${connected ? 'text-success' : 'text-fg-quaternary'}`}>
            {!status ? 'Checking…'
              : !status.configured ? 'Not configured'
              : !status.paired ? 'Not paired'
              : status.busy ? 'Running a command'
              : status.running ? (status.lastHeartbeatError ? 'Disconnected' : 'Connected')
              : 'Paired, stopped'}
          </span>
          <button
            onClick={() => void refresh()}
            className="text-fg-quaternary hover:text-fg-secondary transition-colors cursor-pointer"
            title="Refresh"
          >
            <RefreshCw className="w-3 h-3" />
          </button>
        </span>
      </div>

      <div className="px-4 py-3 space-y-3">
        <p className="text-xs text-fg-quaternary">
          Lets you control this machine's DAW from Wavi on the web or your phone. Every
          change asks for your approval here first, and nothing can run commands or
          scripts — only a fixed list of actions.
        </p>

        {status && !status.configured && (
          <p className="text-meta text-fg-quaternary">{status.reason}</p>
        )}

        {status?.configured && (
          <>
            {status.workstationId && (
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-xs text-fg-quaternary">This workstation</span>
                <code className="text-meta text-fg-tertiary truncate">{status.workstationId}</code>
              </div>
            )}

            {status.lastHeartbeatAt && (
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-xs text-fg-quaternary">Last heartbeat</span>
                <span className="text-meta text-fg-tertiary">{status.lastHeartbeatAt}</span>
              </div>
            )}

            {status.lastHeartbeatError && (
              <p className="text-meta text-warning/80 flex items-start gap-1.5">
                <AlertTriangle className="w-3 h-3 mt-0.5 shrink-0" />
                <span>The cloud rejected the last heartbeat: {status.lastHeartbeatError}</span>
              </p>
            )}

            {providers.length > 0 && (
              <div className="space-y-1 pt-1">
                <p className="text-xs text-fg-quaternary">Available here</p>
                {providers.map((p) => (
                  <div key={p.id} className="flex items-baseline justify-between gap-3">
                    <span className="text-meta text-fg-tertiary">
                      {p.displayName}
                      {p.isTestProvider && <span className="text-fg-quaternary"> (test)</span>}
                    </span>
                    <span className={`text-meta ${p.available ? 'text-success' : 'text-fg-quaternary'} truncate max-w-[60%] text-right`}>
                      {p.available ? `${p.verbs.length} actions` : (p.unavailableReason ?? 'Unavailable')}
                    </span>
                  </div>
                ))}
              </div>
            )}

            {!status.paired && !status.signedIn && (
              <p className="text-meta text-fg-quaternary">Sign in to Wavi to pair this workstation.</p>
            )}

            {!status.paired && status.signedIn && !status.canPair && (
              // Pairing happens automatically in the sign-in callback, because
              // that is the only moment a Privy token exists. Telling the user
              // to press Pair would be telling them to do something that cannot
              // work from a stored desktop token.
              <p className="text-meta text-warning/80">
                Sign out and sign in again to pair this workstation. Pairing happens
                automatically during sign-in — there is nothing to press here.
              </p>
            )}

            {pairError && <p className="text-meta text-destructive">{pairError}</p>}

            <div className="flex items-center gap-2 pt-1">
              {!status.paired ? (
                <button
                  onClick={() => void pair()}
                  disabled={busy || !status.canPair}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-primary/10 text-primary text-xs
                             hover:bg-primary/20 disabled:opacity-40 disabled:cursor-not-allowed
                             transition-colors cursor-pointer"
                >
                  <Link2 className="w-3 h-3" />
                  {busy ? 'Pairing…' : 'Pair this workstation'}
                </button>
              ) : (
                <button
                  onClick={() => void toggle()}
                  disabled={busy}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#1a1a1a] text-fg-secondary text-xs
                             hover:bg-[#222] disabled:opacity-40 transition-colors cursor-pointer"
                >
                  {status.running ? <Unlink className="w-3 h-3" /> : <RadioTower className="w-3 h-3" />}
                  {status.running ? 'Stop accepting commands' : 'Start accepting commands'}
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
