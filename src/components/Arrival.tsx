import { useSyncExternalStore, type ReactNode } from 'react';
import { motion, useReducedMotion } from 'framer-motion';

function subscribe(change: () => void) {
  const observer = new MutationObserver(change);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-daw-recording'] });
  return () => observer.disconnect();
}

export function useQuietMotion() {
  const reduced = useReducedMotion();
  // Unknown transport state cannot rule out an active recording.
  const recording = useSyncExternalStore(subscribe,
    () => document.documentElement.dataset.dawRecording !== 'false', () => true);
  return reduced || recording;
}

export function Arrival({ children, kind }: {
  children: ReactNode;
  kind: 'note' | 'take' | 'agent' | 'file';
}) {
  const quiet = useQuietMotion();
  if (quiet) return <>{children}</>;
  const style = getComputedStyle(document.documentElement);
  const duration = parseFloat(style.getPropertyValue('--dur')) || 200;
  return (
    <motion.span className="inline-flex items-center"
      initial={{ opacity: 0.65, x: kind === 'note' ? -8 : 0, y: kind === 'take' ? -6 : 4 }}
      animate={{ opacity: 1, x: 0, y: 0 }}
      transition={{ duration: Math.max(150, Math.min(250, duration)) / 1000, ease: [0.16, 1, 0.3, 1] }}>
      {children}
    </motion.span>
  );
}
