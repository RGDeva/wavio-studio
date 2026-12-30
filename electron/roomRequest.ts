import { createHash } from 'crypto';

const actions = new Set(['live', 'create', 'sync', 'note', 'reply', 'resolve', 'revoke', 'media', 'variation',
  'accept', 'preview', 'approve', 'release', 'stats', 'revoke-release', 'contribute']);

export async function roomRequest(base: string, token: string, input: Record<string, unknown>, send = fetch) {
  if (!input || typeof input.action !== 'string') return { status: 400 };
  const { action, projectId, versionId, trackingId, allowDownload } = input;
  const headers: Record<string, string> = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  let body = input;
  let endpoint = '/desktop?_route=room';
  if (action === 'review' || action === 'revoke-review') {
    endpoint = '/desktop';
    headers['X-Desktop-Action'] = action === 'review' ? 'create-project-link' : 'revoke-project-link';
    if (action === 'review' && (!projectId || !versionId)) return { status: 400 };
    body = action === 'review' ? { projectId, versionId, reviewPrivate: true, collaboratorMode: 'comment',
      previewEnabled: true, allowDownload: allowDownload === true } : { trackingId };
  } else if (!actions.has(action)) return { status: 400 };
  const audio = action === 'media' || action === 'preview';
  try {
    const response = await send(base + endpoint, { method: 'POST', headers, body: JSON.stringify(body),
      redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(audio ? 60000 : 8000) });
    if (!response.ok) return { status: response.status };
    if (!audio) return { status: response.status, data: response.status === 204 ? {} : await response.json() };
    const bytes = await response.arrayBuffer();
    const sha256 = createHash('sha256').update(Buffer.from(bytes)).digest('hex');
    const expected = response.headers.get('x-sha256');
    if (!bytes.byteLength || (expected && sha256 !== expected) || (action === 'preview' && !expected)) return { status: 422 };
    return { status: 200, data: { bytes, sha256, assetId: response.headers.get('x-asset-id') } };
  } catch { return { status: 0 }; }
}
