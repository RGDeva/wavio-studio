/**
 * Disk side of Session Report, Electron-free so tests run it against temporary folders.
 *
 * - planReportTarget: read-only. Checks that "<project folder>/Wavi Notes" is safe to write
 *   into and picks a file name that does not exist yet.
 * - writeReportFile: runs only after the caller consumed an approval token. Creates the
 *   folder if needed, never overwrites (a taken name gets " (2)", " (3)", ...), then reads
 *   the file back and compares SHA-256 before anything is reported.
 *
 * "Wavi Notes" must be a real folder inside the project folder. A symlink there is refused,
 * even one that points back inside the project: Studio never follows a link it did not make.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const NOTES_FOLDER = 'Wavi Notes';
/** Name attempts before giving up; 99 reports in one minute is not a real session. */
const MAX_NAME_ATTEMPTS = 99;
/** Far above MAX_REPORT_LINES of text; a guard against writing something that is not a report. */
export const MAX_REPORT_BYTES = 256 * 1024;

export type ReportFileFailure = { status: 'denied' | 'unavailable' | 'failed'; reason: string };

export const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

const pad = (value: number) => String(value).padStart(2, '0');

/** "Session 2026-12-24 1808.md", local time, or "Session 2026-12-24 1808 (2).md" for later attempts. */
export function reportFileName(at: Date, attempt = 1): string {
  const stamp = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}${pad(at.getMinutes())}`;
  return `Session ${stamp}${attempt > 1 ? ` (${attempt})` : ''}.md`;
}

const REPORT_NAME = /^Session \d{4}-\d{2}-\d{2} \d{4}(?: \((\d{1,2})\))?\.md$/;

function within(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function realpathOrNull(target: string): string | null {
  try { return fs.realpathSync(target); } catch { return null; }
}

/**
 * The notes folder for a project folder, checked: the project folder exists, and "Wavi Notes"
 * is either absent or a real directory whose real path stays inside the project folder.
 */
export function notesFolder(projectFolder: string): { root: string; folder: string; exists: boolean } | ReportFileFailure {
  const root = realpathOrNull(projectFolder);
  if (!root) return { status: 'unavailable', reason: 'The project folder is not on disk.' };
  const folder = path.join(root, NOTES_FOLDER);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { root, folder, exists: false };
    return { status: 'unavailable', reason: `Studio could not read the ${NOTES_FOLDER} folder.` };
  }
  if (stat.isSymbolicLink()) {
    return { status: 'denied', reason: `${NOTES_FOLDER} in the project folder is a link. Studio writes session notes only into a real folder inside the project folder. Nothing was written.` };
  }
  if (!stat.isDirectory()) return { status: 'denied', reason: `${NOTES_FOLDER} in the project folder is a file, not a folder. Nothing was written.` };
  const real = realpathOrNull(folder);
  if (!real || !within(root, real)) return { status: 'denied', reason: `${NOTES_FOLDER} resolves outside the project folder. Nothing was written.` };
  return { root, folder: real, exists: true };
}

/** Read-only: where the report would go, with a name that is free right now. */
export function planReportTarget(projectFolder: string, at: Date): { fileName: string; filePath: string } | ReportFileFailure {
  const notes = notesFolder(projectFolder);
  if ('status' in notes) return notes;
  for (let attempt = 1; attempt <= MAX_NAME_ATTEMPTS; attempt++) {
    const fileName = reportFileName(at, attempt);
    if (!notes.exists || !fs.existsSync(path.join(notes.folder, fileName))) return { fileName, filePath: path.join(notes.folder, fileName) };
  }
  return { status: 'failed', reason: 'Too many session reports with this time already exist in Wavi Notes.' };
}

/** "Session 2026-12-24 1808 (2).md" -> "Session 2026-12-24 1808 (3).md". */
function nextName(fileName: string): string {
  const match = REPORT_NAME.exec(fileName)!;
  const attempt = match[1] ? Number(match[1]) + 1 : 2;
  return fileName.replace(/(?: \(\d{1,2}\))?\.md$/, ` (${attempt}).md`);
}

/**
 * Writes the approved Markdown. Never overwrites: O_EXCL on every attempt, which also refuses
 * to follow a symlink planted at the file name. Verifies by reading the file back.
 */
export async function writeReportFile(projectFolder: string, approved: { fileName: string; content: string; sha256: string }):
  Promise<{ filePath: string; fileName: string; sha256: string; bytes: number } | ReportFileFailure> {
  if (path.basename(approved.fileName) !== approved.fileName || !REPORT_NAME.test(approved.fileName)) {
    return { status: 'denied', reason: 'The approved file name is not allowed.' };
  }
  const bytes = Buffer.from(approved.content, 'utf8');
  if (bytes.length > MAX_REPORT_BYTES) return { status: 'denied', reason: 'The report is too large to write.' };
  if (sha256(bytes) !== approved.sha256) return { status: 'denied', reason: 'The report changed since you approved it. Nothing was written.' };

  let notes = notesFolder(projectFolder);
  if ('status' in notes) return notes;
  if (!notes.exists) {
    try {
      await fs.promises.mkdir(notes.folder, { mode: 0o755 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return { status: 'failed', reason: `Studio could not create the ${NOTES_FOLDER} folder in the project folder.` };
    }
    // Check again: something may have put a link there between the check and the mkdir.
    notes = notesFolder(projectFolder);
    if ('status' in notes) return notes;
    if (!notes.exists) return { status: 'failed', reason: `Studio could not create the ${NOTES_FOLDER} folder in the project folder.` };
  }

  let fileName = approved.fileName;
  let filePath = '';
  for (let attempt = 0; ; attempt++) {
    if (attempt >= MAX_NAME_ATTEMPTS) return { status: 'failed', reason: 'Too many session reports with this time already exist in Wavi Notes. Nothing was written.' };
    filePath = path.join(notes.folder, fileName);
    try {
      await fs.promises.writeFile(filePath, bytes, { flag: 'wx', mode: 0o644 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return { status: 'failed', reason: 'Studio could not write the report into the Wavi Notes folder.' };
      fileName = nextName(fileName);
    }
  }

  // Verify what is on disk, not what we meant to write.
  let readBack: Buffer;
  try {
    readBack = await fs.promises.readFile(filePath);
  } catch {
    return { status: 'failed', reason: `Studio wrote ${fileName} but could not read it back. Check the Wavi Notes folder.` };
  }
  const onDisk = sha256(readBack);
  if (onDisk !== approved.sha256) {
    return { status: 'failed', reason: `${fileName} did not verify after writing. It may be incomplete; delete it and ask again.` };
  }
  return { filePath, fileName, sha256: onDisk, bytes: readBack.length };
}
