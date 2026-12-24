/**
 * Worker thread entry for Sample Insight. Opens Studio's database read-only, reads the same
 * capped library find_samples reads, and runs the same ranking the main process ran, so results
 * are identical; only the thread changes. Only the small ranked list crosses back, never the rows.
 *
 * Two kinds of job: 'rank' is the background Sample Insight ranking, 'find' is an interactive
 * find_samples request, answered with the exact summary and evidence lines the tool returns.
 *
 * No Electron APIs, no network, no writes, no code from messages.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { findSamplesInLibrary } from './findSamplesRanking';
import { rankInsightSamples } from './insightRanking';
import { readSampleLibrary, type SqlReader } from './libraryQuery';
import {
  isFindSamplesRequest, isManifest, type FindOutcome, type FindRequest, type RankOutcome, type RankRequest, type RankWorkerMessage,
  type SampleRankWorkerData,
} from './sampleRankProtocol';

const port = parentPort;
if (!port) throw new Error('sampleRankWorker must run as a worker thread.');
const data = workerData as SampleRankWorkerData;

// Opened before 'ready': if the addon cannot load here, the parent ranks on the main thread instead.
const Database = require(data.sqliteModule) as new (file: string, options: object) => SqlReader & { pragma(sql: string): unknown };
const db = new Database(data.dbPath, {
  readonly: true, fileMustExist: true, ...(data.nativeBinding ? { nativeBinding: data.nativeBinding } : {}),
});
// Belt and braces on top of readonly: this connection never writes.
db.pragma('query_only = ON');

const send = (message: RankWorkerMessage) => port.postMessage(message);

const failed = (error: unknown) => `The sample library could not be ranked (${(error as Error)?.message ?? 'unknown error'}).`;

function find(message: Partial<FindRequest>): FindOutcome {
  if (!isFindSamplesRequest(message.request)) return { status: 'unavailable', reason: 'find_samples needs a project, its manifest or a reason, and a limit.' };
  try {
    return findSamplesInLibrary(message.request, readSampleLibrary(db, data.limit));
  } catch (error) {
    return { status: 'unavailable', reason: failed(error) };
  }
}

function rank(message: Partial<RankRequest>): RankOutcome {
  if (typeof message.projectId !== 'string' || !message.projectId || !isManifest(message.manifest)) {
    return { status: 'unavailable', reason: 'Sample Insight needs a project and its manifest.' };
  }
  try {
    return { status: 'ranked', ...rankInsightSamples(message.manifest, message.projectId, readSampleLibrary(db, data.limit)) };
  } catch (error) {
    return { status: 'unavailable', reason: failed(error) };
  }
}

port.on('message', (message: (Partial<RankRequest> | Partial<FindRequest>) | null) => {
  if (!message || typeof message.id !== 'number') return;
  if (message.type === 'find') send({ type: 'result', id: message.id, result: find(message) });
  else if (message.type === 'rank') send({ type: 'result', id: message.id, result: rank(message) });
});

send({ type: 'ready' });
