/**
 * Messages between Studio's main process and the Mix Check analysis worker.
 *
 * Kept in its own module with no imports beyond types so both sides share one
 * definition and the worker bundle stays small: analysisWorker.js needs only
 * this file and analysis.js next to it.
 */
import type { MixAnalysis, MixAnalysisFailure, MixAnalysisOptions } from './analysis';

export type AnalysisResult = MixAnalysis | MixAnalysisFailure;

export type AnalyzeRequest = { type: 'analyze'; id: number; filePath: string; options: MixAnalysisOptions };
export type WorkerMessage = { type: 'ready' } | { type: 'result'; id: number; result: AnalysisResult };

/**
 * Copies only the numeric analysis options. Anything else a caller passes (an
 * AbortSignal, a timeout, stray fields) stays in the parent, so the worker only
 * ever sees plain numbers it can trust.
 */
export function sanitizeAnalysisOptions(options: unknown): MixAnalysisOptions {
  const source = (options && typeof options === 'object' ? options : {}) as Record<string, unknown>;
  const out: MixAnalysisOptions = {};
  for (const key of ['maxBytes', 'maxDurationSeconds', 'chunkFrames'] as const) {
    const value = source[key];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) out[key] = value;
  }
  // A section may start at 0 s, so these two accept zero; the analyser clamps them to the file.
  for (const key of ['startSeconds', 'endSeconds'] as const) {
    const value = source[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) out[key] = value;
  }
  return out;
}

/** Accepts a worker reply only if it has the shape analyzeMixFile returns. */
export function isAnalysisResult(value: unknown): value is AnalysisResult {
  if (!value || typeof value !== 'object') return false;
  const status = (value as { status?: unknown }).status;
  if (status === 'verified') return true;
  return (status === 'unsupported' || status === 'unavailable') && typeof (value as { reason?: unknown }).reason === 'string';
}
