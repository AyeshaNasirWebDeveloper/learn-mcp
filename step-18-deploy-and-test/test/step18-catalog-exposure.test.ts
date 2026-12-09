// Step 18 eval remediation, round 2: what a client SEES in tools/list.
//
// The manual ChatGPT reruns of eval-09, eval-10 and eval-29 failed because the
// ChatGPT app still held the tool list it fetched before the eval-fix deploy:
// no list_products, no products_bought_together, and get_sales_summary without
// "quarter" and "category". These tests pin the catalog a client gets after a
// refresh, as JSON Schema, so a later change cannot silently drop one of them.
import { createMcpHandler } from "agents/mcp/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TenantDb } from "../src/db";
import { protectMcp } from "../src/identity";
import { createServer } from "../src/server";
import { rpc, setMcpFetcher, useSignedInUser } from "./helpers";

// Listing tools never reads data; any read or write here is a bug.
const noDb = (): TenantDb => ({
  read: async () => {
    throw new Error("tools/list must not read data");
  },
  write: async () => {
    throw new Error("tools/list must not write data");
  },
});

const handler = createMcpHandler((ctx) => createServer(ctx, noDb));
beforeAll(() => setMcpFetcher(protectMcp((request, authInfo) => handler.fetch(request, { authInfo }))));
afterAll(() => setMcpFetcher(undefined));
useSignedInUser("Catalog Exposure Tester");

type JsonSchema = { type?: string; enum?: string[]; properties?: Record<string, JsonSchema>; required?: string[] };
type Tool = {
  name: string;
  description?: string;
  annotations?: Record<string, unknown>;
  inputSchema?: JsonSchema;
  _meta?: { ui?: { resourceUri?: string } };
};

async function catalog(): Promise<Record<string, Tool>> {
  const response = await rpc("tools/list", {});
  expect(response.error, JSON.stringify(response.error)).toBeUndefined();
  const tools = (response.result?.tools ?? []) as Tool[];
  return Object.fromEntries(tools.map((t) => [t.name, t]));
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false };

describe("eval-29: list_products is in the catalog as an exact, read-only category list", () => {
  it("is advertised, read-only, with an optional category and no company or user input", async () => {
    const t = (await catalog()).list_products;
    expect(t, "list_products missing from tools/list").toBeDefined();
    expect(t.annotations).toMatchObject(READ_ONLY);
    const props = Object.keys(t.inputSchema?.properties ?? {});
    expect(props).toContain("category");
    expect(t.inputSchema?.required ?? []).not.toContain("category");
    expect(props.some((k) => /org|company|tenant|user/i.test(k))).toBe(false);
  });

  it("its description claims category listings, and find_products points to it rather than competing", async () => {
    const tools = await catalog();
    expect(tools.list_products.description).toMatch(/categor/i);
    expect(tools.find_products.description ?? "").not.toMatch(/list (all|every) .*categor/i);
  });
});

describe("eval-10: products_bought_together is an advertised business question", () => {
  it("is in answer_business_question's question enum, beside repeat_customers", async () => {
    const t = (await catalog()).answer_business_question;
    expect(t.annotations).toMatchObject(READ_ONLY);
    const questions = t.inputSchema?.properties?.question?.enum ?? [];
    expect(questions).toEqual(expect.arrayContaining(["products_bought_together", "repeat_customers", "category_share_by_month"]));
    expect(t.description).toMatch(/products_bought_together/);
  });
});

describe("eval-09: get_sales_summary offers quarter and category and opens the sales chart", () => {
  it("advertises group_by quarter and category, read-only, linked to the sales-chart widget", async () => {
    const t = (await catalog()).get_sales_summary;
    expect(t.annotations).toMatchObject(READ_ONLY);
    expect(t.inputSchema?.properties?.group_by?.enum).toEqual(expect.arrayContaining(["month", "quarter", "category", "product", "customer"]));
    expect(t._meta?.ui?.resourceUri).toBe("ui://stockroom/sales-chart.html");
  });
});
