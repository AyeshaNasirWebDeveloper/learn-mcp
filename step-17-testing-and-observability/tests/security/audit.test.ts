import { describe, expect, it, vi } from "vitest";
import { auditToolCall, classifyToolError } from "../../src/audit";

describe("audit log", () => {
  it("logs only safe structured fields (no secrets, no args, no personal data)", () => {
    const spy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      auditToolCall({ userId: "user-123", requestId: "req-456" }, "create_order", "ok");
      expect(spy).toHaveBeenCalledOnce();
      const [label, record] = spy.mock.calls[0] as [string, Record<string, unknown>];
      expect(label).toBe("audit.tool_call");
      expect(Object.keys(record).sort()).toEqual(["audit", "outcome", "requestId", "time", "tool", "userId"]);
      expect(record).toMatchObject({ audit: "tool_call", requestId: "req-456", userId: "user-123", tool: "create_order", outcome: "ok" });
      expect(String(record.time)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      const text = JSON.stringify(record);
      expect(text).not.toContain("token");
      expect(text).not.toContain("secret");
      expect(text).not.toContain("email");
      expect(text).not.toContain("args");
    } finally {
      spy.mockRestore();
    }
  });

  it("classifies tool errors without leaking their content", () => {
    expect(classifyToolError("Rate limit reached: wait 10s")).toBe("rate_limited");
    expect(classifyToolError("Cancelled: nothing changed")).toBe("cancelled");
    expect(classifyToolError("Forbidden (403): admin only")).toBe("denied");
    expect(classifyToolError("The server's storage returned an error.")).toBe("error");
  });
});
