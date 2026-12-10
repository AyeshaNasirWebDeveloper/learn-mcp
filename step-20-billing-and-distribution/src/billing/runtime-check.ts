// Step 20: the plan check for work that runs LATER (queue consumers, the sales
// report Workflow). Authority at run time applies to plans too: work queued on
// a paid plan stops if that plan is cancelled before it runs.
//
// The envelope's queuedAt is compared with the time of the Stripe event that
// moved the company to Free. A company that was already on Free when it queued
// the work is not affected. A store failure throws, so the queue or Workflow
// retries instead of running work the company may no longer have.
import type { TenantEnvelope } from "../tenant";
import { billingStore } from "./config";

export async function planCancelledSinceQueued(envelope: TenantEnvelope): Promise<boolean> {
  if (envelope.queuedAt === undefined) return false;
  return billingStore().cancelledSince(envelope.orgId, envelope.queuedAt);
}
