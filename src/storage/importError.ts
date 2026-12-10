// Fixed texts for a refused import or restore (design 0021, Messages; D-21, CLAUDE.md rule 7).
// Never built from the file's own text: a message names table, row and check only.

export const MSG_NOT_VAULT = 'This file is not a Tripsheet vault export or backup.';
export const MSG_NEWER = 'This file was saved by a newer version of Tripsheet. Reload the page to get the new version.';
export const MSG_COMPRESSED = 'This backup was compressed by another program. Use the original backup file.';
export const MSG_TOO_LARGE = 'This file is larger than Tripsheet can import.';
/** SRC-10: the largest raw source file; a technical limit that keeps the decoded text under the engine's string limit. */
export const MAX_SOURCE_BYTES = 128 * 1024 * 1024;
export const damaged = (what: string): string => `This file is damaged or was changed (${what}). Nothing was imported.`;

/** A refused file; `message` is always one of the fixed texts above. */
export class ImportError extends Error {
  constructor(message: string) { super(message); this.name = 'ImportError'; }
}
