// Browser only (main thread): ask the browser not to evict Tripsheet's data (design 0020; ARCHITECTURE.md, Data layers).
export type Persistence = 'granted' | 'denied' | 'unsupported';

export async function requestPersistence(): Promise<Persistence> {
  const s = typeof navigator === 'undefined' ? undefined : navigator.storage;
  if (!s || typeof s.persist !== 'function' || typeof s.persisted !== 'function') return 'unsupported';
  if (await s.persisted()) return 'granted';
  return (await s.persist()) ? 'granted' : 'denied';
}
