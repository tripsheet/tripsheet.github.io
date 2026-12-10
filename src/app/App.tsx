import { useEffect, useState } from 'react';
import { ExportBanner } from './ExportBanner';
import { GoldenReview } from './GoldenReview';
import { StoragePanel } from './StoragePanel';

export function App() {
  // "#golden" keeps the day review screen across reloads.
  const [golden, setGolden] = useState(() => window.location.hash === '#golden');
  useEffect(() => {
    const on = () => setGolden(window.location.hash === '#golden');
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  if (golden) return <GoldenReview />;
  return (
    <main style={{ fontFamily: 'system-ui, sans-serif', maxWidth: 640, margin: '3rem auto', padding: '0 1rem', lineHeight: 1.5 }}>
      <ExportBanner />
      <h1>Tripsheet</h1>
      <p>
        Mileage log builder for gig drivers: Google Maps Timeline and DoorDash data, processed and stored
        entirely in your browser.
      </p>
      <p>Version 2 scaffold. Import, the day view and reports arrive in roadmap phase 3.</p>
      <p>
        <a href="#golden" style={{ display: 'inline-block', minHeight: 44, lineHeight: '44px', padding: '0 1rem', border: '1px solid #888', borderRadius: 6 }}>
          Check a golden draft
        </a>
      </p>
      <StoragePanel />
    </main>
  );
}
