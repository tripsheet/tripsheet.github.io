import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app/App';
import { CrashBoundary } from './app/CrashScreen';
import { UpdateBanner } from './app/UpdateBanner';

const root = document.getElementById('root');
const update = document.getElementById('update');
if (!root || !update) throw new Error('#root or #update element is missing');

// STO-14: the update prompt has its own root, so a build that crashes while rendering still offers the fix.
createRoot(update).render(
  <StrictMode>
    <UpdateBanner />
  </StrictMode>,
);
createRoot(root).render(
  <StrictMode>
    <CrashBoundary>
      <App />
    </CrashBoundary>
  </StrictMode>,
);
