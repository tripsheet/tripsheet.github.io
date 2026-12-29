// The check of the built workers (vite.config.ts; design 0079, section 5).
const NETWORK = /\b(?:fetch|XMLHttpRequest|WebSocket|WebSocketStream|WebTransport|EventSource|RTCPeerConnection|sendBeacon|importScripts)\b|\bimport\b(?!\.meta)/g;

/** The network calls a built script names. An import counts: it loads code this check has not read. */
export const networkCalls = (code: string): string[] => [...new Set(code.match(NETWORK) ?? [])].sort();
