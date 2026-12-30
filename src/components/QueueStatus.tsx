import { useSyncExternalStore } from 'react';

function subscribe(refresh: () => void) {
  window.addEventListener('offline', refresh);
  window.addEventListener('online', refresh);
  return () => {
    window.removeEventListener('offline', refresh);
    window.removeEventListener('online', refresh);
  };
}

export function queueLabel(status: string, queue: { status: string }[], online: boolean) {
  if (status === 'paused:auth') return 'Paused — sign in';
  if (status === 'paused:limit') return 'Paused — plan limit';
  if (status === 'paused:user') return 'Sync paused';
  const queued = queue.some(item => ['pending', 'retrying', 'uploading'].includes(item.status));
  if (!online) return queued ? 'Offline — queued' : 'Offline';
  if (status.startsWith('uploading')) return 'Uploading…';
  if (queue.some(item => item.status === 'failed')) return 'Sync failed';
  // The queue API returns only the latest 50 jobs; idle isn't proof of completion.
  return queued ? 'Queued' : 'Idle';
}

export function QueueStatus({ status, queue, loading }: {
  status: string; queue: { status: string }[]; loading: boolean;
}) {
  const online = useSyncExternalStore(subscribe, () => navigator.onLine, () => false);
  const label = loading ? 'Checking…' : queueLabel(status, queue, online);
  const dot = label === 'Uploading…' ? 'bg-primary animate-pulse'
    : loading || label === 'Idle' ? 'bg-fg-disabled' : 'bg-warning';
  return (
    <div className="flex items-center gap-2 px-3 py-1.5 rounded-lg bg-[#111] border border-[#222] text-xs">
      <span className={`w-1.5 h-1.5 rounded-full ${dot}`} />
      <span className="text-fg-tertiary">{label}</span>
    </div>
  );
}
