// Step 08: the embed() helper the Worker uses.
//
// Production: Workers AI through the AI binding (wrangler.jsonc "ai"), model
// @cf/baai/bge-m3, which returns 1,024 numbers per text. The Worker needs no
// API token for this; the binding is the permission.
// Tests and CI: the deterministic test embedder (retrieval-core.ts), chosen by
// the EMBEDDER variable ("test"), so they need no network and no login.
//
// The question and the passages MUST be embedded by the same model: vectors
// from two different models live in different spaces, and comparing them
// gives meaningless similarities. That is why every stored passage records
// the embedder that made it, and the search only compares with passages made
// by the same one.
//
// Nothing here logs the text being embedded: questions and policies are
// company data.
import { EMBEDDING_MODEL, assertVectors, testEmbed, type EmbedderName } from "./retrieval-core";

export type Embedder = {
  readonly name: EmbedderName;
  /** One vector of 1,024 numbers per text, in the same order. Throws EmbeddingError. */
  embed(texts: string[]): Promise<number[][]>;
};

/** A failure to embed. Its message is fixed and safe to show; details stay on the server. */
export class EmbeddingError extends Error {
  constructor() {
    super("The embeddings service did not return valid vectors.");
    this.name = "EmbeddingError";
  }
}

// bge-m3 accepts a batch of texts per call; 50 keeps each request small.
const BATCH_SIZE = 50;

type AiLike = { run(model: string, input: { text: string[] }): Promise<unknown> };

/** Workers AI embedder. Exported for tests that pass a fake binding. */
export function workersAiEmbedder(ai: AiLike): Embedder {
  return {
    name: "workers-ai",
    async embed(texts) {
      const vectors: number[][] = [];
      for (let start = 0; start < texts.length; start += BATCH_SIZE) {
        const batch = texts.slice(start, start + BATCH_SIZE);
        let output: unknown;
        try {
          output = await ai.run(EMBEDDING_MODEL, { text: batch });
        } catch (error) {
          console.error("embedding failed", { model: EMBEDDING_MODEL, errorName: error instanceof Error ? error.name : typeof error });
          throw new EmbeddingError();
        }
        const data = (output as { data?: unknown } | null)?.data;
        try {
          assertVectors(data, batch.length);
        } catch (error) {
          // Which check failed (count or length) is logged, never the text.
          console.error("embedding rejected", { model: EMBEDDING_MODEL, reason: error instanceof Error ? error.message : "unknown" });
          throw new EmbeddingError();
        }
        vectors.push(...data);
      }
      return vectors;
    },
  };
}

/** The deterministic test embedder (no network). */
export const testEmbedder: Embedder = {
  name: "test",
  async embed(texts) {
    const vectors = testEmbed(texts);
    assertVectors(vectors, texts.length);
    return vectors;
  },
};

/** The embedder selected by the EMBEDDER variable ("workers-ai" by default). */
export function createEmbedder(env: { EMBEDDER?: string; AI: Ai }): Embedder {
  if (env.EMBEDDER === "test") return testEmbedder;
  if (env.EMBEDDER !== undefined && env.EMBEDDER !== "workers-ai") throw new Error("EMBEDDER must be workers-ai or test");
  return workersAiEmbedder(env.AI as unknown as AiLike);
}
