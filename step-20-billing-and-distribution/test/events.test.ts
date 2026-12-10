import { describe, expect, it } from "vitest";
import { orderCreatedEventSchema, salesThresholdEventSchema, listRecentEventsInputSchema } from "../src/events/schemas";

describe("MCP Events schemas", () => {
  it("validates order.created event payload", () => {
    const valid = {
      event_id: "123e4567-e89b-12d3-a456-426614174000",
      event_type: "order.created",
      org_id: "org_123",
      order_id: "WEB-20251201-12345678",
      order_date: "2025-12-01",
      customer_id: 7,
      customer_name: "Mehran Retail",
      total: "1350.00",
      created_at: new Date().toISOString(),
    };
    const parsed = orderCreatedEventSchema.parse(valid);
    expect(parsed.event_type).toBe("order.created");
  });

  it("validates sales.threshold_reached event payload", () => {
    const valid = {
      event_id: "123e4567-e89b-12d3-a456-426614174000",
      event_type: "sales.threshold_reached",
      org_id: "org_123",
      month: "2025-12",
      monthly_sales: "520000.00",
      threshold: "500000.00",
      created_at: new Date().toISOString(),
    };
    const parsed = salesThresholdEventSchema.parse(valid);
    expect(parsed.event_type).toBe("sales.threshold_reached");
  });

  it("validates list_recent_events input schema", () => {
    const parsed = listRecentEventsInputSchema.parse({ limit: 10, event_type: "order.created" });
    expect(parsed.limit).toBe(10);
    expect(parsed.event_type).toBe("order.created");
  });
});
