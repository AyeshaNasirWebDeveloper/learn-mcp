// Regression test for the staging report "client_id is required" (real browser,
// Windows Hello). After a passkey is saved, the sign-in page continues the OAuth
// request ONLY when the query is complete. An incomplete query must never be sent
// to /api/auth/oauth2/authorize, because Better Auth answers that with an error page.
// The test runs the real finish() function taken from the served page script.
import { describe, expect, it } from "vitest";
import { pageAsset } from "../../src/pages";

async function loadFinish(query: string) {
  // Runs the served address check and finish() together, with the query set
  // as window.location.search, the same way a real browser loads the page.
  const script = await pageAsset("/auth-pages.js")!.text();
  const setupStart = script.indexOf("  // Only an address that carries OAuth parameters");
  const setupMarker = '  var query = isOAuthQuery ? rawQuery : "";\n';
  const setupEnd = script.indexOf(setupMarker) + setupMarker.length;
  const finishStart = script.indexOf("  function finish() {");
  const finishEnd = script.indexOf("\n  }\n", finishStart) + "\n  }\n".length;
  expect(setupStart).toBeGreaterThan(0);
  expect(setupEnd).toBeGreaterThan(setupStart);
  expect(finishStart).toBeGreaterThan(0);
  const body = script.slice(setupStart, setupEnd) + script.slice(finishStart, finishEnd);
  const calls: string[] = [];
  const messages: string[] = [];
  const window = { location: { search: query ? "?" + query : "", assign: (url: string) => calls.push(url) } };
  const show = (text: string) => messages.push(text);
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const finish = new Function("show", "window", "URLSearchParams", `${body}\nreturn finish;`)(show, window, URLSearchParams) as () => void;
  finish();
  return { calls, messages };
}

describe("sign-in page continues only a complete OAuth request", () => {
  it("reports success and goes nowhere when there is no OAuth query", async () => {
    const { calls, messages } = await loadFinish("");
    expect(calls).toEqual([]);
    expect(messages[0]).toMatch(/Signed in/);
  });

  it("finishes a direct sign-in whose address has only unrelated parameters (no OAuth request)", async () => {
    const { calls, messages } = await loadFinish("utm_source=email&ref=share");
    expect(calls).toEqual([]);
    expect(messages[0]).toMatch(/Signed in/);
    expect(messages[0]).not.toMatch(/incomplete or invalid/);
  });

  it("does NOT send an incomplete query (no client_id) to the authorize endpoint", async () => {
    const { calls, messages } = await loadFinish("response_type=code&redirect_uri=https%3A%2F%2Fclaude.ai%2Fapi%2Fmcp%2Fauth_callback");
    expect(calls).toEqual([]);
    expect(messages[0]).toMatch(/passkey is saved/);
    expect(messages[0]).toMatch(/incomplete or invalid/);
  });

  it("does NOT continue a query that has a client_id but no response_type", async () => {
    const { calls } = await loadFinish("client_id=abc&redirect_uri=https%3A%2F%2Fclaude.ai%2Fapi%2Fmcp%2Fauth_callback");
    expect(calls).toEqual([]);
  });

  it("does NOT continue a query with client_id and response_type=code but no redirect_uri", async () => {
    const { calls, messages } = await loadFinish("response_type=code&client_id=abc");
    expect(calls).toEqual([]);
    expect(messages[0]).toMatch(/passkey is saved/);
    expect(messages[0]).toMatch(/incomplete or invalid/);
  });

  it("continues a complete OAuth request to the authorize endpoint, unchanged", async () => {
    const query = "response_type=code&client_id=abc&redirect_uri=https%3A%2F%2Fclaude.ai%2Fapi%2Fmcp%2Fauth_callback&sig=xyz";
    const { calls } = await loadFinish(query);
    expect(calls).toEqual([`/api/auth/oauth2/authorize?${query}`]);
  });
});
