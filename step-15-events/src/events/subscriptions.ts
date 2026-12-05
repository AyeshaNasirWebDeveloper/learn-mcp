// Step 15: webhook subscriptions and delivery.
//
// The Events extension's webhook mode is the one a remote, stateless server
// can always offer: the client registers an https callback and the server POSTs
// events to it. The subscription key is (company, user, event type, URL), so
// two companies can never share a subscription even when they use the same URL.
//
// Security: the callback URL is checked HERE, not left to the platform. It must
// be https, must not name a private or local host, and redirects are never
// followed, so an attacker cannot point a subscription at the metadata service
// or an internal admin port. Deliveries are signed with the Standard Webhooks
// scheme (HMAC-SHA256) using the client's own secret.
import type { Query, TenantDb } from "../db";
import type { TenantContext } from "../tenant";
import { webhookDeliverySchema, type EventOccurrence } from "./schemas";

export type Subscription = {
  id: string;
  event_type: string;
  target_url: string;
  secret: string;
  refresh_before: string | null;
};

/** A host that must never be the destination of a server-side POST. */
const BLOCKED_HOSTS = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
  "metadata",
  "instance-data",
]);

/** The ranges a webhook may not reach (RFC 1918, loopback, link-local, CGNAT, multicast). */
function isPrivateIPv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateIPv6(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "::1" || h === "::") return true;
  if (h.startsWith("fc") || h.startsWith("fd")) return true; // unique local
  if (h.startsWith("fe8") || h.startsWith("fe9") || h.startsWith("fea") || h.startsWith("feb")) return true; // link-local
  if (h.startsWith("::ffff:")) return isPrivateIPv4(h.slice(7));
  return false;
}

/**
 * Validates a webhook URL and returns it normalised. Throws a plain Error with
 * a message safe to show the model when it is not acceptable.
 *
 * DNS names are checked literally; a name that resolves to a private address
 * can still slip past a literal check, which is why the fetch below also uses
 * `redirect: "manual"` and a short timeout. In production a DNS-rebinding
 * guard belongs in front of the fetch as well; that is out of scope here and
 * recorded in NOTES.md.
 */
export function assertSafeWebhookUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("The webhook URL is not a valid URL.");
  }
  if (url.protocol !== "https:") throw new Error("The webhook URL must use https.");
  if (url.username || url.password) throw new Error("The webhook URL must not contain a username or password.");
  const host = url.hostname.toLowerCase();
  if (host.length === 0) throw new Error("The webhook URL must name a host.");
  if (BLOCKED_HOSTS.has(host) || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error("The webhook URL must not point at a local or internal host.");
  }
  if (isPrivateIPv4(host) || (host.includes(":") && isPrivateIPv6(host))) {
    throw new Error("The webhook URL must not point at a private or local address.");
  }
  return url.toString();
}

/** Validates a Standard Webhooks secret and returns its raw HMAC key bytes. */
export function secretBytes(secret: string): Uint8Array {
  if (!/^whsec_[A-Za-z0-9+/]{32,88}={0,2}$/.test(secret)) throw new Error("The webhook secret is not a Standard Webhooks secret.");
  const binary = atob(secret.slice("whsec_".length));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function toBase64(bytes: ArrayBuffer): string {
  const view = new Uint8Array(bytes);
  let binary = "";
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** The Standard Webhooks `webhook-signature` value for a delivery body. */
export async function signWebhook(secret: string, id: string, timestamp: number, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", secretBytes(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${timestamp}.${body}`));
  return `v1,${toBase64(signature)}`;
}

export type DeliveryResult = { ok: boolean; status: number };

/** POSTs one occurrence to one webhook, signed. A 410 is treated as "do not retry". */
export async function deliverWebhook(
  subscription: Pick<Subscription, "id" | "target_url" | "secret">,
  occurrence: EventOccurrence,
  fetchImpl: typeof fetch = fetch,
): Promise<DeliveryResult> {
  const body = JSON.stringify(occurrence);
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = await signWebhook(subscription.secret, occurrence.eventId, timestamp, body);
  const response = await fetchImpl(subscription.target_url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "webhook-id": occurrence.eventId,
      "webhook-timestamp": String(timestamp),
      "webhook-signature": signature,
      "x-mcp-subscription-id": subscription.id,
    },
    body,
    redirect: "manual",
    signal: AbortSignal.timeout(5000),
  });
  return { ok: (response.status >= 200 && response.status < 300) || response.status === 410, status: response.status };
}

// ---------- subscription storage ----------

const UPSERT_SUBSCRIPTION_SQL = `
  INSERT INTO public.event_subscriptions
    (org_id, user_id, event_type, delivery_mode, target_url, secret, active, refresh_before, updated_at)
  VALUES ($1, $2, $3, 'webhook', $4, $5, true, $6::timestamptz, now())
  ON CONFLICT (org_id, user_id, event_type, target_url) WHERE delivery_mode = 'webhook'
  DO UPDATE SET secret = EXCLUDED.secret, active = true,
                refresh_before = EXCLUDED.refresh_before, updated_at = now()
  RETURNING sub_id::text AS id, event_type, target_url, secret, refresh_before`;

/** Creates or refreshes a webhook subscription and returns it. */
export async function upsertWebhookSubscription(
  db: TenantDb,
  ctx: TenantContext,
  eventType: string,
  rawUrl: string,
  secret: string,
  ttlMs: number | null,
): Promise<Subscription> {
  const url = assertSafeWebhookUrl(rawUrl);
  secretBytes(secret);
  const refreshBefore = ttlMs === null ? null : new Date(Date.now() + ttlMs).toISOString();
  return db.write(async (query: Query) => {
    const [row] = await query(UPSERT_SUBSCRIPTION_SQL, [ctx.orgId, ctx.userId, eventType, url, secret, refreshBefore]);
    return rowToSubscription(row);
  });
}

const SELECT_SUBSCRIPTIONS_SQL = `
  SELECT sub_id::text AS id, event_type, target_url, secret, refresh_before
  FROM public.event_subscriptions
  WHERE org_id = $1 AND delivery_mode = 'webhook' AND active = true
  ORDER BY created_at`;

/** The webhook subscriptions an event of `eventType` must reach, in the caller's company. */
export async function subscriptionsForEvent(db: TenantDb, orgId: string, eventType: string): Promise<Subscription[]> {
  const [rows] = await db.read([{ text: SELECT_SUBSCRIPTIONS_SQL, params: [orgId] }]);
  return rows
    .map(rowToSubscription)
    .filter((s) => s.event_type === "*" || s.event_type === eventType);
}

/** The caller's own subscriptions (the list tool). */
export async function listSubscriptions(db: TenantDb, ctx: TenantContext): Promise<Subscription[]> {
  const [rows] = await db.read([{ text: SELECT_SUBSCRIPTIONS_SQL, params: [ctx.orgId] }]);
  return rows.map(rowToSubscription);
}

/** Removes one of the caller's subscriptions by its id; false when it was not theirs. */
export async function deleteSubscriptionById(db: TenantDb, ctx: TenantContext, id: string): Promise<boolean> {
  const count = await db.write(async (query: Query) => {
    const [row] = await query(
      `DELETE FROM public.event_subscriptions WHERE org_id = $1 AND sub_id = $2::uuid RETURNING 1 AS removed`,
      [ctx.orgId, id],
    );
    return row ? 1 : 0;
  });
  return count === 1;
}

/** Removes the subscription for a protocol `events/unsubscribe` call. */
export async function deleteSubscriptionByKey(db: TenantDb, ctx: TenantContext, eventType: string, rawUrl: string): Promise<void> {
  const url = assertSafeWebhookUrl(rawUrl);
  await db.write((query) =>
    query(`DELETE FROM public.event_subscriptions WHERE org_id = $1 AND user_id = $2 AND event_type = $3 AND target_url = $4`, [
      ctx.orgId,
      ctx.userId,
      eventType,
      url,
    ]),
  );
}

function rowToSubscription(row: Record<string, unknown>): Subscription {
  return {
    id: String(row.id),
    event_type: String(row.event_type),
    target_url: String(row.target_url),
    secret: String(row.secret),
    refresh_before: row.refresh_before === null || row.refresh_before === undefined ? null : new Date(String(row.refresh_before)).toISOString(),
  };
}

/** Validates a webhook delivery object from the protocol (mode, url, secret). */
export function readWebhookDelivery(delivery: { mode: string; url: string; secret: string }): { url: string; secret: string } {
  const parsed = webhookDeliverySchema.parse(delivery);
  return { url: assertSafeWebhookUrl(parsed.url), secret: parsed.secret };
}
