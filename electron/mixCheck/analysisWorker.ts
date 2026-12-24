/**
 * Worker thread entry for Mix Check. Runs the same analyzeMixFile the main
 * process used to run, so results are identical; only the thread changes.
 *
 * It receives a file path and numeric options, reads the file itself, and
 * posts the result back. No Electron APIs, no network, no code from messages.
 */
import path from 'node:path';
import { parentPort } from 'node:worker_threads';
import { analyzeMixFile } from './analysis';
import { sanitizeAnalysisOptions, type AnalysisResult, type AnalyzeRequest, type WorkerMessage } from './analysisProtocol';

const port = parentPort;
if (!port) throw new Error('analysisWorker must run as a worker thread.');

const send = (message: WorkerMessage) => port.postMessage(message);

port.on('message', async (message: Partial<AnalyzeRequest> | null) => {
  if (!message || message.type !== 'analyze' || typeof message.id !== 'number') return;
  const { id, filePath } = message;
  let result: AnalysisResult;
  // The parent validates too; checking again here keeps the worker safe on its own.
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || filePath.includes('\0')) {
    result = { status: 'unavailable', reason: 'Mix Check needs an absolute file path.' };
  } else {
    try {
      result = await analyzeMixFile(filePath, sanitizeAnalysisOptions(message.options));
    } catch {
      result = { status: 'unavailable', reason: 'The file could not be read.' };
    }
  }
  send({ type: 'result', id, result });
});

// Tells the parent the module and its imports loaded. Until this arrives the
// parent treats any error as "the worker cannot start" and measures inline.
send({ type: 'ready' });
