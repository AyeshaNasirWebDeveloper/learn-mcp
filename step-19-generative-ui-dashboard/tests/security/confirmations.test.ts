// Step 16: the confirmation gate for destructive tools.
//
// Two paths are exercised:
//   * a client that declares elicitation.form gets an input_required result and
//     must retry with the sealed requestState and a typed answer;
//   * a client without it gets the two-call fallback, where the sealed token
//     travels inside the arguments.
// Every refusal must leave data alone: the gate returns before the handler.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  fallbackConfirmationToken,
  rawRpc,
  readJsonRpc,
  setMcpFetcher,
  type JsonRpcResponse,
  type ToolResult,
} from "../../test/helpers";
import { accessTokenFor, signUp } from "../../test/oauth";

const FORM = { elicitation: { form: {} } };

type Person = { name: string; token: string; orgId: string; userId: string };

let alice: Person;
let bob: Person;

async function connect(name: string): Promise<Person> {
  const user = await signUp(name);
  const token = await accessTokenFor(user);
  const [, payload] = token.split(".");
  const claims = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))) as { org_id: string; sub: string };
  return { name, token, orgId: String(claims.org_id), userId: String(claims.sub) };
}

async function rpc(
  person: Person,
  name: string,
  args: Record<string, unknown>,
  capabilities: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
): Promise<ToolResult> {
  const response = await rawRpc("tools/call", { name, arguments: args, ...extra }, name, person.token, capabilities);
  expect(response.status).toBe(200);
  const body: JsonRpcResponse = await readJsonRpc(response);
  if (body.error) throw new Error(`Protocol error: ${JSON.stringify(body.error)}`);
  if (!body.result) throw new Error("No result");
  return body.result;
}

const text = (result: ToolResult) => result.content?.map((part) => part.text).join("\n") ?? "";

/** The form flow: first call asks, this returns its sealed state. */
async function ask(person: Person, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const result = await rpc(person, name, args, FORM);
  expect(result.resultType).toBe("input_required");
  expect(result.requestState).toBeTruthy();
  expect(result.inputRequests?.confirm).toBeTruthy();
  return result;
}

/** Retry a form flow with an answer (or a deliberately bad one). */
function answer(
  person: Person,
  name: string,
  args: Record<string, unknown>,
  state: string,
  response: Record<string, unknown>,
): Promise<ToolResult> {
  return rpc(person, name, args, FORM, { requestState: state, inputResponses: { confirm: response } });
}

beforeAll(async () => {
  // The real Worker, with the real Durable Object and auth database.
  setMcpFetcher(undefined);
  alice = await connect("Confirmation Alice");
  bob = await connect("Confirmation Bob");
});
afterAll(() => setMcpFetcher(undefined));

describe("form elicitation path", () => {
  it("a confirmed clear_draft runs after the typed phrase", async () => {
    const first = await ask(alice, "clear_draft");

    const done = await answer(alice, "clear_draft", {}, first.requestState!, {
      action: "accept",
      content: { confirmation: "clear_draft" },
    });
    expect(done.isError).toBeFalsy();
    expect(done.structuredContent).toMatchObject({ cleared: false });
  });

  it("declining changes nothing and says so", async () => {
    const first = await ask(alice, "clear_draft");
    const declined = await answer(alice, "clear_draft", {}, first.requestState!, { action: "decline" });
    expect(declined.isError).toBe(true);
    expect(text(declined)).toContain("Cancelled");
    expect(text(declined)).toContain("Nothing was changed");
  });

  it("cancel is treated like decline", async () => {
    const first = await ask(alice, "clear_draft");
    const cancelled = await answer(alice, "clear_draft", {}, first.requestState!, { action: "cancel" });
    expect(cancelled.isError).toBe(true);
    expect(text(cancelled)).toContain("Cancelled");
  });

  it("an answer that is missing from the retry is refused", async () => {
    const first = await ask(alice, "clear_draft");
    const noAnswer = await rpc(alice, "clear_draft", {}, FORM, { requestState: first.requestState });
    expect(noAnswer.isError).toBe(true);
    expect(text(noAnswer)).toContain("answer was not included");
  });

  it("a wrong phrase is refused and names the phrase to type", async () => {
    const first = await ask(alice, "clear_draft");
    const wrong = await answer(alice, "clear_draft", {}, first.requestState!, {
      action: "accept",
      content: { confirmation: "yes" },
    });
    expect(wrong.isError).toBe(true);
    expect(text(wrong)).toContain('"clear_draft"');
  });
});

describe("the seal binds the state to the caller, tool, arguments and time", () => {
  it("a tampered state is refused", async () => {
    const first = await ask(alice, "clear_draft");
    const state = first.requestState!;
    const at = Math.floor(state.length / 2);
    const tampered = state.slice(0, at) + (state[at] === "A" ? "B" : "A") + state.slice(at + 1);
    const refused = await answer(alice, "clear_draft", {}, tampered, {
      action: "accept",
      content: { confirmation: "clear_draft" },
    });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("not valid");
  });

  it("another user (in another company) cannot replay the state", async () => {
    const first = await ask(alice, "clear_draft");
    const refused = await answer(bob, "clear_draft", {}, first.requestState!, {
      action: "accept",
      content: { confirmation: "clear_draft" },
    });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("not valid");
  });

  it("the state cannot be reused for different arguments", async () => {
    const one = "11111111-1111-4111-8111-111111111111";
    const two = "22222222-2222-4222-8222-222222222222";
    const first = await ask(alice, "unsubscribe_from_events", { subscription_id: one });
    const refused = await answer(alice, "unsubscribe_from_events", { subscription_id: two }, first.requestState!, {
      action: "accept",
      content: { confirmation: two },
    });
    expect(refused.isError).toBe(true);
    // The seal itself covers the arguments, so it fails before the handler.
    expect(text(refused)).toContain("not valid");
  });

  it("the state expires after five minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date());
      const first = await ask(alice, "clear_draft");
      vi.setSystemTime(Date.now() + 301_000);
      const refused = await answer(alice, "clear_draft", {}, first.requestState!, {
        action: "accept",
        content: { confirmation: "clear_draft" },
      });
      expect(refused.isError).toBe(true);
      expect(text(refused)).toContain("not valid");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("two-call fallback for clients without elicitation", () => {
  it("the first call asks in text and the sealed token completes the action", async () => {
    const first = await rpc(alice, "clear_draft", {});
    expect(first.resultType).not.toBe("input_required");
    expect(first.isError).toBe(true);
    const token = fallbackConfirmationToken(first);
    expect(token).toBeTruthy();

    const done = await rpc(alice, "clear_draft", { confirmation_token: token });
    expect(done.isError).toBeFalsy();
    expect(done.structuredContent).toMatchObject({ cleared: false });
  });

  it("a token for one tool or one user does not work for another", async () => {
    const first = await rpc(alice, "unsubscribe_from_events", { subscription_id: "11111111-1111-4111-8111-111111111111" });
    const token = fallbackConfirmationToken(first);
    expect(token).toBeTruthy();

    const otherTool = await rpc(alice, "clear_draft", { confirmation_token: token });
    expect(otherTool.isError).toBe(true);

    const otherUser = await rpc(bob, "unsubscribe_from_events", {
      subscription_id: "11111111-1111-4111-8111-111111111111",
      confirmation_token: token,
    });
    expect(otherUser.isError).toBe(true);
  });
});
