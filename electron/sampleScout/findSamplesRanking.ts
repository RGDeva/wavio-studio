/**
 * The interactive find_samples ranking, as one pure function so the main thread (the fallback,
 * and the executor when no pool is wired) and the sample rank worker run the same code on the
 * same rows. It is the find_samples body that used to sit inline in agentCommands.ts, moved
 * verbatim: the same library check, sessionContextFromManifest, scoutSamples, scoutSummary and
 * candidateEvidence, so the receipt text is byte-identical wherever it runs.
 *
 * What stays on the main thread, before this runs: the role refusal (parseSampleRole), the
 * manifest read and the session checks. Those need Studio's state; this needs only the rows.
 *
 * No I/O and no runtime imports beyond sampleScout, so the worker can load it from outside app.asar.
 */
import type { ProjectManifest } from '../projectManifest/manifest';
import {
  candidateEvidence, isLibrarySample, scoutSamples, scoutSummary, sessionContextFromManifest, type LibraryFile,
} from './sampleScout';

export interface FindSamplesRequest {
  projectId: string;
  /** Shown in the summary ("... fit Glass Harbor"). */
  projectName: string;
  /** The project manifest, or the reason it could not be read: tempo and key are then unavailable. */
  manifest: ProjectManifest | { reason: string };
  /** Canonical role from parseSampleRole, or undefined for no role. Unknown roles never get here. */
  role?: string;
  limit: number;
}

export type FindSamplesResult =
  /** Nothing indexed outside this project that could be a sample. */
  | { status: 'no_library' }
  /** Ranked. An empty evidence list means nothing fit, and the summary says so. */
  | { status: 'scouted'; summary: string; evidence: string[] };

export function findSamplesInLibrary(request: FindSamplesRequest, library: LibraryFile[]): FindSamplesResult {
  const { projectId } = request;
  const projectFiles = library.filter(file => file.project_id === projectId);
  if (!library.some(file => file.project_id !== projectId && isLibrarySample(file))) return { status: 'no_library' };
  const context = sessionContextFromManifest(request.manifest, projectId, projectFiles, request.role);
  const result = scoutSamples(context, library, request.limit);
  return { status: 'scouted', summary: scoutSummary(request.projectName, context, result), evidence: result.candidates.map(candidateEvidence) };
}
