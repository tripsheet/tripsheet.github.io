// STO-16 (e): the texts of an answer that is saved and not applied yet.
export const NOT_APPLIED = '(not applied yet)';
/** ` (not applied yet)` for an answer marked pending by the worker, else nothing. */
export const pendingNote = (a: { pending?: true } | null | undefined): string => (a?.pending === true ? ` ${NOT_APPLIED}` : '');
