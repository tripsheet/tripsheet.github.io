import { useEffect, useState } from 'react';

// A newer build may have replaced the one the banner was shown for; tell whichever is waiting now.
async function activate(shown: ServiceWorker): Promise<void> {
  const registration = await navigator.serviceWorker.getRegistration();
  (registration?.waiting ?? shown).postMessage({ type: 'SKIP_WAITING' });
}

/**
 * STO-14 (design 0043): registers the service worker (production only) and shows "update available" while a new
 * build waits. Reload activates it; every tab reloads once when the controller changes. Text only.
 */
export function UpdateBanner() {
  const [waiting, setWaiting] = useState<ServiceWorker | null>(null);
  useEffect(() => {
    if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
    const sw = navigator.serviceWorker;
    let reloaded = false;
    const onControllerChange = (): void => {
      if (reloaded) return;
      reloaded = true;
      window.location.reload();
    };
    sw.addEventListener('controllerchange', onControllerChange);
    // A waiting worker only counts as an update when a controller exists (the first install is not an update).
    const offer = (worker: ServiceWorker | null): void => { if (worker && sw.controller) setWaiting(worker); };
    sw.register('/sw.js', { scope: '/' }).then((registration) => {
      offer(registration.waiting);
      registration.addEventListener('updatefound', () => {
        const installing = registration.installing;
        installing?.addEventListener('statechange', () => { if (installing.state === 'installed') offer(installing); });
      });
    }).catch(() => { /* no offline mode; the app still works online */ });
    return () => sw.removeEventListener('controllerchange', onControllerChange);
  }, []);
  if (!waiting) return null;
  // Above the day view's fixed map on a phone (issue #223).
  return (
    <div role="status" style={{ position: 'relative', zIndex: 2, border: '1px solid #b80', background: '#fff8e0', padding: '0.5rem 1rem', borderRadius: 6 }}>
      <p>A new version of Tripsheet is available. Reload to use it; an import still running would stop.</p>
      <button type="button" onClick={() => void activate(waiting)} style={{ minHeight: 44, padding: '0 1rem' }}>
        Reload
      </button>
    </div>
  );
}
