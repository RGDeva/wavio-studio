/**
 * Messages between Studio's main process and the Sample Insight ranking worker, and the checks
 * both sides run on them. Imports nothing at runtime so the worker can load it from outside app.asar.
 */
import type { ProjectManifest } from '../projectManifest/manifest';
import type { FindSamplesRequest, FindSamplesResult } from './findSamplesRanking';
import type { InsightRanking, InsightSample } from './insightRanking';

/** What the worker needs to open Studio's database on its own, read-only. */
export interface SampleRankWorkerData {
  /** Absolute path of Studio's SQLite file. */
  dbPath: string;
  /** Absolute path of the better-sqlite3 package to load. Outside app.asar in a packaged app. */
  sqliteModule: string;
  /** Absolute path of its compiled addon, so loading it does not go through `bindings` inside app.asar. */
  nativeBinding?: string;
  /** Rows to read; the same cap find_samples reads with. */
  limit: number;
}

/** Background Sample Insight ranking. */
export interface RankRequest { type: 'rank'; id: number; projectId: string; manifest: ProjectManifest }
/** Interactive find_samples ranking: a producer asked and is waiting. */
export interface FindRequest { type: 'find'; id: number; request: FindSamplesRequest }

export type RankOutcome = ({ status: 'ranked' } & InsightRanking) | { status: 'unavailable'; reason: string };
export type FindOutcome = FindSamplesResult | { status: 'unavailable'; reason: string };

export type RankWorkerMessage =
  | { type: 'ready' }
  | { type: 'result'; id: number; result: RankOutcome | FindOutcome };

const isString = (value: unknown): value is string => typeof value === 'string';

function isSample(value: unknown): value is InsightSample {
  if (!value || typeof value !== 'object') return false;
  const sample = value as Record<string, unknown>;
  return isString(sample.fileName) && (sample.role === null || isString(sample.role)) && Array.isArray(sample.matches)
    && sample.matches.every(match => !!match && typeof match === 'object' && isString((match as Record<string, unknown>).text)
      && isString((match as Record<string, unknown>).source)
      && ((match as Record<string, unknown>).provenance === 'observed' || (match as Record<string, unknown>).provenance === 'inferred'));
}

/** A worker is trusted to run our code, not to always return the right shape; the parent checks before using it. */
export function isRankOutcome(value: unknown): value is RankOutcome {
  if (!value || typeof value !== 'object') return false;
  const outcome = value as Record<string, unknown>;
  if (outcome.status === 'unavailable') return isString(outcome.reason);
  return outcome.status === 'ranked' && typeof outcome.considered === 'number' && Number.isFinite(outcome.considered)
    && Array.isArray(outcome.samples) && outcome.samples.every(isSample);
}

/** The same check for a find_samples reply. */
export function isFindOutcome(value: unknown): value is FindOutcome {
  if (!value || typeof value !== 'object') return false;
  const outcome = value as Record<string, unknown>;
  if (outcome.status === 'unavailable') return isString(outcome.reason);
  if (outcome.status === 'no_library') return true;
  return outcome.status === 'scouted' && isString(outcome.summary) && Array.isArray(outcome.evidence) && outcome.evidence.every(isString);
}

/** A find_samples request as the worker receives it; it runs only what it can read. */
export function isFindSamplesRequest(value: unknown): value is FindSamplesRequest {
  if (!value || typeof value !== 'object') return false;
  const request = value as Record<string, unknown>;
  const manifest = request.manifest as Record<string, unknown> | null | undefined;
  return isString(request.projectId) && !!request.projectId && isString(request.projectName)
    && (request.role === undefined || isString(request.role))
    && typeof request.limit === 'number' && Number.isInteger(request.limit) && request.limit > 0
    && !!manifest && typeof manifest === 'object' && (isManifest(manifest) || isString(manifest.reason));
}

/** Only a full manifest is ranked; a failure carries no tempo or key to rank by. */
export function isManifest(value: unknown): value is ProjectManifest {
  return !!value && typeof value === 'object' && 'schema' in value;
}
