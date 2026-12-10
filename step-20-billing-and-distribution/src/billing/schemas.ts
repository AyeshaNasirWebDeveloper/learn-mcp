// Step 20: the shape of get_my_plan's answer. A plain Zod module (no Worker
// imports), so the plan widget checks results with the SAME schema the server
// declares.
import { z } from "zod";

export const getMyPlanOutputSchema = z.object({
  plan_id: z.enum(["free", "pro", "team"]),
  plan_name: z.string(),
  period: z.string().describe("The UTC calendar month being counted, YYYY-MM."),
  monthly_limit: z.number().int(),
  used: z.number().int(),
  remaining: z.number().int(),
  resets_at: z.string().describe("When the count goes back to zero (ISO 8601, UTC)."),
  upgrade: z
    .object({
      available: z.boolean(),
      how: z.string().nullable(),
    })
    .describe("How this company can get a higher limit. how is null where upgrades are not offered."),
});
