// Step 11: the ONLY way a tool reaches a UserState Durable Object.
//
// The object's name is built by the step 7 helper tenantObjectName from the
// tenant context of THIS request: org:<orgId>:user:<userId>. Both ids come from
// the verified access token and the membership check (identity.ts), never from
// tool input. So:
//   - a user can only ever reach their own object;
//   - the same user in two companies has two different objects (the company
//     is part of the name), so a draft never crosses companies;
//   - a tool argument cannot pick an object, because no function here takes one.
import type { CallToolResult } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";
import { WRITE_LIMIT, type UserState } from "./user-state";
import { auditToolCall } from "./audit";

/** The caller's own UserState object (the same object from any Worker copy, anywhere). */
export function userStateFor(ctx: Pick<TenantContext, "orgId" | "userId">): DurableObjectStub<UserState> {
  return env.USER_STATE.getByName(tenantObjectName(ctx, "user"));
}

function toolError(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

/**
 * The per-user write rate limit. Every write tool calls this FIRST and returns
 * its result when it is not null. It answers with a recoverable error that
 * tells the model exactly how long to wait.
 *
 * If the object cannot be reached, the write is refused (fail closed): a limit
 * that disappears whenever its store is down would not be a limit.
 */
export async function checkWriteLimit(ctx: TenantContext, tool: string): Promise<CallToolResult | null> {
  try {
    const result = await userStateFor(ctx).hitWriteLimit();
    if (result.allowed) return null;
    // Only the tool and request id are logged: no company or user id.
    console.warn("write rate limit hit", { tool, requestId: ctx.requestId });
    auditToolCall(ctx, tool, "rate_limited");
    return toolError(
      `Rate limit reached: you can make at most ${WRITE_LIMIT} write calls (creating, changing or deleting things) per minute, and you have used them all. ` +
      `Nothing was changed by this call. Wait ${result.retry_after_seconds} second(s) (until ${new Date(result.retry_at).toISOString()}), then try ${tool} again. Reading tools still work meanwhile.`,
    );
  } catch (error) {
    console.error("write rate limit unavailable", { tool, requestId: ctx.requestId, errorName: error instanceof Error ? error.name : typeof error });
    auditToolCall(ctx, tool, "error");
    return toolError(`The rate limiter could not be reached, so ${tool} was not run and nothing was changed. Try again in a few seconds.`);
  }
}
