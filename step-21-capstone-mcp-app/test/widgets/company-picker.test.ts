// The company picker on /choose-company, run as the served script in happy-dom.
// Covers: two companies with the same name are told apart (role and a short ID), nothing
// is pre-selected, and submitting without an explicit choice sends nothing. The server
// still checks membership for the chosen company (tests/security/company-picker.test.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pageAsset } from "../../src/pages";

const ORG_STAFF = "0gjgJM1X2JEp4dmigld69Zz6QVV7MVna"; // this person is member
const ORG_MANAGER = "SJXqU5R4mEp4iWrQiTU4GTxJ4YISWxB8"; // this person is admin
const ME = "user-staff-1";

const calls: { url: string; body?: string }[] = [];

function fakeFetch(url: string, init?: RequestInit): Promise<Response> {
  calls.push({ url, body: typeof init?.body === "string" ? init.body : undefined });
  const json = (value: unknown) => Promise.resolve(new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } }));
  if (url.startsWith("/api/auth/get-session")) return json({ user: { id: ME } });
  if (url.startsWith("/api/auth/organization/list")) {
    // Two companies with the same name, as in the staging report.
    return json([
      { id: ORG_STAFF, name: "Alpha Traders Admin company" },
      { id: ORG_MANAGER, name: "Alpha Traders Admin company" },
    ]);
  }
  if (url.startsWith("/api/auth/organization/get-full-organization")) {
    const id = new URL(url, "https://example.test").searchParams.get("organizationId");
    const role = id === ORG_STAFF ? "member" : "admin";
    return json({ id, members: [{ userId: ME, role }] });
  }
  if (url.startsWith("/api/auth/organization/set-active")) return json({ id: "ok" });
  return json({});
}

async function loadChooser(): Promise<void> {
  const script = await pageAsset("/auth-pages.js")!.text();
  // The served script is one self-contained function; run it against the page below.
  (0, eval)(script);
  await new Promise((resolve) => setTimeout(resolve, 30));
}

beforeEach(() => {
  calls.length = 0;
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
  document.body.innerHTML = `
    <p id="message"></p>
    <form id="choose-company" data-page="choose-company">
      <div id="companies"></div>
      <p id="who"></p>
      <button type="submit" id="continue">Continue</button>
    </form>`;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("company picker: duplicate names are told apart", () => {
  it("shows each company's name, role and a short ID, so two same-named companies differ", async () => {
    await loadChooser();
    const labels = Array.from(document.querySelectorAll("#companies label")).map((label) => label.textContent ?? "");
    expect(labels).toHaveLength(2);
    expect(labels[0]).toContain("Alpha Traders Admin company");
    expect(labels[0]).toContain("Staff");
    expect(labels[0]).toContain("ID ends " + ORG_STAFF.slice(-6));
    expect(labels[1]).toContain("Manager");
    expect(labels[1]).toContain("ID ends " + ORG_MANAGER.slice(-6));
    expect(labels[0]).not.toBe(labels[1]);
  });
});

describe("company picker: no silent pre-selection", () => {
  it("no company is selected when the page loads", async () => {
    await loadChooser();
    expect(document.querySelectorAll("input[name=org]:checked")).toHaveLength(0);
  });

  it("submitting without a choice sends nothing and asks the person to choose", async () => {
    await loadChooser();
    const form = document.getElementById("choose-company") as HTMLFormElement;
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(document.getElementById("message")!.textContent).toBe("Choose a company.");
    expect(calls.some((c) => c.url.startsWith("/api/auth/organization/set-active"))).toBe(false);
  });

  it("an explicit choice is the one sent to set-active", async () => {
    await loadChooser();
    const manager = document.querySelector<HTMLInputElement>(`input[value="${ORG_MANAGER}"]`)!;
    manager.checked = true;
    const form = document.getElementById("choose-company") as HTMLFormElement;
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    const sent = calls.find((c) => c.url.startsWith("/api/auth/organization/set-active"));
    expect(sent?.body).toBe(JSON.stringify({ organizationId: ORG_MANAGER }));
  });
});
