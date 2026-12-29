// The check of the built workers (vite.config.ts; design 0079, section 5).
const NETWORK = /\b(?:fetch|XMLHttpRequest|WebSocket|WebSocketStream|WebTransport|EventSource|RTCPeerConnection|sendBeacon|importScripts|caches|FontFace|Worker|SharedWorker)\b|\bimport\b(?!\.meta)/g;

/** The network calls a built script names. An import or a worker counts: it loads code this check has not read. */
export const networkCalls = (code: string): string[] => [...new Set(code.match(NETWORK) ?? [])].sort();
