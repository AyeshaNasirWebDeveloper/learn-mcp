// Shared by scripts/embed.mjs and scripts/eval-retrieval.mjs (Step 08).
//
// - loadCompanyPolicies(): reads data/policies/<company>/*.md and splits each
//   document with the SAME splitPolicyDocument() the Worker uses.
// - embedderFor(): the test embedder (no network) or bge-m3 on Workers AI over
//   the REST API, with WORKERS_AI_API_TOKEN and WORKERS_AI_ACCOUNT_ID from the
//   git-ignored .env.embed. The token is only ever sent in the Authorization
//   header to api.cloudflare.com; it is never printed. Texts are never logged.
//
// src/retrieval-core.ts is TypeScript with no imports; Node 24 runs it directly
// (built-in type stripping), so scripts and Worker share one implementation.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EMBEDDING_MODEL, assertVectors, splitPolicyDocument, testEmbed } from "../src/retrieval-core.ts";

export const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const COMPANY = /^[a-z0-9][a-z0-9-]{0,39}$/;

export function fail(script, message) {
  console.error(`${script}: ${message}`);
  process.exit(1);
}

/** The company's documents: [{ document_id, title, passages: [{ line, content }] }]. */
export async function loadCompanyPolicies(company) {
  if (!COMPANY.test(company ?? "")) throw new Error("company folder names are lower-case letters, digits and '-'");
  const dir = path.join(ROOT, "data", "policies", company);
  const files = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort();
  if (files.length === 0) throw new Error(`no documents in data/policies/${company}`);
  const documents = [];
  for (const file of files) {
    const text = (await readFile(path.join(dir, file), "utf8")).replace(/\r\n/g, "\n");
    const title = text.split("\n").find((line) => line.startsWith("# "))?.slice(2).trim();
    if (!title) throw new Error(`${company}/${file}: the first "# " line (the title) is missing`);
    documents.push({ document_id: file.slice(0, -3), title, passages: splitPolicyDocument(text) });
  }
  return documents;
}

const BATCH = 50;

/** An embedder: { name, embed(texts) -> number[][] }, each vector checked to have 1,024 numbers. */
export function embedderFor(name) {
  if (name === "test") {
    return { name, embed: async (texts) => { const v = testEmbed(texts); assertVectors(v, texts.length); return v; } };
  }
  if (name !== "workers-ai") throw new Error("--embedder must be test or workers-ai");
  const token = process.env.WORKERS_AI_API_TOKEN;
  const account = process.env.WORKERS_AI_ACCOUNT_ID;
  if (!token || token.startsWith("replace-")) throw new Error("WORKERS_AI_API_TOKEN is not set in .env.embed");
  if (!/^[0-9a-f]{32}$/.test(account ?? "")) throw new Error("WORKERS_AI_ACCOUNT_ID in .env.embed must be your 32-character account id");
  const url = `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${EMBEDDING_MODEL}`;
  return {
    name,
    async embed(texts) {
      const out = [];
      for (let i = 0; i < texts.length; i += BATCH) {
        const batch = texts.slice(i, i + BATCH);
        const response = await fetch(url, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ text: batch }),
        });
        // Only the status is reported: the body could echo request details.
        if (!response.ok) throw new Error(`Workers AI returned HTTP ${response.status}`);
        const body = await response.json();
        const data = body?.result?.data;
        assertVectors(data, batch.length);
        out.push(...data);
      }
      return out;
    },
  };
}
