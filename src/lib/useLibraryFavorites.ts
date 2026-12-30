import { useEffect, useState } from 'react';

const key = 'studio-library-favorites';

function readFavorites(): Set<string> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    return new Set(Array.isArray(saved) ? saved.filter(id => typeof id === 'string') : []);
  } catch { return new Set(); }
}

export function useLibraryFavorites(report: (message: string) => void) {
  const [favorites, setFavorites] = useState(readFavorites);
  useEffect(() => {
    const update = (event: Event) => setFavorites((event as CustomEvent<Set<string>>).detail);
    window.addEventListener(key, update);
    return () => window.removeEventListener(key, update);
  }, []);
  function toggleFavorite(id: string) {
    const next = new Set(favorites);
    if (next.has(id)) next.delete(id); else next.add(id);
    window.dispatchEvent(new CustomEvent(key, { detail: next }));
    try { localStorage.setItem(key, JSON.stringify([...next])); }
    catch { report('Favorites are available for this session only.'); }
  }
  return { favorites, toggleFavorite };
}
