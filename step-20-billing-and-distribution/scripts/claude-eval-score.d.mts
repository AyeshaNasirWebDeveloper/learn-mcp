// Types for scripts/claude-eval-score.mjs, so the TypeScript tests can import it.
export interface EvalPrompt {
  id: string;
  request?: string;
  expected_tool?: string | boolean;
  expected_widget?: string | boolean;
  /** Step 19: dashboard prompts. */
  expected_intents?: string[];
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
/** Step 19: tool AND intents for the 20 dashboard prompts. */
export declare function scoreDashboardPrompt(prompt: EvalPrompt, content: unknown): PromptScore & { intents: string[] };
export declare function summarize(
  results: PromptScore[],
  minPassRate: number,
  expectedCount: number,
): { passed: number; total: number; rate: number; minPassRate: number; complete: boolean; gate: "PASS" | "FAIL" };
