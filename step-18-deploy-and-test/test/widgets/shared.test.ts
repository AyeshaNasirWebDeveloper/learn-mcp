// The shared widget helpers: result parsing, theming and formatting.
import { describe, expect, it } from "vitest";
import { listOrdersOutputSchema } from "../../src/order-schemas";
import { formatMoney, formatMonth } from "../../widgets/shared/format";
import { parseResult, resultText } from "../../widgets/shared/host";
import { applyHostContext } from "../../widgets/shared/mount";

describe("parseResult", () => {
  it("accepts data that matches the server's output schema", () => {
    const r = parseResult({ structuredContent: { orders: [], next_cursor: null } }, listOrdersOutputSchema);
    expect(r).toEqual({ ok: true, data: { orders: [], next_cursor: null } });
  });
  it("turns a tool error, missing data or wrong data into a message", () => {
    expect(parseResult({ isError: true, content: [{ type: "text", text: "Forbidden (403)" }] }, listOrdersOutputSchema)).toEqual({ ok: false, message: "Forbidden (403)" });
    expect(parseResult({ content: [{ type: "text", text: "a file pointer instead of JSON" }] }, listOrdersOutputSchema).ok).toBe(false);
    expect(parseResult({ structuredContent: { orders: [{}] } }, listOrdersOutputSchema).ok).toBe(false);
  });
  it("resultText finds the first text block", () => {
    expect(resultText({ content: [{ type: "image" }, { type: "text", text: "hi" }] })).toBe("hi");
    expect(resultText({})).toBe("");
  });
});

describe("host theme and style variables", () => {
  it("follows the host's light and dark theme, and updates when it changes", () => {
    applyHostContext({ theme: "dark" });
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    applyHostContext({ theme: "light" });
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
  });
  it("applies the host's CSS variables, and ignores a missing context", () => {
    applyHostContext({ styles: { variables: { "--color-text-primary": "rgb(1, 2, 3)" } as never } });
    expect(document.documentElement.style.getPropertyValue("--color-text-primary")).toBe("rgb(1, 2, 3)");
    expect(() => applyHostContext(undefined)).not.toThrow();
  });
});

describe("format", () => {
  it("formats money and months, and never shows NaN", () => {
    expect(formatMoney("1350.5")).toBe("PKR 1,350.50");
    expect(formatMoney("abc")).toBe("—");
    expect(formatMonth("2025-03")).toBe("Mar 2025");
    expect(formatMonth("2025-13")).toBe("2025-13");
  });
});
