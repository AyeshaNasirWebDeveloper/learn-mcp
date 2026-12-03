// Step 11: the UserState limits, in a module with no Workers imports so the
// schemas and the Node-run database tests can use them too.

/** At most this many write-tool calls per user per rolling 60 seconds. */
export const WRITE_LIMIT = 20;
export const WRITE_WINDOW_MS = 60_000;
/** A draft left untouched this long is deleted by the alarm. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
/** How long one submit_draft call may hold the draft before another may try. */
export const SUBMIT_LOCK_MS = 60_000;
export const MAX_DRAFT_LINES = 20;
export const MAX_LINE_QUANTITY = 10_000;
