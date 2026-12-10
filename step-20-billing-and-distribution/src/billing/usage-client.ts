// Step 20: the ONLY way code reaches a company's UsageMeter. The name is built
// by the step 7 helper from the verified context (org:<orgId>), so a caller can
// never choose another company's meter.
import { env } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "../tenant";
import type { UsageMeter } from "./usage-meter";

export function meterFor(ctx: Pick<TenantContext, "orgId" | "userId">): DurableObjectStub<UsageMeter> {
  return env.USAGE_METER.getByName(tenantObjectName(ctx, "company"));
}
