// Fixed texts for a refused import or restore (design 0021, Messages; D-21, CLAUDE.md rule 7).
// Never built from the file's own text: a message names table, row and check only.

export const MSG_NOT_VAULT = 'This file is not a Tripsheet vault export or backup.';
export const MSG_NEWER = 'This file was saved by a newer version of Tripsheet. Reload the page to get the new version.';
export const MSG_COMPRESSED = 'This backup was compressed by another program. Use the original backup file.';
export const MSG_TOO_LARGE = 'This file is larger than Tripsheet can import.';
/**
 * SRC-10: the largest file read whole in bytes, and the largest compact Timeline copy (SRC-11) in characters;
 * technical limits that keep
 * the decoded text under the engine's string limit. Only a Timeline export may be larger, read as a stream.
 */
export const MAX_SOURCE_BYTES = 128 * 1024 * 1024;
/** SRC-10, SRC-11: the largest single Timeline segment the stream reader holds, in characters. */
export const MAX_SEGMENT_CHARS = 16 * 1024 * 1024;
export const damaged = (what: string): string => `This file is damaged or was changed (${what}). Nothing was imported.`;

/** A refused file; `message` is always one of the fixed texts above. */
export class ImportError extends Error {
  constructor(message: string) { super(message); this.name = 'ImportError'; }
}
