// NET-01: the one client of the whole app, so the limits hold for every feature together. Features import only this.
// Nothing imports it yet; each consumer adds its host to the CSP in its own task (CLAUDE.md, rule 6).
import { serviceStore } from '../worker/client';
import { createServiceClient } from './client';

export const services = createServiceClient({
  fetch: (input, init) => window.fetch(input, init),
  clock: { now: () => Date.now(), sleep: (ms, signal) => new Promise<void>((done) => {
      const timer = setTimeout(done, ms);
      signal?.addEventListener('abort', () => { clearTimeout(timer); done(); }, { once: true });
    }),
  },
  online: () => navigator.onLine,
  store: serviceStore,
});
