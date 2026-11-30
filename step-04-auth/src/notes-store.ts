// The storage layer: everything that touches Workers KV lives here, so the
// tools stay small and the KV rules can be tested on their own.
//
// Step 04: every key starts with the OWNER's scope, built from the verified
// token (never from tool input):   org:<orgId>:user:<userId>:
//
// KV layout (two kinds of key, both inside that scope):
//   <scope>note:<encodedAccount>:<uuid>  value = the full note (JSON)
//                                        metadata = the note WITHOUT its body (the "summary")
//   <scope>id:<uuid>                     value = <encodedAccount>   (a tiny phone-book entry,
//                                        called the "locator")
//
// So a user can only ever list, read or delete keys under their own prefix.
// Two users in the SAME company still have different prefixes: notes are
// private per user. The account segment after "note:" is kept from Step 03 so
// the account filter is still a KV prefix search.
//
// Why two keys? KV can only look up an EXACT key, or list keys by PREFIX.
// - Listing by account needs the account at the front of the key (prefix search).
// - get_note / delete_note only know the id, so `id:<uuid>` tells us which
//   account's key to open.
import {
  NoteSchema,
  NoteSummarySchema,
  encodeAccount,
  type Note,
  type NoteKind,
  type NoteSummary,
} from "./schemas";

// KV returns at most 1,000 keys per list() call, and a call may return fewer
// than asked while more remain. We never assume "fewer than asked" means "done".
const KV_MAX_PAGE = 1000;
// Safety net: stop looping after this many KV calls and hand back a cursor.
const MAX_KV_CALLS_PER_REQUEST = 10;

export class InvalidCursorError extends Error {
  constructor() {
    super("Invalid cursor");
    this.name = "InvalidCursorError";
  }
}

function encodeOrThrow(account: string): string {
  const encoded = encodeAccount(account);
  // Input schemas already reject such names, so this means a bug, not bad user input.
  if (encoded === null) throw new Error("Account name cannot be encoded for storage");
  return encoded;
}

/** Whose notes: always the verified caller (see identity.ts). */
export type NoteScope = { orgId: string; userId: string };

// Ids go inside a key prefix, so ":" (or anything odd) could shift it into
// someone else's prefix. identity.ts already refuses such ids; this is a second lock.
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** org:<orgId>:user:<userId>: — the start of every key this user owns. */
export function scopePrefix(scope: NoteScope): string {
  if (!SAFE_ID.test(scope.orgId) || !SAFE_ID.test(scope.userId)) {
    throw new Error("Unsafe id in note scope");
  }
  return `org:${scope.orgId}:user:${scope.userId}:`;
}

export const noteKey = (scope: NoteScope, encodedAccount: string, id: string): string =>
  `${scopePrefix(scope)}note:${encodedAccount}:${id}`;
export const locatorKey = (scope: NoteScope, id: string): string =>
  `${scopePrefix(scope)}id:${id}`;

function toSummary(note: Note): NoteSummary {
  return {
    id: note.id,
    account: note.account,
    title: note.title,
    kind: note.kind,
    createdAt: note.createdAt,
  };
}

export async function createNote(
  kv: KVNamespace,
  scope: NoteScope,
  input: { account: string; title: string; body: string; kind: NoteKind },
): Promise<NoteSummary> {
  // The id and the time come from the server, never from the caller.
  const note: Note = {
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    ...input,
  };
  const summary = toSummary(note);
  const encoded = encodeOrThrow(note.account);

  // ORDER MATTERS. KV has no transaction across two keys, so these writes are
  // NOT atomic, and KV is eventually consistent: another location may briefly
  // see one key without the other. Given that, we pick the safer failure:
  //   locator first, note second -> if the second write fails, we are left with
  //                                 an orphan locator, which list_notes never
  //                                 shows and which does no harm.
  //   note first, locator second -> if the second write fails, we could be left
  //                                 with a note that list_notes shows but
  //                                 get_note/delete_note cannot reach.
  // Writing the locator first REDUCES that risk. It does not remove it: for a
  // short time, or in another location, the two keys can still look inconsistent.
  await kv.put(locatorKey(scope, note.id), encoded);
  try {
    // Metadata is limited to 1,024 bytes; the summary fits because account,
    // title and kind are length-limited by the input schemas.
    await kv.put(noteKey(scope, encoded, note.id), JSON.stringify(note), { metadata: summary });
  } catch (error) {
    // Best-effort cleanup. If this also fails, only an invisible orphan locator remains.
    try {
      await kv.delete(locatorKey(scope, note.id));
    } catch {
      // Ignored on purpose: the original error is the one worth reporting.
    }
    throw error;
  }
  return summary;
}

export async function getNote(kv: KVNamespace, scope: NoteScope, id: string): Promise<Note | null> {
  const encoded = await kv.get(locatorKey(scope, id));
  if (encoded === null) return null;
  const stored = await kv.get(noteKey(scope, encoded, id), "json");
  if (stored === null) return null;
  // Parse what we read: data in storage is checked before it is trusted.
  return NoteSchema.parse(stored);
}

/**
 * What a delete did:
 * - "deleted":         the note existed and is now gone (with its locator).
 * - "cleaned_up":      the note was already gone, but a leftover locator from an
 *                      earlier interrupted delete or create was removed now.
 * - "not_found":       neither the note nor a locator existed. Nothing changed.
 */
export type DeleteOutcome = "deleted" | "cleaned_up" | "not_found";

export async function deleteNote(
  kv: KVNamespace,
  scope: NoteScope,
  id: string,
): Promise<DeleteOutcome> {
  const encoded = await kv.get(locatorKey(scope, id));
  if (encoded === null) return "not_found";
  const key = noteKey(scope, encoded, id);
  const existed = (await kv.get(key)) !== null;
  // Delete the note first, then its locator. If the second step fails, the
  // leftover locator points at nothing (invisible), and a retry cleans it up.
  await kv.delete(key);
  await kv.delete(locatorKey(scope, id));
  return existed ? "deleted" : "cleaned_up";
}

// The cursor we give the model is the KV cursor plus the account filter it
// belongs to, so a cursor from one filter cannot be replayed on another.
// "|" can never appear in encodeURIComponent output, so the split is unambiguous.
function accountPart(account: string | undefined): string {
  return account === undefined ? "" : encodeOrThrow(account);
}

function packCursor(account: string | undefined, kvCursor: string): string {
  return `${accountPart(account)}|${kvCursor}`;
}

function unpackCursor(cursor: string, account: string | undefined): string {
  const separator = cursor.indexOf("|");
  if (separator < 0) throw new InvalidCursorError();
  if (cursor.slice(0, separator) !== accountPart(account)) throw new InvalidCursorError();
  const kvCursor = cursor.slice(separator + 1);
  if (kvCursor === "") throw new InvalidCursorError();
  return kvCursor;
}

export async function listNotes(
  kv: KVNamespace,
  scope: NoteScope,
  options: { account?: string; limit: number; cursor?: string },
): Promise<{ notes: NoteSummary[]; nextCursor?: string }> {
  // The account filter is a KEY PREFIX, so KV itself returns only matching
  // keys. Nothing is filtered afterwards, so no page can hide a match.
  // The trailing ":" stops "ABC" from matching "ABC%20Foods".
  // The prefix always starts with the caller's own scope, so KV never returns
  // another user's keys, not even to be filtered out later.
  const notesPrefix = `${scopePrefix(scope)}note:`;
  const prefix =
    options.account === undefined
      ? notesPrefix
      : `${notesPrefix}${encodeOrThrow(options.account)}:`;

  let kvCursor =
    options.cursor === undefined ? undefined : unpackCursor(options.cursor, options.account);

  const notes: NoteSummary[] = [];
  let complete = false;

  for (let call = 0; call < MAX_KV_CALLS_PER_REQUEST && notes.length < options.limit; call++) {
    // Ask only for what is still missing, so we never overshoot `limit`
    // and the cursor always points exactly after the last note we return.
    const page = await kv.list({
      prefix,
      limit: Math.min(options.limit - notes.length, KV_MAX_PAGE),
      cursor: kvCursor,
    });
    for (const key of page.keys) {
      notes.push(NoteSummarySchema.parse(key.metadata));
    }
    if (page.list_complete) {
      complete = true;
      break;
    }
    kvCursor = page.cursor;
  }

  return {
    notes,
    nextCursor: complete || kvCursor === undefined ? undefined : packCursor(options.account, kvCursor),
  };
}
