// Step 20: billing settings read from the Worker's bindings, in one place.
import { env } from "cloudflare:workers";
import { memoryBillingStore } from "./memory-store";
import { neonBillingStore } from "./neon-store";
import type { BillingStore } from "./store";
import type { StripePrices } from "./stripe";

/** Neon in every deployment; the in-memory store only when the Vitest config says "test". */
export function billingStore(): BillingStore {
  return (env.BILLING_STORE as string) === "test" ? memoryBillingStore : neonBillingStore;
}

/** The Stripe TEST-mode price ids of the paid plans (empty when not configured). */
export function stripePrices(): StripePrices {
  return { pro: env.STRIPE_PRICE_PRO ?? "", team: env.STRIPE_PRICE_TEAM ?? "" };
}

/**
 * False for the ChatGPT directory listing (UPGRADE_PROMOTION "off"): limits are
 * still enforced, but nothing promotes a plan or links to a checkout.
 */
export function upgradePromotionOn(): boolean {
  return (env.UPGRADE_PROMOTION as string) !== "off";
}

/** The sentence a limit message ends with, or null when promotion is off. */
export function upgradeHint(): string | null {
  if (!upgradePromotionOn()) return null;
  return "A company admin can raise the limit with the upgrade_plan tool, which opens Stripe Checkout in the browser, outside the chat.";
}
