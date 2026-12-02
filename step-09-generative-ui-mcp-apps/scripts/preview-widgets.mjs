// Step 09: a local preview of the widgets in a real browser, with a real
// MCP Apps host bridge and SAFE MOCK DATA (widgets/preview/host.ts).
//
//   npm run preview:widgets       then open http://127.0.0.1:5179/
//
// Serves ONE page on 127.0.0.1 only (not reachable from other machines). It
// reads no secrets and talks to no server: tool calls are answered by the mock.
// Stop it with Ctrl+C.
import { build } from "esbuild";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const pages = {};
for (const file of ["orders-table", "sales-chart", "order-form"]) {
  pages[file] = await readFile(path.join(ROOT, "dist", "widgets", `${file}.html`), "utf8");
}
const host = await build({
  entryPoints: [path.join(ROOT, "widgets", "preview", "host.ts")],
  bundle: true,
  write: false,
  format: "iife",
  platform: "browser",
  target: "es2022",
  logLevel: "silent",
});
const js = `const WIDGET_PAGES=${JSON.stringify(pages)};\n${host.outputFiles[0].text}`.replace(/<\/script/gi, "<\\/script");

const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Stockroom widget preview (mock data)</title>
<style>
body{font:14px system-ui;margin:16px;background:#fff;color:#111}
body[data-theme=dark]{background:#1b1d22;color:#eee}
iframe{width:100%;max-width:720px;border:1px solid #8884;border-radius:10px;min-height:120px;display:block;margin:12px 0}
button{margin:0 4px 4px 0}
pre{font-size:12px;background:#8881;padding:8px;max-height:220px;overflow:auto;white-space:pre-wrap}
</style></head><body>
<h1 style="font-size:16px">Widget preview: real AppBridge host, MOCK data only</h1>
<div>
<button data-scenario="orders">OrdersTable</button>
<button data-scenario="orders-empty">OrdersTable (empty)</button>
<button data-scenario="orders-bad">OrdersTable (invalid payload)</button>
<button data-scenario="chart">SalesChart</button>
<button data-scenario="form">OrderForm</button>
<button data-scenario="form-ready">OrderForm (customer prefilled)</button>
<button id="theme">Toggle host theme</button>
<button id="fail">Make next create_order fail</button>
</div>
<iframe id="frame" title="widget"></iframe>
<pre id="log" aria-label="Host log"></pre>
<script>${js}</script></body></html>`;

const PORT = 5179;
createServer((req, res) => {
  if (req.url !== "/" && req.url !== "/index.html") {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(html);
}).listen(PORT, "127.0.0.1", () => console.log(`preview-widgets: http://127.0.0.1:${PORT}/ (mock data; Ctrl+C to stop)`));
