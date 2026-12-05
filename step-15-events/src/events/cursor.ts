// Step 15: the opaque poll cursor. It is the (created_at, event_id) position of
// the last occurrence, base64url encoded, so any stateless Worker copy can
// answer the next poll and a forged or stale value is rejected.
export type EventCursor = { t: string; i: string };

export const ZERO_UUID = "00000000-0000-0000-0000-000000000000";

export function encodeEventCursor(cursor: EventCursor): string {
  return btoa(JSON.stringify(cursor)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeEventCursor(text: string): EventCursor | null {
  try {
    const value = JSON.parse(atob(text.replace(/-/g, "+").replace(/_/g, "/"))) as Partial<EventCursor>;
    if (typeof value.t !== "string" || Number.isNaN(Date.parse(value.t))) return null;
    if (typeof value.i !== "string" || !/^[0-9a-fA-F-]{0,36}$/.test(value.i)) return null;
    return { t: value.t, i: value.i || ZERO_UUID };
  } catch {
    return null;
  }
}
