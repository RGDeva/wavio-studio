/**
 * The Sample Insight ranking, as one pure function so the main thread fallback and the worker
 * run the same code. It is find_samples' ranking with no requested role: the same
 * sessionContextFromManifest, the same scoutSamples, the same DEFAULT_SAMPLE_LIMIT. It then keeps
 * only the candidates that matched the session key or tempo, because a role name alone is not
 * news about this session.
 *
 * No I/O and no runtime imports beyond sampleScout, so the worker can load it from outside app.asar.
 */
import type { ProjectManifest } from '../projectManifest/manifest';
import {
  DEFAULT_SAMPLE_LIMIT, scoutSamples, sessionContextFromManifest, type LibraryFile, type Provenance,
} from './sampleScout';

export interface SampleMatch { text: string; provenance: Provenance; source: string }
export interface InsightSample { fileName: string; role: string | null; matches: SampleMatch[] }

export interface InsightRanking {
  /** File names only, best first, each with the key and tempo matches that made it a fit. */
  samples: InsightSample[];
  /** Library samples considered. */
  considered: number;
}

export function rankInsightSamples(manifest: ProjectManifest, projectId: string, library: LibraryFile[]): InsightRanking {
  const projectFiles = library.filter(file => file.project_id === projectId);
  const context = sessionContextFromManifest(manifest, projectId, projectFiles);
  const result = scoutSamples(context, library, DEFAULT_SAMPLE_LIMIT);
  const samples = result.candidates.flatMap(candidate => {
    const matches = candidate.reasons.filter(reason => reason.fact && reason.points > 0)
      .map(reason => ({ text: reason.text, provenance: reason.provenance, source: reason.source }));
    return matches.length ? [{ fileName: candidate.fileName, role: candidate.role, matches }] : [];
  });
  return { samples, considered: result.considered };
}
