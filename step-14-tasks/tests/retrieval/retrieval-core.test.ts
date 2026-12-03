// Step 08: the pure parts of retrieval: splitting, vector checks, the test
// embedder, and the Workers AI embedder's validation and batching.
import { describe, expect, it } from "vitest";
import { EmbeddingError, createEmbedder, testEmbedder, workersAiEmbedder } from "../../src/embed";
import {
  DocumentError,
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  THRESHOLDS,
  assertVectors,
  cosineSimilarity,
  passageText,
  splitPolicyDocument,
  testEmbed,
  toVectorLiteral,
} from "../../src/retrieval-core";

describe("splitPolicyDocument", () => {
  it("makes one passage per rule, numbered by position, without headings or list markers", () => {
    const passages = splitPolicyDocument("# Returns policy\n\n1. Unopened items: 14 days.\r\n2) Opened items: 7 days.\n- Damaged: 48 hours.\n");
    expect(passages).toEqual([
      { line: 1, content: "Unopened items: 14 days." },
      { line: 2, content: "Opened items: 7 days." },
      { line: 3, content: "Damaged: 48 hours." },
    ]);
  });

  it("refuses empty, too large, too many rules and overlong rules with clear messages", () => {
    expect(() => splitPolicyDocument("# Only a title\n\n")).toThrow(DocumentError);
    expect(() => splitPolicyDocument("x".repeat(8001))).toThrow(/too large/);
    expect(() => splitPolicyDocument(Array.from({ length: 41 }, (_, i) => `${i + 1}. r`).join("\n"))).toThrow(/limit is 40/);
    expect(() => splitPolicyDocument(`1. ${"z".repeat(601)}`)).toThrow(/longer than 600/);
  });

  it("gives the title as context to the embedded text", () => {
    expect(passageText("Returns policy", "Opened items: 7 days.")).toBe("Returns policy: Opened items: 7 days.");
  });
});

describe("vector checks", () => {
  const ok = new Array<number>(EMBEDDING_DIMENSIONS).fill(0.01);
  it("accepts exactly one vector of 1,024 finite numbers per text", () => {
    expect(() => assertVectors([ok, ok], 2)).not.toThrow();
  });
  it("fails loudly on a wrong count, a wrong length or a non-number", () => {
    expect(() => assertVectors([ok], 2)).toThrow(/expected 2 vector/);
    expect(() => assertVectors([ok.slice(1)], 1)).toThrow(/1023 numbers, expected 1024/);
    expect(() => assertVectors([[...ok.slice(1), Number.NaN]], 1)).toThrow(/finite/);
    expect(() => assertVectors(undefined, 1)).toThrow();
  });
  it("formats pgvector literals", () => {
    expect(toVectorLiteral([0.5, -1, 2])).toBe("[0.5,-1,2]");
  });
});

describe("the test embedder", () => {
  it("is deterministic, 1,024 numbers long and unit length", () => {
    const [a, b] = testEmbed(["Opened items can be returned within 7 days", "Opened items can be returned within 7 days"]);
    expect(a).toEqual(b);
    expect(a).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(Math.sqrt(a.reduce((s, n) => s + n * n, 0))).toBeCloseTo(1, 10);
  });
  it("puts related texts closer than unrelated ones", () => {
    const [rule, related, unrelated] = testEmbed([
      "The maximum discount on any order is 15%.",
      "What is the biggest discount anyone can approve?",
      "Where can employees park their cars?",
    ]);
    expect(cosineSimilarity(rule, related)).toBeGreaterThan(THRESHOLDS.test.policy);
    expect(cosineSimilarity(rule, unrelated)).toBeLessThan(THRESHOLDS.test.policy);
  });
  it("is what EMBEDDER=test selects (the vitest config sets it)", () => {
    expect(createEmbedder({ EMBEDDER: "test", AI: {} as Ai }).name).toBe("test");
    expect(testEmbedder.name).toBe("test");
    expect(() => createEmbedder({ EMBEDDER: "something-else", AI: {} as Ai })).toThrow();
  });
});

describe("the Workers AI embedder", () => {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0.02);

  it("calls bge-m3 in batches of at most 50 and keeps the order", async () => {
    const batches: number[] = [];
    const ai = {
      run: async (model: string, input: { text: string[] }) => {
        expect(model).toBe(EMBEDDING_MODEL);
        batches.push(input.text.length);
        return { shape: [input.text.length, EMBEDDING_DIMENSIONS], data: input.text.map((t) => vector.map((n) => n * Number(t))) };
      },
    };
    const texts = Array.from({ length: 120 }, (_, i) => String(i + 1));
    const out = await workersAiEmbedder(ai).embed(texts);
    expect(batches).toEqual([50, 50, 20]);
    expect(out).toHaveLength(120);
    expect(out[119][0]).toBeCloseTo(0.02 * 120);
  });

  it("rejects a wrong number of vectors or wrong dimensions, and a failed call", async () => {
    const wrongCount = workersAiEmbedder({ run: async () => ({ data: [vector] }) });
    await expect(wrongCount.embed(["a", "b"])).rejects.toBeInstanceOf(EmbeddingError);
    const wrongLength = workersAiEmbedder({ run: async () => ({ data: [vector.slice(0, 768)] }) });
    await expect(wrongLength.embed(["a"])).rejects.toBeInstanceOf(EmbeddingError);
    const down = workersAiEmbedder({ run: async () => { throw new Error("network secret-detail"); } });
    await expect(down.embed(["a"])).rejects.toThrow("The embeddings service did not return valid vectors.");
  });
});
