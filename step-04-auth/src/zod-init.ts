// Bundler workaround. MUST stay the first import in index.ts.
//
// Better Auth loads some of its code with dynamic import(). Because of that,
// esbuild (which Wrangler uses to bundle the Worker) wraps zod in a "lazy
// init" function. zod's package says it has no side effects, so esbuild then
// skipped the init call in front of the MCP SDK's schema file, and
// `wrangler dev` crashed at startup with "ZodLazy is not a constructor".
// (The Vitest suite could not catch this: it loads modules one by one instead
// of running the bundle.)
//
// A dynamic import is always turned into an explicit init call by esbuild, so
// awaiting one here, first, initialises zod before any other module's
// top-level code runs. It loads nothing from the network and adds no behaviour.
const z = await import("zod/v4");

export const ZOD_READY: boolean = typeof z.lazy === "function";
