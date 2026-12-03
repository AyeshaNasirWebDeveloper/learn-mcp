// A small stand-in for the Workflow engine's `step`, so the report runner can
// be tested step by step with an in-memory database. It imitates the parts of
// durable execution that matter here:
//   - a step's result is SAVED by name; running the job again (a "replay"
//     after a crash) returns saved results without running those steps again;
//   - a failing step is retried up to its config's limit, except a
//     NonRetryableError, which stops at once (no delays: tests run instantly);
//   - waitForEvent waits for an event pushed by the test, or times out on demand.
// The real engine is exercised by tests/reports/workflow-engine.test.ts.
import type { WorkflowStepConfig } from "cloudflare:workers";
import type { ReportStep } from "../../src/reports/workflow";

type Waiter = { resolve: (payload: unknown) => void; reject: (error: Error) => void };

export class FakeStep implements ReportStep {
  /** Saved results by step name (the engine's durable state). */
  saved = new Map<string, unknown>();
  /** Every step name that actually RAN (not replayed), with its attempt count. */
  ran: string[] = [];
  attempts = new Map<string, number>();
  /** Steps that should throw this many times before running for real. */
  failTimes = new Map<string, number>();
  /** Called after each step finishes (lets a test change the world between steps). */
  after = new Map<string, () => Promise<void> | void>();
  /**
   * Simulates the isolate dying right after this step's result was saved:
   * that step and every later step.do call throw at once (nothing more runs,
   * not even the job's own error handling), like a crash or a redeploy.
   */
  crashAfter: string | null = null;
  private crashed = false;
  /** Every waitForEvent call: name, type and timeout. */
  waits: { name: string; type: string; timeout: string }[] = [];
  private events: unknown[] = [];
  private waiter: Waiter | null = null;
  private timeoutNext = false;
  /** Resolves when the job reaches waitForEvent with no event waiting. */
  waiting: Promise<void>;
  private markWaiting!: () => void;

  constructor() {
    this.waiting = new Promise((r) => (this.markWaiting = r));
  }

  async do<T>(name: string, config: WorkflowStepConfig, fn: () => Promise<T>): Promise<T> {
    if (this.crashed) throw new Error("isolate crashed");
    if (this.saved.has(name)) return this.saved.get(name) as T;
    const limit = config.retries?.limit ?? 5;
    for (let attempt = 1; ; attempt++) {
      this.attempts.set(name, attempt);
      try {
        const remaining = this.failTimes.get(name) ?? 0;
        if (remaining > 0) {
          this.failTimes.set(name, remaining - 1);
          throw new Error(`simulated failure of ${name}`);
        }
        const result = await fn();
        // The engine stores a serialized copy; so do we.
        const stored = result === undefined ? undefined : (structuredClone(result) as T);
        this.saved.set(name, stored);
        this.ran.push(name);
        if (this.crashAfter === name) {
          this.crashed = true;
          throw new Error("isolate crashed");
        }
        await this.after.get(name)?.();
        return stored as T;
      } catch (error) {
        const nonRetryable = error instanceof Error && error.name === "NonRetryableError";
        if (this.crashed || nonRetryable || attempt > limit) throw error;
      }
    }
  }

  async waitForEvent<T>(name: string, options: { type: string; timeout: string }): Promise<{ payload: T }> {
    this.waits.push({ name, ...options });
    if (this.saved.has(name)) return { payload: this.saved.get(name) as T };
    if (this.timeoutNext) throw new Error(`waitForEvent ${name} timed out`);
    const payload = this.events.length > 0 ? this.events.shift() : await new Promise<unknown>((resolve, reject) => {
      this.waiter = { resolve, reject };
      this.markWaiting();
    });
    this.saved.set(name, payload);
    return { payload: payload as T };
  }

  /** Delivers an event (buffered if the job is not waiting yet, like sendEvent). */
  send(payload: unknown): void {
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w.resolve(payload);
    } else this.events.push(payload);
  }

  /** Makes the current (or next) waitForEvent time out. */
  timeOut(): void {
    this.timeoutNext = true;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w.reject(new Error("waitForEvent timed out"));
    }
  }
}
