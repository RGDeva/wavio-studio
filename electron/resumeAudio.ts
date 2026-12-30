const chunkSize = 6 * 1024 * 1024;
const interrupted = new Map<string, { url: URL; expires: number }>();

type Source = {
  identity?: string;
  size: number;
  read(start: number, end: number): Promise<BodyInit>;
  progress?(sent: number, total: number): void;
  signal?: AbortSignal;
};

// Return false only before any bytes were sent, for legacy PUT-only storage.
export async function resumeAudio(url: string, path: string, token: string | undefined, source: Source) {
  if (source.size <= chunkSize || !token || !path) return false;
  const signed = new URL(url);
  if (!signed.pathname.startsWith('/storage/v1/object/upload/sign/')) return false;
  const endpoint = new URL('/storage/v1/upload/resumable/sign', signed);
  const metadata = Object.entries({
    bucketName: 'audio-files', objectName: path, contentType: 'application/octet-stream', cacheControl: '3600',
  }).map(([key, value]) => key + ' ' + btoa(Array.from(new TextEncoder().encode(value), b => String.fromCharCode(b)).join(''))).join(',');

  async function request(target: URL, method: string, headers: Record<string, string>, body?: BodyInit) {
    const timeout = AbortSignal.timeout(300_000);
    return fetch(target, {
      method, body, redirect: 'error', cache: 'no-store',
      signal: source.signal ? AbortSignal.any([source.signal, timeout]) : timeout,
      headers: { 'Tus-Resumable': '1.0.0', 'x-signature': token!, ...headers },
    });
  }

  const key = JSON.stringify([endpoint.origin, path, source.size, source.identity]);
  const previous = source.identity && interrupted.get(key);
  interrupted.delete(key);
  let session: URL | undefined;
  let offset = 0;
  function checkedOffset(head: Response, end: number) {
    const value = head.headers.get('Upload-Offset');
    const next = Number(value);
    if (!head.ok || !value || !Number.isSafeInteger(next) || next < offset || next > end ||
        Number(head.headers.get('Upload-Length')) !== source.size) {
      throw new Error('Cannot verify upload offset');
    }
    return next;
  }
  if (previous && previous.expires > Date.now()) {
    const head = await request(previous.url, 'HEAD', {});
    if (![404, 410].includes(head.status)) {
      offset = checkedOffset(head, source.size);
      session = previous.url;
      source.progress?.(offset, source.size);
    }
  }
  if (!session) {
    const created = await request(endpoint, 'POST', {
      'Upload-Length': String(source.size), 'Upload-Metadata': metadata,
    });
    if ([404, 405, 501].includes(created.status)) return false;
    const location = created.headers.get('location');
    if (created.status !== 201 || !location) throw new Error('Upload session failed: HTTP ' + created.status);
    session = new URL(location, endpoint);
    if (session.origin !== endpoint.origin || !session.pathname.startsWith(endpoint.pathname + '/')) {
      throw new Error('Invalid upload session');
    }
  }

  try {
    await transfer(session);
  } catch (error) {
    if (source.identity && !source.signal?.aborted) {
      if (interrupted.size >= 32) interrupted.delete(interrupted.keys().next().value!);
      interrupted.set(key, { url: session, expires: Date.now() + 30 * 60_000 });
    }
    throw error;
  }
  return true;

  async function transfer(session: URL) {
    let retries = 0;
    while (offset < source.size) {
      source.signal?.throwIfAborted();
      const end = Math.min(offset + chunkSize, source.size);
      const body = await source.read(offset, end);
      const response = await request(session, 'PATCH', {
        'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': String(offset),
      }, body).catch(() => null);
      source.signal?.throwIfAborted();
      let next: number;
      if (response?.status === 204) {
        next = Number(response.headers.get('Upload-Offset'));
        if (next !== end) throw new Error('Incorrect upload acknowledgement');
      } else {
        if (++retries > 3 || (response && response.status < 500 && ![408, 409, 429].includes(response.status))) {
          throw new Error('Upload interrupted: HTTP ' + (response?.status ?? 0));
        }
        // A lost acknowledgement is not evidence that the server lost the chunk.
        const head = await request(session, 'HEAD', {});
        next = checkedOffset(head, end);
      }
      offset = next;
      source.progress?.(offset, source.size);
    }
  }
}
