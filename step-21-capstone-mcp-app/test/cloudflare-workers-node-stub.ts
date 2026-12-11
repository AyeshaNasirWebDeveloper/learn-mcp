// Step 18: a stand-in for the Workers-only module "cloudflare:workers", used ONLY
// by vitest.db.config.ts (the Neon integration tests, which run in plain Node).
// Those tests import SQL and helpers from src/ whose import graph reaches
// modules that `import { env } from "cloudflare:workers"`. Node cannot load that
// module, so the whole file failed before a single test ran. The DB tests never
// call the code that reads env, DurableObject or WorkflowEntrypoint: anything
// that does will see an empty env and fail loudly, not silently pass.
export const env: Record<string, unknown> = {};
export class DurableObject {}
export class WorkflowEntrypoint {}
