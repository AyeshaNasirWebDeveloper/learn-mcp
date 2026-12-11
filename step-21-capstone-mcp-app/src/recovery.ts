// Single-use recovery codes: the way back in when every passkey is lost.
//
// Security model (see SECURITY.md, R18-R21):
// - Codes are 128 random bits (16 characters from a 32-symbol alphabet, unbiased
//   because 256 is a multiple of 32). Brute force is not practical.
// - Only an HMAC-SHA256 of each code is stored, keyed with BETTER_AUTH_SECRET and
//   labelled "recovery-code:", so a copy of the database alone cannot test codes.
// - Each code works once: it is consumed with a conditional UPDATE, so two
//   concurrent uses cannot both succeed.
// - Failed attempts are counted per email (keyed hash). Five failures in 15
//   minutes lock that email's recovery for 15 minutes, and the lock response is
//   the same whether or not the account exists.
// - The user is identified by email only for recovery, and by the session for
//   generating codes. No company or user id is accepted from the request.
import { env } from "cloudflare:workers";
import { createAuthEndpoint } from "@better-auth/core/api";
import { APIError } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import type { BetterAuthPlugin } from "better-auth";
import { sensitiveSessionMiddleware } from "better-auth/api";
import * as z from "zod";

export const CODE_COUNT = 10;
// 32 symbols (Crockford-style): digits 0-9 and letters without I, L, O and U,
// so no look-alike pairs. 256 is a multiple of 32, so every symbol is equally likely.
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
if (ALPHABET.length !== 32) throw new Error("recovery code alphabet must have 32 symbols");
const MAX_FAILURES = 5;
const WINDOW_MS = 15 * 60 * 1000;
const LOCK_MS = 15 * 60 * 1000;
const encoder = new TextEncoder();

export function generateCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let raw = "";
  for (const byte of bytes) raw += ALPHABET[byte % 32];
  return raw.match(/.{4}/g)!.join("-");
}

/** Accepts the code with or without dashes, in any letter case. */
export function normalizeCode(input: string): string | null {
  const cleaned = input.toUpperCase().replace(/[\s-]/g, "");
  if (cleaned.length !== 16) return null;
  for (const char of cleaned) if (!ALPHABET.includes(char)) return null;
  return cleaned;
}

async function keyedHash(label: string, value: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(env.BETTER_AUTH_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`${label}:${value}`));
  return Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, "0")).join("");
}

const codeHash = (normalized: string) => keyedHash("recovery-code", normalized);
const attemptKey = (email: string) => keyedHash("recovery-attempt", email);

const INVALID = "That email or recovery code is not valid.";
const LOCKED = "Too many attempts for this email. Wait 15 minutes, then try again.";

/** Replaces every recovery code of this user with new ones. Returns them once. */
export async function regenerateCodes(userId: string): Promise<string[]> {
  const codes = Array.from({ length: CODE_COUNT }, generateCode);
  const now = Date.now();
  const statements = [
    env.AUTH_DB.prepare(`DELETE FROM "recovery_code" WHERE "userId" = ?`).bind(userId),
    ...(await Promise.all(
      codes.map(async (code) =>
        env.AUTH_DB.prepare(`INSERT INTO "recovery_code" ("id", "userId", "codeHash", "createdAt") VALUES (?, ?, ?, ?)`).bind(
          crypto.randomUUID(),
          userId,
          await codeHash(code.replace(/-/g, "")),
          now,
        ),
      ),
    )),
  ];
  await env.AUTH_DB.batch(statements);
  return codes;
}

async function recordFailure(key: string, now: number): Promise<void> {
  // One atomic upsert: a new window starts after WINDOW_MS, otherwise the count grows.
  await env.AUTH_DB.prepare(
    `INSERT INTO "recovery_attempt" ("keyHash", "failures", "windowStart", "lockedUntil") VALUES (?1, 1, ?2, 0)
     ON CONFLICT("keyHash") DO UPDATE SET
       "windowStart" = CASE WHEN ?2 - "recovery_attempt"."windowStart" > ?3 THEN ?2 ELSE "recovery_attempt"."windowStart" END,
       "failures" = CASE WHEN ?2 - "recovery_attempt"."windowStart" > ?3 THEN 1 ELSE "recovery_attempt"."failures" + 1 END,
       "lockedUntil" = CASE WHEN (CASE WHEN ?2 - "recovery_attempt"."windowStart" > ?3 THEN 1 ELSE "recovery_attempt"."failures" + 1 END) >= ?4 THEN ?2 + ?5 ELSE "recovery_attempt"."lockedUntil" END`,
  )
    .bind(key, now, WINDOW_MS, MAX_FAILURES, LOCK_MS)
    .run();
}

async function lockedUntil(key: string): Promise<number> {
  const row = await env.AUTH_DB.prepare(`SELECT "lockedUntil" FROM "recovery_attempt" WHERE "keyHash" = ?`).bind(key).first<{ lockedUntil: number }>();
  return Number(row?.lockedUntil ?? 0);
}

export function recoveryCodes() {
  const generate = createAuthEndpoint(
    "/recovery/generate-codes",
    { method: "POST", use: [sensitiveSessionMiddleware] },
    async (ctx) => {
      const user = ctx.context.session.user;
      const codes = await regenerateCodes(user.id);
      ctx.context.logger.info(`recovery codes regenerated for user ${user.id}`);
      ctx.setHeader("Cache-Control", "no-store");
      return ctx.json({ codes, count: codes.length });
    },
  );

  const useCode = createAuthEndpoint(
    "/recovery/use-code",
    {
      method: "POST",
      body: z.object({ email: z.string().trim().max(254), code: z.string().max(64) }),
    },
    async (ctx) => {
      const email = ctx.body.email.toLowerCase();
      const key = await attemptKey(email);
      const now = Date.now();
      if ((await lockedUntil(key)) > now) throw new APIError("TOO_MANY_REQUESTS", { message: LOCKED });

      const found = await ctx.context.internalAdapter.findUserByEmail(email);
      const normalized = normalizeCode(ctx.body.code);
      // Always hash the input, so the work done does not depend on whether the account exists.
      const hash = await codeHash(normalized ?? "invalid");
      const userId = found?.user?.id ?? "";
      const row = userId
        ? await env.AUTH_DB.prepare(`SELECT "id", "usedAt" FROM "recovery_code" WHERE "userId" = ? AND "codeHash" = ?`).bind(userId, hash).first<{ id: string; usedAt: number | null }>()
        : null;

      // The conditional UPDATE consumes the code only if it is still unused.
      const consumed = row && row.usedAt === null
        ? await env.AUTH_DB.prepare(`UPDATE "recovery_code" SET "usedAt" = ? WHERE "id" = ? AND "usedAt" IS NULL`).bind(now, row.id).run()
        : null;
      if (!found || !normalized || !row || !consumed || consumed.meta.changes !== 1) {
        await recordFailure(key, now);
        throw new APIError("UNAUTHORIZED", { message: INVALID });
      }

      await env.AUTH_DB.prepare(`DELETE FROM "recovery_attempt" WHERE "keyHash" = ?`).bind(key).run();
      const session = await ctx.context.internalAdapter.createSession(found.user.id);
      if (!session) throw new APIError("INTERNAL_SERVER_ERROR", { message: "Could not start a session. Try again." });
      await setSessionCookie(ctx, { session, user: found.user });
      const left = await env.AUTH_DB.prepare(`SELECT count(*) AS n FROM "recovery_code" WHERE "userId" = ? AND "usedAt" IS NULL`).bind(found.user.id).first<{ n: number }>();
      ctx.context.logger.info(`recovery code used for user ${found.user.id}; ${Number(left?.n ?? 0)} unused codes left`);
      ctx.setHeader("Cache-Control", "no-store");
      return ctx.json({ user: { id: found.user.id }, unusedCodesLeft: Number(left?.n ?? 0) });
    },
  );

  return {
    id: "recovery-codes",
    endpoints: { generateRecoveryCodes: generate, useRecoveryCode: useCode },
  } satisfies BetterAuthPlugin;
}
