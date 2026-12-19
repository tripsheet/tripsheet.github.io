// NET-01, NET-04: the sizes the client and the storage worker both enforce (design 0055).
/** The longest path and query a request may carry (characters). */
export const MAX_REQUEST_PATH = 8000;
/** The largest answer the client accepts and the vault stores (bytes). */
export const MAX_ANSWER_BYTES = 4 * 1024 * 1024;
