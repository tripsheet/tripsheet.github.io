import { useEffect, useState } from 'react';
import { ExportBanner } from './ExportBanner';
import { GoldenReview } from './GoldenReview';
import { Log, logYearOf } from './Log';
import { Report } from './Report';
import { ReviewQueue } from './ReviewQueue';
import { Setup } from './Setup';
import { StoragePanel } from './StoragePanel';
import { WorkDays } from './WorkDays';

export function App() {
  // "#golden" keeps the day review screen across reloads; "#days" and "#days/KEY" the work-day view.
  const [golden, setGolden] = useState(() => window.location.hash === '#golden');
  const [days, setDays] = useState(() => window.location.hash.startsWith('#days'));
  const [review, setReview] = useState(() => window.location.hash === '#review');
  const [setup, setSetup] = useState(() => window.location.hash === '#setup');
  const [report, setReport] = useState(() => window.location.hash === '#report');
  const [logYear, setLogYear] = useState(() => logYearOf(window.location.hash));
  useEffect(() => {
    const on = () => { setGolden(window.location.hash === '#golden'); setDays(window.location.hash.startsWith('#days')); setReview(window.location.hash === '#review'); setSetup(window.location.hash === '#setup'); setReport(window.location.hash === '#report'); setLogYear(logYearOf(window.location.hash)); };
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  if (golden) return <GoldenReview />;
  if (days) return <WorkDays />;
  if (review) return <ReviewQueue />;
  if (setup) return <Setup />;
  if (report) return <Report />;
  if (logYear !== null) return <Log key={logYear} year={logYear} />;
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
      <p>
        <a href="#days" style={{ display: 'inline-block', minHeight: 44, lineHeight: '44px', padding: '0 1rem', border: '1px solid #888', borderRadius: 6 }}>
          Check your work days
        </a>
      </p>
      <p>
        <a href="#review" style={{ display: 'inline-block', minHeight: 44, lineHeight: '44px', padding: '0 1rem', border: '1px solid #888', borderRadius: 6 }}>
          Review open items
        </a>
      </p>
      <p>
        <a href="#setup" style={{ display: 'inline-block', minHeight: 44, lineHeight: '44px', padding: '0 1rem', border: '1px solid #888', borderRadius: 6 }}>
          Vehicles and settings
        </a>
      </p>
      <p>
        <a href="#report" style={{ display: 'inline-block', minHeight: 44, lineHeight: '44px', padding: '0 1rem', border: '1px solid #888', borderRadius: 6 }}>
          Your tax year report
        </a>
      </p>
      <StoragePanel />
    </main>
  );
}
