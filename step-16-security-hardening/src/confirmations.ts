// Step 16: the confirmation gate for destructive tools.
//
// A tool that deletes or replaces business data must not run on the model's
// say-so. Before it runs, the person has to confirm what will happen:
//
//   1. Modern clients get a form (elicitation) that says exactly what will
//      happen and asks the person to type a value: the identifier the action
//      targets (an email, document id, run id or subscription id) or, when the
//      action has no identifier, the tool's name.
//   2. Clients that cannot show a form get the two-call fallback: the first
//      call changes nothing and returns a summary plus a sealed token; the
//      second call must send that token back with the same arguments.
//
// The state that crosses the wire is sealed with HMAC-SHA256 by the SDK's
// createRequestStateCodec. The key is a Wrangler secret
// (CONFIRMATION_HMAC_SECRET), never in the repo. The state is bound to:
//
//     <orgId> NUL <userId> NUL <tool name> NUL <canonical JSON of the arguments>
//
// The bind callback's value is stored as a 16-byte HMAC tag, not in the clear.
// The sealed envelope also carries an expiry (5 minutes) and a second HMAC over
// the whole envelope. On retry, verify() checks the outer HMAC, the expiry and
// the bind tag, so a changed argument, a different person or company, a changed
// state or an expired one is refused before the handler does anything.
//
// Nothing secret is ever asked for in a form: no passwords, tokens or payment
// details. The confirmation phrase is an identifier the person can read in the
// conversation.
import { env } from "cloudflare:workers";
import {
  CLIENT_CAPABILITIES_META_KEY,
  acceptedContent,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  type CallToolResult,
  type InputRequiredResult,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "./tenant";
import { auditToolCall } from "./audit";

/** How long a confirmation stays valid. Short on purpose: confirm, then act. */
export const CONFIRMATION_TTL_SECONDS = 5 * 60;

/** The identifier of the single form field the retry sends back. */
const CONFIRM_KEY = "confirm";

/**
 * The extra tool argument used by the two-call fallback. Adding it to a tool's
 * input schema keeps the field visible to clients; it is optional and must be
 * left out of a normal call.
 */
export const confirmationTokenField = z
  .string()
  .min(1)
  .max(4_096)
  .optional()
  .describe(
    "Only for clients that cannot show a confirmation form. Leave it out on a normal call. When the tool replies that it needs confirmation and gives you a confirmation_token, call again with the same arguments and put that token here.",
  );

/** What a destructive tool tells the person before it runs. */
export type ConfirmedAction = {
  /** The tool's registered name. */
  tool: string;
  /** One or two sentences saying exactly what will happen. */
  summary: string;
  /** The exact value the person must type (an identifier, or the tool name). */
  phrase: string;
};

/**
 * The result of the gate: either the caller may run the action, or the handler
 * returns `result` (a form request, the fallback prompt, a refusal or a
 * cancellation) and changes nothing.
 */
export type ConfirmationGate =
  | { kind: "confirmed" }
  | { kind: "stopped"; result: CallToolResult | InputRequiredResult };

/** The payload sealed inside requestState. It is readable by the client, so it
 *  holds no secret: only the identity, tool, argument hash and the phrase the
 *  person was already shown. */
type ConfirmationState = {
  orgId: string;
  userId: string;
  tool: string;
  argsHash: string;
  phrase: string;
};



const refused = (explanation: string, tool: string): ConfirmationGate => ({
  kind: "stopped",
  result: {
    isError: true,
    content: [
      {
        type: "text",
        text: `${explanation} Nothing was changed. Call ${tool} again to start over.`,
      },
    ],
  },
});

/** JSON with object keys sorted, so the same arguments always bind the same way. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  const entries = Object.entries(record)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}

/** The arguments the user is confirming; the fallback token is not one of them. */
function argsWithoutToken(args: Record<string, unknown>): Record<string, unknown> {
  const { confirmation_token: _token, ...rest } = args;
  return rest;
}

/**
 * Exactly what the codec's bind callback puts in, before it is HMAC'd:
 * the company, the user, the tool and the canonical arguments, separated by a
 * NUL byte so no field can bleed into the next. Exported so tests and the
 * security notes can show it.
 */
export function confirmationBinding(
  tenant: Pick<TenantContext, "orgId" | "userId">,
  tool: string,
  args: Record<string, unknown>,
): string {
  return `${tenant.orgId}\u0000${tenant.userId}\u0000${tool}\u0000${canonicalJson(argsWithoutToken(args))}`;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** True when the request's own capabilities declare form-mode elicitation. */
function supportsFormElicitation(mcp: ServerContext): boolean {
  const envelope = mcp.mcpReq.envelope as Record<string, unknown> | undefined;
  const capabilities = envelope?.[CLIENT_CAPABILITIES_META_KEY] as
    | { elicitation?: { form?: unknown } }
    | undefined;
  return capabilities?.elicitation?.form != null;
}

/**
 * The gate every destructive tool runs before doing anything.
 *
 * First call (no state): mint a sealed state and either return a form-mode
 * elicitation (client supports it) or the two-call fallback summary + token.
 *
 * Retry (state or confirmation_token): verify the seal, expiry and binding,
 * then require the typed phrase for the form path. Any failure changes nothing.
 */
export async function requireConfirmation(
  mcp: ServerContext,
  tenant: TenantContext,
  action: ConfirmedAction,
  args: Record<string, unknown>,
): Promise<ConfirmationGate> {
  const secret = env.CONFIRMATION_HMAC_SECRET;
  if (typeof secret !== "string" || new TextEncoder().encode(secret).byteLength < 32) {
    // Fail closed: without the key we cannot seal a confirmation.
    auditToolCall(tenant, action.tool, "error");
    return {
      kind: "stopped",
      result: {
        isError: true,
        content: [
          {
            type: "text",
            text: "Confirmation is not configured on this server, so nothing was changed. Ask the server administrator to set CONFIRMATION_HMAC_SECRET (at least 32 bytes).",
          },
        ],
      },
    };
  }

  const binding = confirmationBinding(tenant, action.tool, args);
  const codec = createRequestStateCodec<ConfirmationState>({
    key: secret,
    ttlSeconds: CONFIRMATION_TTL_SECONDS,
    bind: () => binding,
  });
  const argsHash = await sha256Hex(canonicalJson(argsWithoutToken(args)));

  const wireState = mcp.mcpReq.requestState<string>();
  const fallbackToken = typeof args.confirmation_token === "string" ? args.confirmation_token : undefined;
  const incoming = typeof wireState === "string" ? wireState : fallbackToken;

  // ---------- first call: ask ----------
  if (incoming === undefined) {
    const token = await codec.mint(
      { orgId: tenant.orgId, userId: tenant.userId, tool: action.tool, argsHash, phrase: action.phrase },
      mcp,
    );

    if (supportsFormElicitation(mcp)) {
      return {
        kind: "stopped",
        result: inputRequired({
          requestState: token,
          inputRequests: {
            [CONFIRM_KEY]: inputRequired.elicit({
              message: `${action.summary}\n\nType ${JSON.stringify(action.phrase)} to confirm.`,
              requestedSchema: {
                type: "object",
                properties: {
                  confirmation: {
                    type: "string",
                    title: "Type to confirm",
                    description: `Type ${JSON.stringify(action.phrase)} exactly.`,
                  },
                },
                required: ["confirmation"],
              },
            }),
          },
        }),
      };
    }

    return {
      kind: "stopped",
      result: {
        // isError keeps clients (and the SDK's output-schema check) from
        // treating this "nothing ran yet, here is how to go ahead" message as
        // a successful result.
        isError: true,
        content: [
          {
            type: "text",
            text:
              `${action.summary}\n\nNothing has run yet: this client cannot show a confirmation form. ` +
              `To go ahead, call ${action.tool} again with the same arguments and this extra argument:\n\n` +
              `  "confirmation_token": ${JSON.stringify(token)}\n\n` +
              `The token is sealed to you, your company, this tool and these exact arguments, and it expires in ${CONFIRMATION_TTL_SECONDS / 60} minutes. ` +
              `If you do not want this, do nothing.`,
          },
        ],
      },
    };
  }

  // ---------- retry: verify ----------
  let state: ConfirmationState;
  try {
    state = await codec.verify(incoming, mcp);
  } catch {
    return refused(
      "This confirmation is not valid: it may have expired, been changed, or belong to another person or company.",
      action.tool,
    );
  }
  if (
    state === null ||
    typeof state !== "object" ||
    state.orgId !== tenant.orgId ||
    state.userId !== tenant.userId ||
    state.tool !== action.tool ||
    state.argsHash !== argsHash
  ) {
    return refused("This confirmation does not match this caller, tool or these arguments.", action.tool);
  }

  // Fallback path: the token itself proves the person saw the summary.
  if (typeof wireState !== "string" && fallbackToken !== undefined) {
    return { kind: "confirmed" };
  }

  // Form path: the person's typed answer must be present and exact.
  const answer = inputResponse(mcp.mcpReq.inputResponses, CONFIRM_KEY);
  if (answer.kind === "elicit" && answer.action !== "accept") {
    return {
      kind: "stopped",
      // A tool that declares an output schema must return structured content
      // for a successful result. "Cancelled" is not success (nothing ran), so
      // it is marked isError while the text stays calm and clear.
      result: {
        isError: true,
        content: [{ type: "text", text: `Cancelled: ${action.summary} Nothing was changed.` }],
      },
    };
  }
  const accepted = acceptedContent(
    mcp.mcpReq.inputResponses,
    CONFIRM_KEY,
    z.object({ confirmation: z.string() }),
  );
  if (accepted === undefined) {
    return {
      kind: "stopped",
      result: {
        isError: true,
        content: [
          {
            type: "text",
            text: `The confirmation answer was not included, so nothing was changed. Call ${action.tool} again and confirm when asked.`,
          },
        ],
      },
    };
  }
  if (accepted.confirmation.trim() !== state.phrase) {
    return {
      kind: "stopped",
      result: {
        isError: true,
        content: [
          {
            type: "text",
            text: `That confirmation did not match, so nothing was changed. To continue, call ${action.tool} again and type ${JSON.stringify(state.phrase)} exactly.`,
          },
        ],
      },
    };
  }
  return { kind: "confirmed" };
}
