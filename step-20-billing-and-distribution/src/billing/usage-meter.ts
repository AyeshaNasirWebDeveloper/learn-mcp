// Step 20: the usage meter, ONE Durable Object per company.
//
// It counts how many tool calls the company has made this UTC month. It is a
// Durable Object because the count must be EXACT when many calls arrive at once
// (book lesson 19.3): every call for one company reaches the same object, and
// the object runs one piece of JavaScript at a time. reserve() reads and writes
// storage with the SYNCHRONOUS key-value API and has no `await`, so no other
// call can run between its read and its write. Twenty concurrent calls can
// therefore never all see "9 of 10 used" and all pass.
//
// Naming: the object is reached only through meterFor(ctx) (usage-client.ts),
// named org:<orgId> from the VERIFIED company id. No tool argument chooses it.
import { DurableObject } from "cloudflare:workers";

export type ReserveResult =
  | { allowed: true; used: number; limit: number }
  | { allowed: false; used: number; limit: number };

const PERIOD_PATTERN = /^\d{4}-\d{2}$/;

function usageKey(period: string): string {
  if (!PERIOD_PATTERN.test(period)) throw new Error("usage period must look like YYYY-MM");
  return `usage:${period}`;
}

export class UsageMeter extends DurableObject<Env> {
  /**
   * Reserves `units` tool calls for this period, or refuses them all. A refused
   * reservation is NOT counted, so a rejected call never uses up the company's
   * allowance. Atomic because the whole method is synchronous.
   */
  reserve(limit: number, period: string, units: number = 1): ReserveResult {
    if (!Number.isInteger(units) || units < 1) throw new RangeError("units must be a positive integer");
    const key = usageKey(period);
    const used = this.ctx.storage.kv.get<number>(key) ?? 0;
    if (used + units > limit) return { allowed: false, used, limit };
    const next = used + units;
    this.ctx.storage.kv.put(key, next);
    return { allowed: true, used: next, limit };
  }

  /**
   * Marks a confirmation as used. Returns false if it was already used, so one
   * "yes" can never start the same costly operation twice. Entries are dropped
   * once the sealed state they belong to has expired anyway.
   */
  useOnce(stateHash: string, keepForMs: number): boolean {
    const now = Date.now();
    for (const [key, expiresAt] of this.ctx.storage.kv.list<number>({ prefix: "used:" })) {
      if (expiresAt <= now) this.ctx.storage.kv.delete(key);
    }
    const key = `used:${stateHash}`;
    if (this.ctx.storage.kv.get<number>(key) !== undefined) return false;
    this.ctx.storage.kv.put(key, now + keepForMs);
    return true;
  }

  /** How many calls were counted this period. Read-only: it never counts a call. */
  usage(period: string): number {
    return this.ctx.storage.kv.get<number>(usageKey(period)) ?? 0;
  }
}
