// Audit log (Step 16 and Step 21 Core row "structured logs"): every tool call writes one
// structured line that names the company and the user, and never carries secrets or
// personal data. These tests read what the logger actually writes.
import { afterEach, describe, expect, it, vi } from "vitest";
import { auditToolCall } from "../../src/audit";

const ctx = { orgId: "org_alpha_test", userId: "user_manager_test", requestId: "req-123" };

afterEach(() => {
  vi.restoreAllMocks();
});

function lastAuditLine(spy: ReturnType<typeof vi.spyOn>): Record<string, unknown> {
  const calls = spy.mock.calls;
  expect(calls.length).toBeGreaterThan(0);
  const [event, fields] = calls[calls.length - 1] as [string, Record<string, unknown>];
  expect(event).toBe("audit.tool_call");
  return fields;
}

describe("audit log: structured tool-call line", () => {
  it("positive control: logs company, user, request, tool and outcome", () => {
    const spy = vi.spyOn(console, "info").mockImplementation(() => {});
    auditToolCall(ctx, "record_stock_movement", "ok");
    const line = lastAuditLine(spy);
    expect(line).toMatchObject({
      audit: "tool_call",
      requestId: "req-123",
      orgId: "org_alpha_test",
      userId: "user_manager_test",
      tool: "record_stock_movement",
      outcome: "ok",
    });
    expect(typeof line.time).toBe("string");
  });

  it("every line names the company, so one company's activity can be filtered out", () => {
    const spy = vi.spyOn(console, "info").mockImplementation(() => {});
    auditToolCall({ ...ctx, orgId: "org_beta_test" }, "list_products", "denied");
    expect(lastAuditLine(spy).orgId).toBe("org_beta_test");
  });

  it("never writes a token, an email or a raw argument into the line", () => {
    const spy = vi.spyOn(console, "info").mockImplementation(() => {});
    // The logger only receives ids and names, but the test pins the output shape.
    auditToolCall(ctx, "update_purchase_order_status", "error");
    const serialised = JSON.stringify(lastAuditLine(spy));
    expect(serialised).not.toMatch(/@/); // no email address
    expect(serialised).not.toMatch(/bearer|token|cookie|secret|password/i);
    expect(Object.keys(lastAuditLine(spy)).sort()).toEqual(
      ["audit", "orgId", "outcome", "requestId", "time", "tool", "userId"],
    );
  });
});
