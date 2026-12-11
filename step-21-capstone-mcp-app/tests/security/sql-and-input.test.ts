// Injection and input tests (SECURITY.md, risks R5 and R6). They run in the Workers test
// runtime with the pure inventory code: no database, no network.
import { describe, expect, it } from "vitest";
import * as R from "../../src/inventory/repo";
import { parseCursor } from "../../src/inventory/rules";

describe("SQL injection (R5): values only ever travel as numbered parameters", () => {
  const constants = Object.entries(R).filter(([, v]) => typeof v === "string" && /\b(SELECT|INSERT|UPDATE|DELETE)\b/.test(v as string));

  it("every SQL constant is a fixed string: no JavaScript template interpolation", () => {
    expect(constants.length).toBeGreaterThan(10);
    for (const [name, sql] of constants) expect(sql as string, name).not.toMatch(/\$\{/);
  });

  it("every SQL constant that takes a company uses the $1 parameter, never a literal company id", () => {
    for (const [name, sql] of constants) {
      if (/org_id/.test(sql as string)) expect(sql as string, name).toMatch(/\$1/);
      expect(sql as string, name).not.toMatch(/org_id\s*=\s*'/);
    }
  });

  it("a LIKE search escapes the wildcard characters, so user text cannot widen the match", () => {
    expect(R.escapeLike("50%_off\\")).toBe("50\\%\\_off\\\\");
    expect(R.escapeLike("milk")).toBe("milk");
  });
});

describe("input shape (R6): cursors are plain numbers", () => {
  it("accepts a plain number, and refuses anything else with null (never a query fragment)", () => {
    expect(parseCursor(undefined)).toBe(0);
    expect(parseCursor("42")).toBe(42);
    for (const bad of ["1 OR 1=1", "10; DROP TABLE products", "-1", "1e3", "abc", "9999999999999999"]) {
      expect(parseCursor(bad), bad).toBeNull();
    }
  });
});
