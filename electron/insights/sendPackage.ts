/**
 * Send package: the local half of "Prepare v5 for Maya", "Get Glass Harbor ready to send to Maya",
 * "Package the mix for Maya".
 *
 * Wavi has no send endpoint, so this never sends, uploads or publishes anything. After the producer
 * approves the preview (the executor's single-use approval token, as for session notes and plugin
 * recipes), it creates one folder inside the project folder:
 *
 *   <project folder>/Wavi Outbox/<YYYY-MM-DD> <Author or "Send">/
 *     <the newest full render>  a byte copy, checked by sha256 against the source after copying
 *     Reply draft.txt           draft_note_reply's text, only when a collaborator was named and has a note
 *     Send checklist.txt        send_readiness's lines as the summary words them, "not checked" lines included
 *
 * The render is the one send_readiness picks (pickSendRender). The original is only read: never moved,
 * renamed or changed. Nothing is ever overwritten or deleted: a taken folder name gets " (2)", " (3)",
 * files are created with O_EXCL, and a failure part way leaves what was written in place and says so.
 *
 * The folder must stay inside the project folder: the project folder is resolved with symlinks, a
 * "Wavi Outbox" that is a link or a file is refused (Studio never follows a link it did not make), and
 * every folder it creates is checked again after mkdir. A project folder that cannot be resolved, is
 * read-only, or lacks room for the copy plus SPACE_MARGIN_BYTES is refused before anything is written.
 *
 * Files in Wavi Outbox are not new renders. The watcher (watcher.ts) and discovery and folder rescan
 * (discovery.ts) skip the outbox folder directly inside a project folder (isOutboxFolder, isInOutbox), so
 * Bounce Insight, the follow-up hint, Stem Insight and Take Insight never see the copy, and it is never
 * imported, queued for upload or analysed as a new file. A "Wavi Outbox" anywhere else is an ordinary folder.
 *
 * Electron-free, with the disk checks injectable, so tests run it against temporary folders.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { KNOWN_DAW_PROJECT_EXTENSIONS } from '../adapters';
import type { ReplyDraft } from './noteReplyDraft';

export const OUTBOX_FOLDER = 'Wavi Outbox';
export const REPLY_FILE = 'Reply draft.txt';
export const CHECKLIST_FILE = 'Send checklist.txt';
/** Room left on the disk after the copy, so preparing a package never fills it. */
export const SPACE_MARGIN_BYTES = 64 * 1024 * 1024;
/** Folder name attempts before giving up; 99 packages for one person in a day is not a real session. */
const MAX_NAME_ATTEMPTS = 99;
export const NOTHING_SENT = 'Nothing was sent.';

type Failure = { status: 'denied' | 'unavailable' | 'failed' | 'not_found' | 'ambiguous'; reason: string; evidence?: string[] };

// One case rule everywhere (watcher, discovery, publish exclusion): macOS and Windows folders are case-insensitive.
const OUTBOX_NAME = /^wavi outbox$/i;
const MENTIONS_OUTBOX = /wavi outbox/i;
const PROJECT_FOLDER_TTL_MS = 5_000;
const projectFolderCache = new Map<string, { at: number; holds: boolean }>();

/**
 * True when the folder directly holds a DAW project (a file such as .als, or a package such as .logicx).
 * Read synchronously because the watcher's ignore rule is synchronous; it is asked only about the parent of a
 * folder named Wavi Outbox, and briefly cached so a burst of events reads it once.
 */
export function holdsProject(folder: string, now = Date.now()): boolean {
  const cached = projectFolderCache.get(folder);
  if (cached && now - cached.at < PROJECT_FOLDER_TTL_MS) return cached.holds;
  let holds = false;
  try {
    holds = fs.readdirSync(folder).some(name => KNOWN_DAW_PROJECT_EXTENSIONS.has(path.extname(name).toLowerCase()));
  } catch { holds = false; }
  if (projectFolderCache.size > 256) projectFolderCache.clear();
  projectFolderCache.set(folder, { at: now, holds });
  return holds;
}

/** The folder prepare_send_package writes into: named Wavi Outbox and directly inside a project folder. */
export function isOutboxFolder(folder: string): boolean {
  return path.isAbsolute(folder) && OUTBOX_NAME.test(path.basename(folder)) && holdsProject(path.dirname(folder));
}

/**
 * True for an absolute path that is a project's Wavi Outbox, a package folder in it, or a file in a package
 * (packages are flat). A relative path is never treated as the outbox: without its root there is no project.
 */
export function isInOutbox(filePath: string): boolean {
  if (!path.isAbsolute(filePath) || !MENTIONS_OUTBOX.test(filePath)) return false;
  let current = path.normalize(filePath);
  for (let up = 0; up < 3; up++) {
    if (isOutboxFolder(current)) return true;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return false;
}

const sha256Text = (text: string) => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');

/** Streaming sha256 of a file, or null when it cannot be read. */
export function sha256File(filePath: string): Promise<string | null> {
  return new Promise(resolve => {
    const hash = createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => resolve(null));
    stream.on('data', chunk => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

// Control, format (bidi marks, zero-width joiners, soft hyphen), private-use, unassigned, lone surrogate and
// default-ignorable characters: invisible in Finder, so a name could look like another person's.
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu;
// Path and reserved characters, and slash look-alikes that would read as a folder boundary.
const RESERVED_CHARS = /[/\\:*?"<>|\u2215\u2044\u29f5\u29f8\u29f9\u2216]/gu;
const RESERVED_NAME = /^(?:con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(?:\..*)?$/i;
const MAX_FOLDER_PART = 64;
// Folder names are limited to 255 UTF-8 bytes; the date, " (99)" and this leave room to spare.
const MAX_FOLDER_PART_BYTES = 200;
const trimEdges = (text: string) => text.trim().replace(/^[.\s]+/u, '').replace(/[.\s]+$/u, '');

/**
 * An author as a folder name part: NFKC (which also composes to NFC, and folds full-width "．．／" into dots and a
 * slash that are then removed), no path separators or look-alikes, no invisible or bidi characters, no lone
 * surrogates, no leading or trailing dots or spaces, at most 64 characters counted by code point (and 200 bytes), and a
 * Windows device name ("CON") gets a trailing underscore. Empty when nothing is left.
 */
export function safeFolderPart(author: string | undefined): string {
  if (!author) return '';
  const cleaned = trimEdges(author.normalize('NFKC').replace(INVISIBLE, '').replace(RESERVED_CHARS, '').replace(/\s+/gu, ' '));
  const points = Array.from(cleaned).slice(0, MAX_FOLDER_PART);
  while (points.length && Buffer.byteLength(points.join(''), 'utf8') > MAX_FOLDER_PART_BYTES) points.pop();
  const part = trimEdges(points.join(''));
  return RESERVED_NAME.test(part) ? `${part}_` : part;
}

const pad = (value: number) => String(value).padStart(2, '0');
/** "2026-12-25 Maya", local date; "2026-12-25 Send" with no collaborator. */
export function packageFolderBase(at: Date, author?: string): string {
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${safeFolderPart(author) || 'Send'}`;
}
const attemptName = (base: string, attempt: number) => (attempt > 1 ? `${base} (${attempt})` : base);
const FOLDER_BASE = /^\d{4}-\d{2}-\d{2} (.+)$/su;
/** The folder base packageFolderBase builds: a date, a space and a part safeFolderPart leaves unchanged. */
const allowedFolderBase = (base: string) => {
  const rest = FOLDER_BASE.exec(base)?.[1];
  return !!rest && safeFolderPart(rest) === rest;
};

/** "12.4 MB", "820 KB": what a producer reads; the exact bytes go beside it. */
export function readableSize(bytes: number): string {
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  if (bytes >= 1_000) return `${Math.round(bytes / 1_000)} KB`;
  return `${bytes} bytes`;
}

/** The disk facts the checks need. Injectable: a read-only folder or a full disk cannot be made for root in a test. */
export interface PackageDisk {
  realpath: (target: string) => Promise<string | null>;
  writable: (folder: string) => Promise<boolean>;
  /** Bytes available to this user on the volume holding the folder, or null when it cannot be read. */
  freeBytes: (folder: string) => Promise<number | null>;
}

export const realDisk: PackageDisk = {
  realpath: target => fs.promises.realpath(target).catch(() => null),
  writable: folder => fs.promises.access(folder, fs.constants.W_OK).then(() => true, () => false),
  freeBytes: async folder => {
    try {
      const stats = await fs.promises.statfs(folder);
      return Number(stats.bavail) * Number(stats.bsize);
    } catch { return null; }
  },
};

function within(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

type Outbox = { root: string; folder: string; exists: boolean };

/** The project folder resolved, writable, and "Wavi Outbox" either absent or a real folder inside it. */
async function outboxFolder(projectFolder: string, disk: PackageDisk): Promise<Outbox | Failure> {
  const root = await disk.realpath(projectFolder);
  if (!root) return { status: 'unavailable', reason: 'Studio couldn\u2019t find the project folder on disk, so nothing was written.' };
  if (!(await disk.writable(root))) return { status: 'denied', reason: 'The project folder is read-only, so Studio can\u2019t prepare a send package there. Nothing was written.' };
  const folder = path.join(root, OUTBOX_FOLDER);
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { root, folder, exists: false };
    return { status: 'unavailable', reason: `Studio couldn\u2019t read the ${OUTBOX_FOLDER} folder. Nothing was written.` };
  }
  if (stat.isSymbolicLink()) {
    return { status: 'denied', reason: `${OUTBOX_FOLDER} in the project folder is a link. Studio prepares send packages only in a real folder inside the project folder. Nothing was written.` };
  }
  if (!stat.isDirectory()) return { status: 'denied', reason: `${OUTBOX_FOLDER} in the project folder is a file, not a folder. Nothing was written.` };
  const real = await disk.realpath(folder);
  if (!real || !within(root, real)) return { status: 'denied', reason: `${OUTBOX_FOLDER} resolves outside the project folder. Nothing was written.` };
  return { root, folder: real, exists: true };
}

async function enoughSpace(outbox: Outbox, needBytes: number, disk: PackageDisk): Promise<Failure | null> {
  const free = await disk.freeBytes(outbox.exists ? outbox.folder : outbox.root);
  if (free === null) return { status: 'unavailable', reason: 'Studio couldn\u2019t read how much space is free on the project\u2019s disk, so it didn\u2019t copy anything.' };
  if (free < needBytes + SPACE_MARGIN_BYTES) {
    return { status: 'unavailable', reason: `Not enough free space for the copy: it needs ${readableSize(needBytes)} plus ${readableSize(SPACE_MARGIN_BYTES)} to spare, and ${readableSize(Math.max(0, free))} is free. Nothing was written.` };
  }
  return null;
}

const exists = (target: string) => fs.promises.lstat(target).then(() => true, () => false);

/** Read-only: the checks that would refuse the write, and a folder name that is free right now. */
export async function planPackageTarget(projectFolder: string, folderBase: string, needBytes: number, disk: PackageDisk = realDisk):
  Promise<{ folderName: string } | Failure> {
  const outbox = await outboxFolder(projectFolder, disk);
  if ('status' in outbox) return outbox;
  const space = await enoughSpace(outbox, needBytes, disk);
  if (space) return space;
  for (let attempt = 1; attempt <= MAX_NAME_ATTEMPTS; attempt++) {
    const folderName = attemptName(folderBase, attempt);
    if (!outbox.exists || !(await exists(path.join(outbox.folder, folderName)))) return { folderName };
  }
  return { status: 'failed', reason: `Too many send packages named ${folderBase} already exist in ${OUTBOX_FOLDER}.` };
}

type FolderId = { dev: number; ino: number };
const identity = (folder: string): Promise<FolderId | null> =>
  fs.promises.lstat(folder).then(stat => (stat.isDirectory() && !stat.isSymbolicLink() ? { dev: stat.dev, ino: stat.ino } : null), () => null);
/** Still a real folder (not a link) with the same identity, and still resolving to the same real path. */
async function sameFolder(folder: string, expected: FolderId, realPath: string, disk: PackageDisk): Promise<boolean> {
  const now = await identity(folder);
  return !!now && now.dev === expected.dev && now.ino === expected.ino && (await disk.realpath(folder)) === realPath;
}

export type ApprovedPackage = {
  folderBase: string;
  render: { filePath: string; fileName: string; size: number; sha256: string };
  texts: Array<{ fileName: string; content: string; sha256: string }>;
};
export type WrittenPackage = {
  folderName: string; folderPath: string; renderPath: string;
  files: Array<{ fileName: string; bytes: number; sha256: string }>;
};

/**
 * Writes the approved package. Runs only after the caller consumed an approval token. The source is
 * hashed again first (a render that changed since the preview is refused before anything is created),
 * then every folder and file is created exclusively and verified by reading it back.
 */
export async function writeSendPackage(projectFolder: string, approved: ApprovedPackage,
  deps: { disk?: PackageDisk; hash?: (filePath: string) => Promise<string | null> } = {}): Promise<WrittenPackage | Failure> {
  const disk = deps.disk ?? realDisk;
  const hash = deps.hash ?? sha256File;
  const { render } = approved;
  if (!allowedFolderBase(approved.folderBase)) {
    return { status: 'denied', reason: 'The approved folder name is not allowed.' };
  }
  if (path.basename(render.fileName) !== render.fileName || !render.fileName || /^\.+$/.test(render.fileName)) {
    return { status: 'denied', reason: 'The approved file name is not allowed.' };
  }
  for (const text of approved.texts) {
    if (![REPLY_FILE, CHECKLIST_FILE].includes(text.fileName) || sha256Text(text.content) !== text.sha256) {
      return { status: 'denied', reason: 'The package changed since you approved it. Nothing was written.' };
    }
  }
  const before = await hash(render.filePath);
  if (before !== render.sha256) {
    return { status: 'denied', reason: `${render.fileName} changed or can\u2019t be read since you approved the package. Nothing was written; ask again.` };
  }

  let outbox = await outboxFolder(projectFolder, disk);
  if ('status' in outbox) return outbox;
  // Identity of an existing Wavi Outbox as checked, before anything else waits on the disk.
  let outboxId = outbox.exists ? await identity(outbox.folder) : null;
  const textBytes = approved.texts.reduce((sum, text) => sum + Buffer.byteLength(text.content, 'utf8'), 0);
  const space = await enoughSpace(outbox, render.size + textBytes, disk);
  if (space) return space;
  if (!outbox.exists) {
    try {
      await fs.promises.mkdir(outbox.folder, { mode: 0o755 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return { status: 'failed', reason: `Studio couldn\u2019t create the ${OUTBOX_FOLDER} folder in the project folder. Nothing was written.` };
    }
    // Check again: something may have put a link there between the check and the mkdir.
    outbox = await outboxFolder(projectFolder, disk);
    if ('status' in outbox) return outbox;
    if (!outbox.exists) return { status: 'failed', reason: `Studio couldn\u2019t create the ${OUTBOX_FOLDER} folder in the project folder. Nothing was written.` };
    outboxId = await identity(outbox.folder);
  }

  // Node has no openat(), so every write goes by path. To catch a folder swapped for a link (or for another
  // folder) by something else with write access to the project folder, Studio records the identity of
  // Wavi Outbox and of the package folder it made, holds the package folder open, and checks both again right
  // before each write and each written file right after. A swap in the instant between a check and the write
  // cannot be closed from Node; the check after the write then reports it rather than calling the package good.
  const outboxFolderPath = outbox.folder;
  if (!outboxId) return { status: 'denied', reason: `${OUTBOX_FOLDER} is not a real folder inside the project folder. Nothing was written.` };
  const checkedOutbox = outboxId;
  const outboxUnchanged = async () => sameFolder(outboxFolderPath, checkedOutbox, outboxFolderPath, disk);

  let folderName = '';
  let folderPath = '';
  for (let attempt = 1; ; attempt++) {
    if (attempt > MAX_NAME_ATTEMPTS) return { status: 'failed', reason: `Too many send packages named ${approved.folderBase} already exist in ${OUTBOX_FOLDER}. Nothing was written.` };
    folderName = attemptName(approved.folderBase, attempt);
    folderPath = path.join(outboxFolderPath, folderName);
    if (!(await outboxUnchanged())) {
      return { status: 'denied', reason: `${OUTBOX_FOLDER} changed while Studio was preparing the package (it is no longer the same real folder inside the project folder). Nothing was written.` };
    }
    try {
      await fs.promises.mkdir(folderPath, { mode: 0o755 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return { status: 'failed', reason: `Studio couldn\u2019t create ${OUTBOX_FOLDER}/${folderName}. Nothing was written.` };
    }
  }
  const where = `${OUTBOX_FOLDER}/${folderName}`;
  const notReal: Failure = { status: 'denied', reason: `${where} is not a real folder inside the project folder, so Studio wrote nothing into it.` };
  // Opened without following a link, so the handle is the folder mkdir made, or nothing.
  const handle = await fs.promises.open(folderPath, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0)).catch(() => null);
  if (!handle) return notReal;
  try {
    const opened = await handle.stat().catch(() => null);
    const made = opened?.isDirectory() ? await disk.realpath(folderPath) : null;
    if (!opened || !made || !within(outboxFolderPath, made) || !(await outboxUnchanged())
        || !(await sameFolder(folderPath, { dev: opened.dev, ino: opened.ino }, made, disk))) return notReal;
    const packageId = { dev: opened.dev, ino: opened.ino };

    const files: WrittenPackage['files'] = [];
    const partial = (reason: string): Failure => ({ status: 'failed',
      reason: `${reason}${files.length ? ` Already in ${where}: ${files.map(file => file.fileName).join(', ')}.` : ` ${where} is empty.`} Studio deleted nothing.`,
      evidence: files.map(file => `${file.fileName} | ${file.bytes} bytes | sha256 ${file.sha256}`) });
    const swapped = (fileName: string) => partial(`${where} changed while Studio was writing it (it is no longer the folder Studio made), so Studio did not write ${fileName}.`);
    const unchanged = async () => (await outboxUnchanged()) && sameFolder(folderPath, packageId, made, disk);
    // A written file must be a plain file in the folder Studio made, not reached through a link.
    const landed = async (filePath: string) => {
      const stat = await fs.promises.lstat(filePath).catch(() => null);
      return !!stat && stat.isFile() && (await disk.realpath(filePath)) === filePath && (await unchanged());
    };

    // 1. The render: a byte copy that refuses an existing name, then hashed and compared with the source.
    const renderPath = path.join(made, render.fileName);
    if (!(await unchanged())) return swapped(render.fileName);
    try {
      await fs.promises.copyFile(render.filePath, renderPath, fs.constants.COPYFILE_EXCL);
    } catch {
      return partial(`Studio couldn\u2019t copy ${render.fileName} into ${where}.`);
    }
    if (!(await landed(renderPath))) return partial(`${where} changed while Studio copied ${render.fileName} into it, so Studio can\u2019t say where the copy went. Don\u2019t send it.`);
    const copied = await hash(renderPath);
    const copiedSize = await fs.promises.stat(renderPath).then(stat => stat.size, () => -1);
    if (copied !== render.sha256) {
      return { status: 'failed', reason: `The copy of ${render.fileName} in ${where} doesn\u2019t match the original (sha256 ${copied ? copied.slice(0, 12) : 'unreadable'}, expected ${render.sha256.slice(0, 12)}). Don\u2019t send it; delete it and ask again. Studio deleted nothing.` };
    }
    files.push({ fileName: render.fileName, bytes: copiedSize, sha256: copied });

    // 2. The texts, exactly the bytes the producer saw in the preview.
    for (const text of approved.texts) {
      const filePath = path.join(made, text.fileName);
      if (!(await unchanged())) return swapped(text.fileName);
      try {
        await fs.promises.writeFile(filePath, text.content, { encoding: 'utf8', flag: 'wx', mode: 0o644 });
      } catch {
        return partial(`Studio couldn\u2019t write ${text.fileName} into ${where}.`);
      }
      if (!(await landed(filePath))) return partial(`${where} changed while Studio wrote ${text.fileName}, so Studio can\u2019t say where it went.`);
      const readBack = await fs.promises.readFile(filePath).catch(() => null);
      const onDisk = readBack ? createHash('sha256').update(readBack).digest('hex') : null;
      if (!readBack || onDisk !== text.sha256) return partial(`${text.fileName} in ${where} didn\u2019t verify after writing.`);
      files.push({ fileName: text.fileName, bytes: readBack.length, sha256: onDisk });
    }
    return { folderName, folderPath: made, renderPath, files };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** What send_readiness returns that the package needs. */
export type ReadinessForPackage = {
  checklist: string[];
  collaborator?: string;
  render: { filePath: string; fileName: string; checksum: string | null };
};

export interface SendPackageDeps {
  /** send_readiness for the same project, author and version, as the desktop runs it. */
  readiness: () => Promise<ReadinessForPackage | Failure>;
  /** draft_note_reply for the named collaborator; absent when nobody was named. */
  draft?: () => Promise<ReplyDraft | Failure>;
  size: (filePath: string) => Promise<number | null>;
  disk?: PackageDisk;
  current: () => boolean;
  now: () => number;
}

export type SendPackagePlan = {
  approved: ApprovedPackage;
  folderName: string;
  /** The preview's question, listing everything that would be written. */
  summary: string;
  /** One line per folder and file, then the exact text of each text file. */
  document: string;
  /** Only a name Studio matched to a note author: what the receipt reports and a pronoun may bind to. */
  collaborator?: string;
  /** Who the package is for as said (the verified name when there is one): the folder and the receipt's words. */
  recipient?: string;
};

/** Local date and time a person reads, for the checklist's first line. */
const stamp = (at: number) => new Date(at).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });

/** Read-only: gathers the checklist and the draft, checks the disk and builds the preview. Writes nothing. */
export async function planSendPackage(deps: SendPackageDeps, input: { projectName: string; projectFolder: string; author?: string }): Promise<SendPackagePlan | Failure> {
  const changed: Failure = { status: 'denied', reason: 'The Studio session changed.' };
  const readiness = await deps.readiness();
  if (!deps.current()) return changed;
  if ('status' in readiness) return readiness;
  const { render } = readiness;
  if (!render.checksum) return { status: 'unavailable', reason: `Wavi couldn\u2019t read ${render.fileName}, so there is nothing to copy. Nothing was written.` };
  const size = await deps.size(render.filePath);
  if (!deps.current()) return changed;
  if (size === null) return { status: 'unavailable', reason: `Wavi couldn\u2019t read the size of ${render.fileName}, so it won\u2019t copy it. Nothing was written.` };

  let reply: string | null = null;
  let noReply: string | null = null;
  let draftAuthor: string | undefined;
  if (deps.draft) {
    const drafted = await deps.draft();
    if (!deps.current()) return changed;
    if ('status' in drafted) {
      if (drafted.status === 'denied' || drafted.status === 'ambiguous') return drafted;
      noReply = drafted.reason.replace(/\.$/, '');
    } else if (drafted.measuredFileName && drafted.measuredFileName !== render.fileName) {
      // The draft would describe another render than the one in the folder; leave it out rather than mislead.
      noReply = `the reply draft Wavi could word talks about ${drafted.measuredFileName}, not ${render.fileName}`;
      draftAuthor = drafted.collaborator;
    } else {
      reply = `${drafted.draft}\n`;
      draftAuthor = drafted.collaborator;
    }
  }
  // Only a name Studio matched to a note author is the collaborator: the receipt carries it and a later "she"
  // binds to it. A typed name nobody has notes under still names the folder and the preview, as said.
  const collaborator = readiness.collaborator ?? draftAuthor;
  const author = collaborator ?? (input.author?.trim() || undefined);
  const checklist = [
    `Send checklist for ${render.fileName} (${input.projectName}), from Wavi Studio on ${stamp(deps.now())}.`,
    '',
    ...readiness.checklist,
    '',
    'Wavi prepared this folder on this computer. Nothing was sent or uploaded.',
  ].join('\n') + '\n';
  const texts = [
    ...(reply ? [{ fileName: REPLY_FILE, content: reply, sha256: sha256Text(reply) }] : []),
    { fileName: CHECKLIST_FILE, content: checklist, sha256: sha256Text(checklist) },
  ];
  const folderBase = packageFolderBase(new Date(deps.now()), author);
  const textBytes = texts.reduce((sum, text) => sum + Buffer.byteLength(text.content, 'utf8'), 0);
  const target = await planPackageTarget(input.projectFolder, folderBase, size + textBytes, deps.disk ?? realDisk);
  if (!deps.current()) return changed;
  if ('status' in target) return target;
  const where = `${OUTBOX_FOLDER}/${target.folderName}/`;
  const renderLine = `${render.fileName} (a copy of the newest full render, ${readableSize(size)}; the original is not moved or changed)`;
  const fileList = [renderLine, ...texts.map(text => text.fileName)];
  const summary = `Prepare ${render.fileName}${author ? ` for ${author}` : ''} in ${input.projectName}\u2019s project folder? Studio would create ${where} with ${fileList.length} files: `
    + `${fileList.join(', ')}. ${noReply ? `No ${REPLY_FILE}: ${noReply}. ` : ''}Send check: ${readiness.checklist[0]} Nothing is sent or uploaded.`;
  const document = [
    `folder | ${where}`,
    `${render.fileName} | copy of the newest full render | ${readableSize(size)} (${size} bytes) | sha256 ${render.checksum.slice(0, 12)}`,
    ...texts.flatMap(text => [`${text.fileName} | ${Buffer.byteLength(text.content, 'utf8')} bytes:`, text.content]),
    ...(noReply ? [`not included | ${REPLY_FILE} | ${noReply}`] : []),
  ].join('\n');
  return {
    approved: { folderBase, render: { filePath: render.filePath, fileName: render.fileName, size, sha256: render.checksum }, texts },
    folderName: target.folderName, summary, document, ...(collaborator ? { collaborator } : {}), ...(author ? { recipient: author } : {}),
  };
}

/** The receipt after a verified write. Names only, no paths. `recipient` is who it is for, as the preview said. */
export function sendPackageReceipt(written: WrittenPackage, approved: ApprovedPackage, recipient?: string): { summary: string; evidence: string[] } {
  const where = `${OUTBOX_FOLDER}/${written.folderName}`;
  const renamed = written.folderName !== approved.folderBase ? ` ${approved.folderBase} already existed, so Studio used ${written.folderName}.` : '';
  return {
    summary: `Prepared ${approved.render.fileName}${recipient ? ` for ${recipient}` : ''} in ${OUTBOX_FOLDER}. ${NOTHING_SENT}`
      + ` The copy\u2019s sha256 matches the original (${approved.render.sha256.slice(0, 12)}). ${where} holds ${written.files.map(file => file.fileName).join(', ')}.${renamed}`,
    evidence: [
      `folder | ${where}`,
      ...written.files.map(file => `${file.fileName} | ${file.bytes} bytes | sha256 ${file.sha256}`),
      `copy verified | ${approved.render.fileName} sha256 ${approved.render.sha256} matches the original: the original was hashed before copying and the copy after`,
      `not sent | ${NOTHING_SENT} Nothing was uploaded or published, and the original was not moved or changed.`,
    ],
  };
}
