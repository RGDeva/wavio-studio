/**
 * Publish record: what Studio remembers about a publish the server confirmed, so a later question
 * about a collaborator's note ("Did I address Maya's note?") can find the exact local render that
 * version was published from (insights/noteFollowup.ts).
 *
 * Built only from facts Studio already had at publish time: the preview file the manifest named
 * (buildPublishManifestBody in main.ts), the sha256 it sent for that file, and the version id and
 * number the server answered. Nothing is recorded when any part is missing or doubtful: no account
 * (it could not be scoped), no confirmed version id, no preview, or a checksum that is not a sha256.
 * Nothing is recorded either when the server did not make a new version from this manifest: an
 * "already up to date" answer (`skipped`, or `created: false`) names an existing version that may have
 * been published from other audio, from another computer or before Studio kept these records.
 * publishRecordFor is pure, so the rules are tested; confirmedPublishRecord adds the one disk check.
 */
import type { PublishRecord } from '../db';

export type PublishedPreview = {
  fileId: string | null; fileName: string; relativePath: string | null; checksum: string | null;
  /** Absolute path, main-side only, so the file can be hashed again before it is recorded. Never stored. */
  filePath?: string | null;
};

const SHA256 = /^[a-f0-9]{64}$/;

export function publishRecordFor(input: {
  accountId: string | null;
  projectId: string;
  preview: PublishedPreview | null;
  /** The publish answer as main.ts reads it. Untrusted shape. */
  result: unknown;
  now: number;
}): PublishRecord | null {
  const { accountId, projectId, preview } = input;
  const result = input.result && typeof input.result === 'object' ? input.result as Record<string, unknown> : null;
  if (!accountId || !projectId || !preview || !result || result.error) return null;
  // Only a version this publish created: a deduplicated answer is somebody else's audio as far as Studio knows.
  if (result.skipped === true || result.created === false) return null;
  const versionId = typeof result.versionId === 'string' && result.versionId.trim() ? result.versionId.trim() : null;
  if (!versionId) return null;
  const checksum = preview.checksum?.toLowerCase() ?? '';
  if (!SHA256.test(checksum)) return null;
  // The manifest's relative path, which never leaves the project folder (safeRelativePath).
  const relativePath = preview.relativePath?.trim() ?? '';
  if (!relativePath || relativePath.split(/[\\/]/).some(part => part === '..') || /^([\\/]|[A-Za-z]:)/.test(relativePath)) return null;
  const fileName = preview.fileName.trim().split(/[\\/]/).filter(Boolean).pop() ?? '';
  if (!fileName) return null;
  const versionNumber = typeof result.versionNumber === 'number' && Number.isSafeInteger(result.versionNumber) && result.versionNumber > 0
    ? result.versionNumber : null;
  return {
    account_id: accountId, version_id: versionId, project_id: projectId, version_number: versionNumber,
    preview_file_id: preview.fileId, preview_relative_path: relativePath, preview_file_name: fileName,
    preview_checksum: checksum, published_at: new Date(input.now).toISOString(),
  };
}

/**
 * The record, only when the preview file on disk still hashes to the sha256 the manifest sent. The
 * file index keeps a row 'synced' when a same-size render is copied over the file with its modified
 * time preserved, so the manifest's checksum alone can describe bytes that were never uploaded; the
 * hash here is the last chance to notice before the record claims them. Null when it cannot be read.
 */
export async function confirmedPublishRecord(
  input: Parameters<typeof publishRecordFor>[0] & { hash: (filePath: string) => Promise<string | null> },
): Promise<PublishRecord | null> {
  const record = publishRecordFor(input);
  const filePath = input.preview?.filePath;
  if (!record || !filePath) return null;
  let onDisk: string | null;
  try { onDisk = await input.hash(filePath); } catch { return null; }
  return onDisk?.toLowerCase() === record.preview_checksum ? record : null;
}

/**
 * send_readiness's "already published?" read. Records are scoped to an account, so without a known account
 * id (signed out, or the session token restored before the account id arrived) the answer is unknown, not
 * "never published": undefined, which send_readiness reports as not checked.
 */
export function publishedAsForAccount<T>(accountId: string | null | undefined, read: (accountId: string) => T[]): T[] | undefined {
  return accountId ? read(accountId) : undefined;
}
