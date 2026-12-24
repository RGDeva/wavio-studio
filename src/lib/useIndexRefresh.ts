import { useEffect } from 'react';
import { api } from './api';

// Keep one outstanding timer per view, even during a continuous folder scan.
export function useIndexRefresh(refresh: () => void, visible = true, delay = 600, includeSync = true) {
  useEffect(() => {
    if (!visible) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      timer ??= setTimeout(() => {
        timer = undefined;
        refresh();
      }, delay);
    };
    api.on('watcher:event', schedule);
    if (includeSync) api.on('sync:progress', schedule);
    return () => {
      clearTimeout(timer);
      api.off('watcher:event', schedule);
      if (includeSync) api.off('sync:progress', schedule);
    };
  }, [refresh, visible, delay, includeSync]);
}
