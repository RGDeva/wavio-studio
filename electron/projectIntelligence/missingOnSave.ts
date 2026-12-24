/**
 * Missing on save: after a DAW project file is saved and the writes have
 * settled, read the project the same way "Which plugins am I missing?" does and
 * tell the composer when the save left plugins or audio files missing.
 *
 * Read-only and local. It sends nothing unless the manifest shows evidence:
 *   - a format Wavi cannot read (Logic, FL Studio, Pro Tools today) sends nothing,
 *     because an unread project is not a project with nothing missing;
 *   - an empty list is sent only when that file's last list had something missing, so the
 *     insight log knows the older list is history; the composer offers no hint for it;
 *   - the same list as the last save of that file is not sent again, so the
 *     hint is offered once per change, not on every save.
 *
 * Only what the saved project itself points at counts: plugins with no matching
 * installed bundle (an inference, as in missing_dependencies) and audio
 * references not found on disk. Indexed files that went missing are not news
 * about this save, so they stay out of the list.
 *
 * Parse cost, measured with buildManifestFromDisk plus missingDependencies on
 * synthetic Live Sets (see docs/continuation/studio-proactive.md): about 30 ms
 * median for a 64 track set (4.9 MB of XML), about 210 ms for 160 tracks
 * (37 MB). That is once per settled save, so it runs inline on the main
 * process, and project files above MAX_PROJECT_BYTES are skipped instead of
 * stalling the window. The agent command still reads them on request.
 *
 * Clock, file size, manifest and sender are injected so settle, change
 * detection and the unreadable cases are testable without a disk or a DAW.
 */
import path from 'node:path';
import { waitForStableSize } from '../mixCheck/bounceInsight';
import type { ProjectManifest } from '../projectManifest/manifest';
import { missingDependencies } from './intelligence';

/** A save is settled once no watcher event for the file arrived for this long. */
export const QUIET_MS = 1500;
/** Gives up on a file that keeps changing for this long; the next save tries again. */
export const MAX_WAIT_MS = 60_000;
/** Compressed project size above which the background read is skipped (about 350 ms of parsing). */
export const MAX_PROJECT_BYTES = 8 * 1024 * 1024;
// Enough for every project a producer touches in a session without growing forever.
const MAX_REMEMBERED = 500;

export interface MissingOnSaveEvent {
  type: 'project_changed';
  filePath: string;
  projectId: string;
  /** Names of the missing plugins and audio files, sorted. Empty only when the file's previous list was not. */
  missingDependencies: string[];
  timestamp: string;
}

export type ManifestOrFailure = ProjectManifest | { status: string; reason: string };

export interface MissingOnSaveDeps {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Size in bytes, or null when the file is gone or not a regular file. */
  size: (filePath: string) => Promise<number | null>;
  /** The manifest Studio builds for missing_dependencies, for this project at this path. */
  manifest: (projectId: string, filePath: string) => Promise<ManifestOrFailure>;
  send: (event: MissingOnSaveEvent) => void;
  /**
   * Sees every settled, untorn manifest this module read, whatever it found missing, so another
   * background pass (Sample Insight) can learn the project's tempo and key without a second parse.
   */
  observe?: (projectId: string, manifest: ProjectManifest) => void;
  log?: (message: string) => void;
}

type Candidate = { projectId: string; filePath: string };

/** A watcher event worth reading: a save of a project file Studio already indexed. */
export function saveCandidate(event: unknown): Candidate | null {
  if (!event || typeof event !== 'object') return null;
  const raw = event as Record<string, unknown>;
  if (raw.type !== 'project_changed' || typeof raw.filePath !== 'string' || !raw.filePath) return null;
  if (typeof raw.projectId !== 'string' || !raw.projectId) return null;
  // Our own follow-up event carries the list; it is never a new save.
  if ('missingDependencies' in raw) return null;
  return { projectId: raw.projectId, filePath: raw.filePath };
}

/**
 * The missing plugins and audio files the manifest shows, sorted and without
 * repeats, or null when the project was not read and so shows nothing either way.
 * Uses missingDependencies as the gate so this never disagrees with the answer
 * "Which plugins am I missing?" gives for the same manifest.
 */
export function missingFromManifest(manifest: ProjectManifest): string[] | null {
  if (missingDependencies(manifest).status !== 'verified') return null;
  if (manifest.plugins.status !== 'observed' || manifest.audioReferences.status !== 'observed') return null;
  const names = manifest.missingResources
    .filter(resource => resource.kind === 'plugin' || resource.kind === 'audio-reference')
    .map(resource => resource.name.trim())
    .filter(Boolean);
  return [...new Set(names)].sort((a, b) => a.localeCompare(b));
}

export interface MissingOnSave {
  /** Feed every watcher event; only saves of indexed project files start work. Never throws. */
  handle: (event: unknown) => Promise<void>;
  /** Forgets every file's last list, for an account switch. */
  reset: () => void;
}

type FileState = { lastEventAt: number; running: boolean; lastList?: string };

export function createMissingOnSave(deps: MissingOnSaveDeps): MissingOnSave {
  const log = deps.log ?? (() => undefined);
  const files = new Map<string, FileState>();
  let generation = 0;

  const stateFor = (filePath: string): FileState => {
    let state = files.get(filePath);
    if (!state) {
      state = { lastEventAt: deps.now(), running: false };
      files.set(filePath, state);
      if (files.size > MAX_REMEMBERED) {
        for (const [key, value] of files) {
          if (!value.running) { files.delete(key); break; }
        }
      }
    }
    return state;
  };

  async function check(candidate: Candidate, state: FileState, started: number): Promise<void> {
    const begun = deps.now();
    const name = path.basename(candidate.filePath);
    for (;;) {
      // Wait until the DAW has stopped writing: no new event for QUIET_MS, then a stable size.
      for (let quiet = deps.now() - state.lastEventAt; quiet < QUIET_MS; quiet = deps.now() - state.lastEventAt) {
        if (deps.now() - begun >= MAX_WAIT_MS) return;
        await deps.sleep(QUIET_MS - quiet);
      }
      if (deps.now() - begun >= MAX_WAIT_MS || started !== generation) return;
      const quietSince = state.lastEventAt;
      const size = await waitForStableSize(candidate.filePath, deps);
      if (size === null || started !== generation) return;
      if (size > MAX_PROJECT_BYTES) {
        log(`[missing-on-save] skipped ${name}: ${size} bytes is above the background read limit`);
        return;
      }
      if (state.lastEventAt !== quietSince) continue;
      const manifest = await deps.manifest(candidate.projectId, candidate.filePath);
      if (started !== generation) return;
      // Another write landed while the size settled or the file was read; that read may be torn, so settle and read again.
      if (state.lastEventAt !== quietSince) continue;
      if (!('schema' in manifest)) return;
      try { deps.observe?.(candidate.projectId, manifest); } catch { /* an observer never breaks this pass */ }
      const missing = missingFromManifest(manifest);
      if (missing === null) return;
      const key = missing.join('\n');
      const previous = state.lastList;
      state.lastList = key;
      if (key === previous) return;
      // A clean save is news only when this file's last list had something missing: it tells the
      // insight log (and so the fix list) that the older list is history. A file that was never
      // missing anything sends nothing, as before.
      if (!missing.length && !previous) return;
      deps.send({
        type: 'project_changed',
        filePath: candidate.filePath,
        projectId: candidate.projectId,
        missingDependencies: missing,
        timestamp: new Date(deps.now()).toISOString(),
      });
      return;
    }
  }

  return {
    handle(event) {
      const candidate = saveCandidate(event);
      if (!candidate) return Promise.resolve();
      const state = stateFor(candidate.filePath);
      state.lastEventAt = deps.now();
      // A check already waiting for this file sees the new event time and waits longer.
      if (state.running) return Promise.resolve();
      state.running = true;
      const started = generation;
      return check(candidate, state, started).catch(error => {
        log(`[missing-on-save] failed: ${path.basename(candidate.filePath)}: ${(error as Error)?.message ?? error}`);
      }).finally(() => { state.running = false; });
    },
    reset() {
      generation++;
      files.clear();
    },
  };
}
