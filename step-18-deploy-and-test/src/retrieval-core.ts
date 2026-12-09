// Step 08: the pure, dependency-free core of search by meaning.
//
// This file has NO imports on purpose: the Worker (src/retrieval.ts), the unit
// tests AND the Node scripts (scripts/embed.mjs, scripts/eval-retrieval.mjs,
// which load it with Node's built-in TypeScript type stripping) all use the
// SAME code for splitting documents, the test embedder, the vector checks and
// the thresholds. One copy means the eval measures what the server runs.
//
// Only "erasable" TypeScript is used here (types, `as const`), so Node can run
// it without a build step.

/** The embeddings model (Workers AI) and the length of every vector it returns. */
export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;

/** Which embedder produced a vector. Stored with every passage, so the two are never mixed. */
export type EmbedderName = "workers-ai" | "test";
export const EMBEDDER_NAMES: readonly EmbedderName[] = ["workers-ai", "test"];

/**
 * The lowest cosine similarity a passage (or product) needs to be returned.
 * Below it the tool abstains. Each embedder has its own scale, so each has its
 * own threshold. The workers-ai values were tuned on the real model with
 * evals/retrieval.json (see RETRIEVAL.md for the measurements).
 */
export const THRESHOLDS: Record<EmbedderName, { policy: number; product: number; productConfident: number }> = {
  "workers-ai": { policy: 0.5, product: 0.55, productConfident: 0.6 },
  // The test embedder has no borderline band (both values equal).
  test: { policy: 0.2, product: 0.15, productConfident: 0.15 },
};

/**
 * Step 18 fix (eval-28): should find_products return this product?
 *
 * Measured on staging with bge-m3 (45 questions: 25 real needs, 20 things the
 * catalog does not sell), similarity alone cannot separate the two near the
 * threshold: "energy saving kitchen gadgets" scored Dishwash Liquid 0.577 and
 * "cooking oil" 0.557, while the genuine "fruit juice for a kids party" scored
 * Mango Juice 0.578. A higher global threshold would trade one error for another.
 *
 * So the score is read in two bands:
 *   - at or above productConfident (0.60): a match by meaning alone;
 *   - between product (0.55) and productConfident: a match only if the
 *     question also shares a word stem with the product's name, description or
 *     category (Postgres full-text search, computed by FIND_PRODUCTS_SQL).
 * Below product (0.55) nothing is returned, as before.
 */
export function isProductMatch(similarity: number, wordMatch: boolean, t: { product: number; productConfident: number }): boolean {
  if (similarity >= t.productConfident) return true;
  return similarity >= t.product && wordMatch;
}

/** How many passages search_sales_policy returns at most ("top three"). */
export const POLICY_TOP_K = 3;

// Limits for add_policy_document (and the files npm run embed loads).
export const MAX_DOCUMENT_CHARS = 8000;
export const MAX_RULES = 40;
export const MAX_RULE_CHARS = 600;
export const DOCUMENT_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

// Nearest passages by cosine distance (<=>), only this company's, only those
// embedded by the same model as the question. similarity = 1 - distance.
// ORDER BY is the distance alone, so an HNSW index can serve it (migration 0009).
export const SEARCH_POLICY_SQL = `
SELECT p.document_id,
       d.title AS document_title,
       p.line,
       p.content,
       (1 - (p.embedding <=> $2::vector))::float8 AS similarity
FROM public.policy_passages AS p
JOIN public.policy_documents AS d ON d.org_id = p.org_id AND d.document_id = p.document_id
WHERE p.org_id = $1 AND p.embedding_model = $3
ORDER BY p.embedding <=> $2::vector
LIMIT $4`;

export type Passage = { line: number; content: string };

/** A document that cannot be stored, with a sentence the model can act on. */
export class DocumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DocumentError";
  }
}

/**
 * Splits a policy document into ONE passage per rule, so every answer can cite
 * exactly one rule. Each non-empty line is a rule; a leading "1." / "2)" /
 * "-" is removed. `line` is the rule's position (1, 2, 3, ...), which is the
 * number a person sees in the document. Lines starting with "#" are headings
 * and are skipped.
 */
export function splitPolicyDocument(text: string): Passage[] {
  if (text.length > MAX_DOCUMENT_CHARS) {
    throw new DocumentError(`The document is too large: ${text.length} characters, the limit is ${MAX_DOCUMENT_CHARS}. Split it into smaller documents.`);
  }
  const rules = text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((raw) => raw.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"))
    .map((line) => line.replace(/^(\d{1,3}[.)]|[-*•])\s+/, "").trim())
    .filter((line) => line.length > 0);
  if (rules.length === 0) throw new DocumentError("The document has no rules. Write one rule per line, for example \"1. ...\".");
  if (rules.length > MAX_RULES) {
    throw new DocumentError(`The document has ${rules.length} rules, the limit is ${MAX_RULES}. Split it into smaller documents.`);
  }
  const tooLong = rules.findIndex((rule) => rule.length > MAX_RULE_CHARS);
  if (tooLong >= 0) {
    throw new DocumentError(`Rule ${tooLong + 1} is longer than ${MAX_RULE_CHARS} characters. Keep one short rule per line.`);
  }
  return rules.map((content, index) => ({ line: index + 1, content }));
}

/**
 * The text that is embedded for a passage: the document title gives a short
 * rule its context ("Returns policy: ... 7 days ..."). The stored `content` is
 * the rule alone, which is what the tool quotes.
 */
export function passageText(title: string, content: string): string {
  return `${title}: ${content}`;
}

/** Throws unless there is exactly one vector per text, each of 1,024 finite numbers. */
export function assertVectors(vectors: unknown, expectedCount: number): asserts vectors is number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expectedCount) {
    throw new Error(`embedding: expected ${expectedCount} vector(s), got ${Array.isArray(vectors) ? vectors.length : "none"}`);
  }
  vectors.forEach((vector, index) => {
    if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(`embedding: vector ${index} has ${Array.isArray(vector) ? vector.length : "no"} numbers, expected ${EMBEDDING_DIMENSIONS}`);
    }
    if (!vector.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new Error(`embedding: vector ${index} contains a value that is not a finite number`);
    }
  });
}

/** pgvector's text format: "[0.1,0.2,...]". Sent as a $n parameter and cast with ::vector. */
export function toVectorLiteral(vector: number[]): string {
  return `[${vector.join(",")}]`;
}

/** Cosine similarity, the same number pgvector gives as 1 - (a <=> b). */
export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

// ---------- the deterministic test embedder ----------
//
// For unit tests and CI only: no network, no account, the same vector for the
// same text on every machine. It is NOT a language model. It hashes words
// (after light stemming and a small table of business synonyms) and word
// pieces into 1,024 buckets, so texts that share words or close word forms get
// similar vectors. That is enough to test the pipeline (splitting, storing,
// ranking, citing, abstaining, tenant scoping) and to catch a regression in
// it; it says nothing about how well the real model understands meaning. The
// real model is measured separately (npm run eval:retrieval:real).

const STOPWORDS = new Set(
  ("a an the and or but if of to in on at for from by with without into as is are was were be been being it its " +
    "this that these those i we you he she they them our your my me us can could may might must shall should will " +
    "would do does did done have has had what which who whom whose when where why how any all some no not than then " +
    "there their about up down out over under again very just so too also only own same other such each per").split(" "),
);

// A few business words people use for what the policies call something else.
// Each maps to the word the policies use. Kept short and generic on purpose.
const SYNONYMS: Record<string, string> = {
  markdown: "discount", reduction: "discount", off: "discount", rebate: "discount", deal: "discount",
  highest: "maximum", biggest: "maximum", most: "maximum", largest: "maximum", max: "maximum", top: "maximum", limit: "maximum",
  allow: "approve", approval: "approve", authorise: "approve", authorize: "approve", sign: "approve", permission: "approve",
  refund: "return", money: "refund", back: "return", exchange: "return", send: "return",
  client: "customer", shopper: "customer", buyer: "customer", account: "customer",
  bill: "invoice", invoices: "invoice", pay: "paid", payment: "paid", owe: "overdue", late: "overdue", unpaid: "overdue",
  ship: "order", shipping: "order", deliver: "delivery", delivered: "delivery",
  cashier: "staff", employee: "staff", salesperson: "staff", clerk: "staff", worker: "staff",
  fridge: "chilled", cold: "chilled", refrigerated: "chilled", frozen: "chilled", dairy: "chilled", butter: "chilled", milk: "chilled",
  opened: "open", unsealed: "open", used: "open",
  receipt: "receipt", proof: "receipt",
  loyalty: "loyalty", member: "loyalty", rewards: "loyalty",
  credit: "credit", tab: "credit", borrow: "credit",
  new: "new", first: "first", firsttime: "first",
};

function stem(word: string): string {
  if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith("ed")) return word.slice(0, -2);
  if (word.length > 4 && word.endsWith("es")) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

function tokens(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.toLowerCase().match(/[a-z]+|\d+/g) ?? []) {
    if (STOPWORDS.has(raw)) continue;
    const word = SYNONYMS[raw] ?? SYNONYMS[stem(raw)] ?? stem(raw);
    out.push(word);
  }
  return out;
}

/** FNV-1a 32-bit hash: small, fast and the same everywhere. */
function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function addFeature(vector: number[], feature: string, weight: number): void {
  const hash = fnv1a(feature);
  const index = hash % EMBEDDING_DIMENSIONS;
  // The sign bit spreads unrelated features so they cancel out on average.
  vector[index] += (hash & 0x80000000) === 0 ? weight : -weight;
}

/** One deterministic 1,024-number unit vector per text. */
export function testEmbed(texts: string[]): number[][] {
  return texts.map((text) => {
    const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
    for (const word of tokens(text)) {
      addFeature(vector, `w:${word}`, 1);
      // Word pieces (4 letters) give related word forms some overlap.
      if (word.length >= 5) for (let i = 0; i + 4 <= word.length; i++) addFeature(vector, `g:${word.slice(i, i + 4)}`, 0.25);
    }
    const norm = Math.sqrt(vector.reduce((sum, n) => sum + n * n, 0));
    // An empty text (only stopwords) gets a fixed vector that matches nothing well.
    if (norm === 0) {
      vector[0] = 1;
      return vector;
    }
    return vector.map((n) => n / norm);
  });
}
