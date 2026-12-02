// Config for `npm run test:widgets`: the React widgets, rendered in happy-dom
// (a browser-like DOM in Node). No host, no network: each test gives the
// widget a fake host (callServerTool, updateModelContext) and checks what it
// renders and which tool calls it makes.
import { defineConfig } from "vitest/config";

export default defineConfig({
  oxc: { jsx: { runtime: "automatic" } },
  test: {
    environment: "happy-dom",
    include: ["test/widgets/**/*.test.tsx", "test/widgets/**/*.test.ts"],
  },
});
