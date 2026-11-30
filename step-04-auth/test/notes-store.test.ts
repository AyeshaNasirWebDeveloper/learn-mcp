// Tests for the KV storage layer: key encoding, account filtering, pagination.
// They run in the Workers runtime against a SIMULATED KV namespace (Miniflare),
// not the real one, so they prove our logic, not Cloudflare's network behaviour.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import {
  InvalidCursorError,
  createNote,
  deleteNote,
  getNote,
  listNotes,
  locatorKey,
  noteKey,
  scopePrefix,
} from "../src/notes-store";
import { encodeAccount } from "../src/schemas";
import { allKeyNames, clearNotes, failingKv, noteKeysMissingLocator } from "./helpers";

beforeEach(clearNotes);

// Storage tests use one fixed owner. Isolation BETWEEN owners is tested in
// tenant-isolation.test.ts.
const SCOPE = { orgId: "org_test", userId: "user_test" };
const PREFIX = scopePrefix(SCOPE);

const add = (account: string, n: number) =>
  createNote(env.NOTES, SCOPE, { account, title: `Note ${n}`, body: `Body ${n}`, kind: "call" });

// A KV wrapper that is stricter than the real one on purpose: every list() call
// returns at most 2 keys, even when more were asked for. This is the "short
// page" case: list_complete is false although fewer keys than `limit` came back.
function shortPageKv(calls: { count: number }): KVNamespace {
  return new Proxy(env.NOTES, {
    get(target, property) {
      if (property === "list") {
        return (options?: KVNamespaceListOptions) => {
          calls.count++;
          return target.list({ ...options, limit: Math.min(options?.limit ?? 1000, 2) });
        };
      }
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

describe("account key encoding", () => {
  it("never maps two different account names to the same key text", () => {
    const names = ["ABC Foods", "ABC-Foods", "ABC", "ABC%20Foods", "a:b", "a", "b", "abc foods"];
    const encoded = names.map((name) => encodeAccount(name));
    expect(encoded.every((value) => value !== null)).toBe(true);
    expect(new Set(encoded).size).toBe(names.length);
  });

  it("never contains the ':' delimiter", () => {
    expect(encodeAccount("a:b:c")).toBe("a%3Ab%3Ac");
  });

  it("refuses names that would not fit in a KV key, and lone surrogates", () => {
    expect(encodeAccount("漢".repeat(33))).not.toBeNull(); // 297 chars: under the 300 limit
    expect(encodeAccount("漢".repeat(34))).toBeNull(); // 306 chars
    expect(encodeAccount("\ud800")).toBeNull();
  });
});

describe("account filtering with names that could collide", () => {
  it("returns only the exact account's notes and keeps the exact account name", async () => {
    const accounts = ["ABC Foods", "ABC-Foods", "ABC", "ABC%20Foods", "a:b", "a"];
    const idsByAccount = new Map<string, string[]>();
    for (const account of accounts) {
      idsByAccount.set(account, [(await add(account, 1)).id, (await add(account, 2)).id]);
    }

    for (const account of accounts) {
      const { notes, nextCursor } = await listNotes(env.NOTES, SCOPE, { account, limit: 50 });
      expect(nextCursor).toBeUndefined();
      expect(notes.map((note) => note.id).sort()).toEqual(idsByAccount.get(account)!.sort());
      // The exact original name is preserved, not a lossy slug.
      for (const note of notes) expect(note.account).toBe(account);
    }
  });

  it("stores the exact account name in the note and in the list metadata", async () => {
    const created = await add("ABC Foods", 1);
    expect(created.account).toBe("ABC Foods");
    expect((await getNote(env.NOTES, SCOPE, created.id))?.account).toBe("ABC Foods");
    const stored = await env.NOTES.list({ prefix: `${PREFIX}note:` });
    expect((stored.keys[0]?.metadata as { account: string }).account).toBe("ABC Foods");
  });
});

describe("pagination", () => {
  it("walks real KV pages with no missing or duplicated notes", async () => {
    const created = [];
    for (let n = 1; n <= 7; n++) created.push(await add("Karachi Foods", n));
    await add("Lahore Traders", 1); // must never appear under Karachi Foods

    const seen: string[] = [];
    const pageSizes: number[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 20; guard++) {
      const page = await listNotes(env.NOTES, SCOPE, { account: "Karachi Foods", limit: 3, cursor });
      pageSizes.push(page.notes.length);
      seen.push(...page.notes.map((note) => note.id));
      cursor = page.nextCursor;
      if (cursor === undefined) break;
    }
    expect(cursor).toBeUndefined(); // the walk ended because KV said it was complete
    expect(pageSizes.slice(0, 2)).toEqual([3, 3]);
    expect(new Set(seen).size).toBe(seen.length); // no duplicates
    expect(seen.sort()).toEqual(created.map((note) => note.id).sort()); // none missing
  });

  it("keeps asking KV when it returns short pages, until `limit` is reached", async () => {
    const created = [];
    for (let n = 1; n <= 7; n++) created.push(await add("Karachi Foods", n));
    const calls = { count: 0 };
    const kv = shortPageKv(calls);

    const first = await listNotes(kv, SCOPE, { account: "Karachi Foods", limit: 5 });
    // KV gave 2 keys per call, so 5 notes needed 3 calls, not a short answer.
    expect(first.notes).toHaveLength(5);
    expect(calls.count).toBe(3);
    expect(first.nextCursor).toBeDefined();

    const second = await listNotes(kv, SCOPE, {
      account: "Karachi Foods",
      limit: 5,
      cursor: first.nextCursor,
    });
    expect(second.notes).toHaveLength(2);
    expect(second.nextCursor).toBeUndefined();

    const all = [...first.notes, ...second.notes].map((note) => note.id);
    expect(new Set(all).size).toBe(7);
    expect(all.sort()).toEqual(created.map((note) => note.id).sort());
  });

  it("pages across all accounts when no account filter is given", async () => {
    const created = [];
    for (let n = 1; n <= 3; n++) created.push(await add("Account A", n));
    for (let n = 1; n <= 3; n++) created.push(await add("Account B", n));
    const kv = shortPageKv({ count: 0 });

    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await listNotes(kv, SCOPE, { limit: 4, cursor });
      seen.push(...page.notes.map((note) => note.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(new Set(seen).size).toBe(6);
    expect(seen.sort()).toEqual(created.map((note) => note.id).sort());
  });

  it("refuses a cursor that belongs to a different account filter, or is garbage", async () => {
    for (let n = 1; n <= 4; n++) await add("Account A", n);
    const page = await listNotes(env.NOTES, SCOPE, { account: "Account A", limit: 2 });
    expect(page.nextCursor).toBeDefined();

    await expect(
      listNotes(env.NOTES, SCOPE, { account: "Account B", limit: 2, cursor: page.nextCursor }),
    ).rejects.toBeInstanceOf(InvalidCursorError);
    await expect(
      listNotes(env.NOTES, SCOPE, { limit: 2, cursor: page.nextCursor }),
    ).rejects.toBeInstanceOf(InvalidCursorError);
    await expect(
      listNotes(env.NOTES, SCOPE, { account: "Account A", limit: 2, cursor: "garbage" }),
    ).rejects.toBeInstanceOf(InvalidCursorError);
  });
});

describe("delete", () => {
  it("removes both keys, and a repeat delete leaves the same final state", async () => {
    const keep = await add("Account A", 1);
    const doomed = await add("Account A", 2);

    expect(await deleteNote(env.NOTES, SCOPE, doomed.id)).toBe("deleted");
    const afterFirst = await allKeyNames();
    expect(afterFirst).toEqual(
      [noteKey(SCOPE, "Account%20A", keep.id), locatorKey(SCOPE, keep.id)].sort(),
    );

    // Repeat: reports "nothing to delete" but the stored state does not change.
    expect(await deleteNote(env.NOTES, SCOPE, doomed.id)).toBe("not_found");
    expect(await allKeyNames()).toEqual(afterFirst);
    expect(await getNote(env.NOTES, SCOPE, doomed.id)).toBeNull();
    expect(await getNote(env.NOTES, SCOPE, keep.id)).not.toBeNull();
  });

  it("cleans up a leftover locator whose note is already gone", async () => {
    const note = await add("Account A", 1);
    await env.NOTES.delete(noteKey(SCOPE, "Account%20A", note.id)); // simulate a half-finished delete
    expect(await deleteNote(env.NOTES, SCOPE, note.id)).toBe("cleaned_up");
    expect(await allKeyNames()).toEqual([]);
  });
});

describe("create_note when KV fails between its two writes", () => {
  it("first write (locator) fails: nothing is stored", async () => {
    const kv = failingKv((method, key) => method === "put" && key.startsWith(`${PREFIX}id:`));
    await expect(
      createNote(kv, SCOPE, { account: "Account A", title: "T", body: "B", kind: "call" }),
    ).rejects.toThrow("simulated KV failure");
    expect(await allKeyNames()).toEqual([]);
  });

  it("second write (note) fails: the locator is removed again, nothing is stored", async () => {
    const kv = failingKv((method, key) => method === "put" && key.startsWith(`${PREFIX}note:`));
    await expect(
      createNote(kv, SCOPE, { account: "Account A", title: "T", body: "B", kind: "call" }),
    ).rejects.toThrow("simulated KV failure");
    expect(await allKeyNames()).toEqual([]);
  });

  it("note write AND the cleanup both fail: only an invisible orphan locator remains", async () => {
    const kv = failingKv(
      (method, key) =>
        (method === "put" && key.startsWith(`${PREFIX}note:`)) ||
        (method === "delete" && key.startsWith(`${PREFIX}id:`)),
    );
    await expect(
      createNote(kv, SCOPE, { account: "Account A", title: "T", body: "B", kind: "call" }),
    ).rejects.toThrow("simulated KV failure");

    const keys = await allKeyNames();
    expect(keys).toHaveLength(1);
    expect(keys[0]?.startsWith(`${PREFIX}id:`)).toBe(true);
    // Nothing is listed, and no note key exists without its locator (in this simulated KV).
    expect(await listNotes(env.NOTES, SCOPE, { limit: 50 })).toEqual({ notes: [], nextCursor: undefined });
    expect(await noteKeysMissingLocator()).toEqual([]);
  });

  it("a successful create leaves the note with its locator", async () => {
    await add("Account A", 1);
    await add("Account B", 2);
    expect(await noteKeysMissingLocator()).toEqual([]);
  });
});

describe("delete_note when KV fails halfway", () => {
  it("locator delete fails: the note is gone, the retry cleans up the leftover locator", async () => {
    const created = await add("Account A", 1);
    const keep = await add("Account A", 2);
    const kv = failingKv((method, key) => method === "delete" && key === locatorKey(SCOPE, created.id));

    await expect(deleteNote(kv, SCOPE, created.id)).rejects.toThrow("simulated KV failure");

    // The note itself is deleted: not readable, not listed. Only its locator is left.
    expect(await getNote(env.NOTES, SCOPE, created.id)).toBeNull();
    const listed = await listNotes(env.NOTES, SCOPE, { account: "Account A", limit: 50 });
    expect(listed.notes.map((note) => note.id)).toEqual([keep.id]);
    expect(await env.NOTES.get(locatorKey(SCOPE, created.id))).not.toBeNull();
    expect(await noteKeysMissingLocator()).toEqual([]);

    // Retry with a healthy KV: it reports the cleanup and ends in a consistent state.
    expect(await deleteNote(env.NOTES, SCOPE, created.id)).toBe("cleaned_up");
    expect(await allKeyNames()).toEqual(
      [noteKey(SCOPE, "Account%20A", keep.id), locatorKey(SCOPE, keep.id)].sort(),
    );
    expect(await deleteNote(env.NOTES, SCOPE, created.id)).toBe("not_found");
  });

  it("note delete fails: nothing changed, and a retry deletes normally", async () => {
    const created = await add("Account A", 1);
    const before = await allKeyNames();
    const kv = failingKv((method, key) => method === "delete" && key.startsWith(`${PREFIX}note:`));

    await expect(deleteNote(kv, SCOPE, created.id)).rejects.toThrow("simulated KV failure");
    expect(await allKeyNames()).toEqual(before);
    expect(await getNote(env.NOTES, SCOPE, created.id)).not.toBeNull();

    expect(await deleteNote(env.NOTES, SCOPE, created.id)).toBe("deleted");
    expect(await allKeyNames()).toEqual([]);
  });
});

describe("metadata size", () => {
  it("stores the largest allowed account and title (metadata stays under KV's 1,024 bytes)", async () => {
    // 33 x 9 encoded characters = 297, just under the 300 limit.
    const account = "漢".repeat(33);
    const title = "漢".repeat(120);
    const created = await createNote(env.NOTES, SCOPE, { account, title, body: "x", kind: "meeting" });
    const { notes } = await listNotes(env.NOTES, SCOPE, { account, limit: 10 });
    expect(notes).toEqual([created]);
  });
});
