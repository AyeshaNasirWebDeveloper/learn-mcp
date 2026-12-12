// Regression test: the queue consumer must recognise THIS step's queues.
// Steps 17 to 19 were copied from Step 16 with the queue names still set to
// "learn-mcp-step-16-*", so every batch from the step's own queues was treated
// as "unknown" and acked (dropped). These tests fail if the names in code drift
// from wrangler.jsonc again, or if an environment's queue is not routed.
// An EMPTY batch is used on purpose: a routed batch has nothing to process (no
// database is touched), while an unknown batch is acked with ackAll().
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import wranglerText from "../../wrangler.jsonc?raw";
import worker from "../../src/index";
import { EVENTS_DLQ, EVENTS_QUEUE } from "../../src/events/worker-deps";
import { ORDER_IMPORTS_DLQ, ORDER_IMPORTS_QUEUE } from "../../src/imports/worker-deps";
import { SALES_REPORT_WORKFLOW_NAME } from "../../src/reports/schemas";

const STEP_PREFIX = "learn-mcp-step-18-";
// Every queue-name prefix used by an environment in wrangler.jsonc.
const ENV_PREFIXES = ["learn-mcp-step-18-", "learn-mcp-step-18-dev-", "learn-mcp-step-18-staging-"];
const CODE_NAMES = [ORDER_IMPORTS_QUEUE, ORDER_IMPORTS_DLQ, EVENTS_QUEUE, EVENTS_DLQ];

async function runEmptyBatch(queue: string) {
  const ackAll = vi.fn();
  await worker.queue!({ queue, messages: [], ackAll, retryAll: vi.fn() } as unknown as MessageBatch<unknown>, env);
  return ackAll;
}

describe("Step 18 queue names", () => {
  it("names this step's queues and report Workflow in code, not an earlier step's", () => {
    for (const name of [...CODE_NAMES, SALES_REPORT_WORKFLOW_NAME]) expect(name.startsWith(STEP_PREFIX), name).toBe(true);
  });

  it("every queue name in code exists in wrangler.jsonc for every environment", () => {
    for (const name of CODE_NAMES) {
      const suffix = name.slice(STEP_PREFIX.length);
      for (const prefix of ENV_PREFIXES) expect(wranglerText, prefix + suffix).toContain('"' + prefix + suffix + '"');
    }
  });

  it("routes a batch from each environment's queues to a handler instead of dropping it", async () => {
    for (const queue of ["learn-mcp-step-18-order-imports-dlq", "learn-mcp-step-18-dev-order-imports-dlq", "learn-mcp-step-18-staging-order-imports-dlq", "learn-mcp-step-18-events-dlq", "learn-mcp-step-18-dev-events-dlq", "learn-mcp-step-18-staging-events-dlq"]) expect(await runEmptyBatch(queue), queue).not.toHaveBeenCalled();
  });

  it("still ignores (acks) a batch from an earlier step's queue", async () => {
    expect(await runEmptyBatch("learn-mcp-step-16-order-imports")).toHaveBeenCalledOnce();
    expect(await runEmptyBatch("learn-mcp-step-16-events")).toHaveBeenCalledOnce();
  });
});