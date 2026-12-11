// Database errors never reach the client (SECURITY.md, risk R13). toSafeError keeps only
// the Postgres error code. The message, the SQL text and any data in the error are dropped.
import { describe, expect, it } from "vitest";
import { SafeDbError, toSafeError } from "../../src/db";

function pgError(message: string, code?: string): Error {
  return Object.assign(new Error(message), code === undefined ? {} : { code });
}

describe("safe database errors (R13)", () => {
  const raw = 'duplicate key value violates unique constraint "products_sku_key" DETAIL: Key (sku)=(MILK-1) already exists; password=hunter2; SELECT * FROM public.products';

  it("returns the fixed message and the code, never the raw text", () => {
    const safe = toSafeError(pgError(raw, "23505"));
    expect(safe).toBeInstanceOf(SafeDbError);
    expect(safe.code).toBe("23505");
    expect(safe.message).toBe("The database returned an error.");
    for (const secret of ["products_sku_key", "MILK-1", "hunter2", "SELECT", "public.products"]) {
      expect(safe.message).not.toContain(secret);
      expect(String(safe)).not.toContain(secret);
    }
  });

  it("keeps a timeout and a read-only refusal as their own fixed messages", () => {
    expect(toSafeError(pgError("canceling statement", "57014")).message).toBe("The database query took too long and was stopped.");
    expect(toSafeError(pgError("cannot execute INSERT", "25006")).message).toBe("The database refused a write inside a read-only transaction.");
  });

  it("drops a code that is not a five-character Postgres code", () => {
    const safe = toSafeError(pgError(raw, "not a code; DROP TABLE"));
    expect(safe.code).toBeUndefined();
    expect(safe.message).toBe("The database returned an error.");
  });

  it("returns the same error when given one that is already safe", () => {
    const once = toSafeError(pgError(raw, "23505"));
    expect(toSafeError(once)).toBe(once);
  });
});
