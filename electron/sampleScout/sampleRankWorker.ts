/**
 * Worker thread entry for Sample Insight. Opens Studio's database read-only, reads the same
 * capped library find_samples reads, and runs the same ranking the main process ran, so results
 * are identical; only the thread changes. Only the small ranked list crosses back, never the rows.
 *
 * No Electron APIs, no network, no writes, no code from messages.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { rankInsightSamples } from './insightRanking';
import { readSampleLibrary, type SqlReader } from './libraryQuery';
import { isManifest, type RankOutcome, type RankRequest, type RankWorkerMessage, type SampleRankWorkerData } from './sampleRankProtocol';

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

port.on('message', (message: Partial<RankRequest> | null) => {
  if (!message || message.type !== 'rank' || typeof message.id !== 'number') return;
  let result: RankOutcome;
  if (typeof message.projectId !== 'string' || !message.projectId || !isManifest(message.manifest)) {
    result = { status: 'unavailable', reason: 'Sample Insight needs a project and its manifest.' };
  } else {
    try {
      const library = readSampleLibrary(db, data.limit);
      result = { status: 'ranked', ...rankInsightSamples(message.manifest, message.projectId, library) };
    } catch (error) {
      result = { status: 'unavailable', reason: `The sample library could not be ranked (${(error as Error)?.message ?? 'unknown error'}).` };
    }
  }
  send({ type: 'result', id: message.id, result });
});

send({ type: 'ready' });
