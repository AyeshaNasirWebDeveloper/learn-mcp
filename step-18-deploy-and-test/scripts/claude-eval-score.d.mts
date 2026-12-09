// Types for scripts/claude-eval-score.mjs, so the TypeScript tests can import it.
export interface EvalPrompt {
  id: string;
  request?: string;
  expected_tool?: string | boolean;
  expected_widget?: string | boolean;
}
export interface PromptScore {
  id: string;
  expected: string | null;
  called: string[];
  pass: boolean;
  reason: string;
}
export declare const READ_ONLY_TOOLS: string[];
export declare function expectedToolFor(prompt: EvalPrompt): string | null;
export declare function toolCallsIn(content: unknown): { calls: { name: string; id: string }[]; errored: Set<string> };
export declare function scorePrompt(prompt: EvalPrompt, content: unknown): PromptScore;
export declare function summarize(
  results: PromptScore[],
  minPassRate: number,
  expectedCount: number,
): { passed: number; total: number; rate: number; minPassRate: number; complete: boolean; gate: "PASS" | "FAIL" };
