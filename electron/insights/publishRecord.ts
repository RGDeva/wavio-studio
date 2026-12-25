/**
 * Publish record: what Studio remembers about a publish the server confirmed, so a later question
 * about a collaborator's note ("Did I address Maya's note?") can find the exact local render that
 * version was published from (insights/noteFollowup.ts).
 *
 * Built only from facts Studio already had at publish time: the preview file the manifest named
 * (buildPublishManifestBody in main.ts), the sha256 it sent for that file, and the version id and
 * number the server answered. Nothing is recorded when any part is missing or doubtful: no account
 * (it could not be scoped), no confirmed version id, no preview, or a checksum that is not a sha256.
 * Pure, so the rules are tested.
 */
import type { PublishRecord } from '../db';

export type PublishedPreview = { fileId: string | null; fileName: string; relativePath: string | null; checksum: string | null };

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
