// Step 08: loads each company's sales policies and product descriptions,
// embedded, into THAT company's own database.
//
//   npm run embed -- --org alpha-traders=<orgId> --org beta-retail=<orgId>
//   (add --embedder test to load test vectors instead of bge-m3; default workers-ai)
//
// For each --org <policy folder>=<company id>:
//   1. The company must exist in the step-19 auth D1; its database (shared
//      neondb or its dedicated database) is chosen like the tenant router does
//      (scripts/tenant-resolve.mjs), and the connection must be on the step-19
//      branch (NEON_DEV_BRANCH_ID). Earlier steps' branches are refused.
//   2. data/policies/<folder>/*.md is split into ONE passage per rule with the
//      Worker's own splitPolicyDocument(); every passage and every product
//      description of THIS company is embedded (before any transaction opens).
//   3. ONE transaction per company: each document's old passages and row are
//      deleted and the new ones inserted (so running it twice gives the same
//      result: idempotent), and the products' description embeddings are set.
//      Every statement names the company as $1; nothing touches another company.
//
// Runs as the OWNER role (DATABASE_URL), because stockroom_app may not UPDATE
// products. Prints counts only: never texts, vectors, hosts or tokens.
import { Client, neonConfig } from "@neondatabase/serverless";
import { passageText, toVectorLiteral } from "../src/retrieval-core.ts";
import { embedderFor, fail, loadCompanyPolicies } from "./retrieval-lib.mjs";
import { databaseForCompany } from "./tenant-resolve.mjs";
import { assertBranch, safe } from "./tenant-dbs.mjs";

neonConfig.webSocketConstructor = globalThis.WebSocket;
const SCRIPT = "embed";

const args = process.argv.slice(2);
const embedderArg = args.includes("--embedder") ? args[args.indexOf("--embedder") + 1] : "workers-ai";
const targets = [];
args.forEach((arg, i) => {
  if (arg === "--org") {
    const [folder, orgId] = String(args[i + 1]).split("=");
    targets.push({ folder, orgId });
  }
});
if (targets.length === 0) fail(SCRIPT, "usage: embed.mjs --org <policy folder>=<orgId> [--org ...] [--embedder workers-ai|test]");
if (new Set(targets.map((t) => t.orgId)).size !== targets.length) fail(SCRIPT, "each company may appear only once");

let embedder;
try {
  embedder = embedderFor(embedderArg);
} catch (error) {
  fail(SCRIPT, error.message);
}

for (const { folder, orgId } of targets) {
  const db = await databaseForCompany(SCRIPT, orgId);
  let documents;
  try {
    documents = await loadCompanyPolicies(folder);
  } catch (error) {
    fail(SCRIPT, `${folder}: ${error.message}`);
  }

  const client = new Client({ connectionString: db.url });
  await client.connect().catch((error) => fail(SCRIPT, `could not connect: ${safe(error)}`));
  try {
    await assertBranch(SCRIPT, client);

    // Embed first (network), then write everything in one short transaction.
    const passageVectors = [];
    for (const doc of documents) {
      passageVectors.push(await embedder.embed(doc.passages.map((p) => passageText(doc.title, p.content))));
    }
    const { rows: products } = await client.query(
      "SELECT product_id, description FROM public.products WHERE org_id = $1 AND description IS NOT NULL ORDER BY product_id",
      [orgId],
    );
    const productVectors = products.length ? await embedder.embed(products.map((p) => p.description)) : [];

    await client.query("BEGIN");
    try {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('learn-mcp-step-19:embed'))");
      for (const [i, doc] of documents.entries()) {
        await client.query("DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2", [orgId, doc.document_id]);
        await client.query("DELETE FROM public.policy_documents WHERE org_id = $1 AND document_id = $2", [orgId, doc.document_id]);
        await client.query(
          "INSERT INTO public.policy_documents (org_id, document_id, title, updated_by) VALUES ($1, $2, $3, 'embed-script')",
          [orgId, doc.document_id, doc.title],
        );
        await client.query(
          `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding, embedding_model)
           SELECT $1, $2, t.line, t.content, t.embedding::vector, $6
           FROM unnest($3::int[], $4::text[], $5::text[]) AS t(line, content, embedding)`,
          [orgId, doc.document_id, doc.passages.map((p) => p.line), doc.passages.map((p) => p.content), passageVectors[i].map(toVectorLiteral), embedder.name],
        );
      }
      for (const [i, product] of products.entries()) {
        await client.query(
          "UPDATE public.products SET description_embedding = $3::vector, description_embedding_model = $4 WHERE org_id = $1 AND product_id = $2",
          [orgId, product.product_id, toVectorLiteral(productVectors[i]), embedder.name],
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
    const passages = documents.reduce((n, d) => n + d.passages.length, 0);
    console.log(`${folder}: ${documents.length} document(s), ${passages} passage(s), ${products.length} product embedding(s) -> ${db.tier} database ${db.database} (embedder ${embedder.name})`);
  } catch (error) {
    fail(SCRIPT, `${folder}: nothing was changed (rolled back): ${error?.code ? safe(error) : error.message}`);
  } finally {
    await client.end();
  }
}
console.log("embed: done");
