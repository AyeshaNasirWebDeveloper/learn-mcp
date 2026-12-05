// A small stand-in for the Workflow engine's `step`, so the report runner can
// be tested step by step with an in-memory database. It imitates the parts of
// durable execution that matter here:
//   - a step's result is SAVED by name; running the job again (a "replay"
//     after a crash) returns saved results without running those steps again;
//   - a failing step is retried up to its config's limit, except a
//     NonRetryableError, which stops at once (no delays: tests run instantly);
//   - waitForEvent waits for an event OF ITS TYPE pushed by the test (events are
//     buffered by type, like sendEvent), or times out on demand: timeOut() makes
//     every later wait time out, timeOutOnce() only the current (or next) one.
// The real engine is exercised by tests/reports/workflow-engine.test.ts.
import type { WorkflowStepConfig } from "cloudflare:workers";
import type { ReportStep } from "../../src/reports/workflow";

type Waiter = { type: string; resolve: (payload: unknown) => void; reject: (error: Error) => void };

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
  private events = new Map<string, unknown[]>();
  private waiter: Waiter | null = null;
  private timeoutNext = false;
  private timeoutOnce = 0;
  /** Resolves when the job FIRST reaches waitForEvent with no event waiting. */
  waiting: Promise<void>;
  private markWaiting!: () => void;
  private nextWaiters: (() => void)[] = [];

  constructor() {
    this.waiting = new Promise((r) => (this.markWaiting = r));
  }

  /** Resolves the next time the job blocks in waitForEvent. */
  nextWait(): Promise<void> {
    return new Promise((r) => this.nextWaiters.push(r));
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
    if (this.timeoutOnce > 0) {
      this.timeoutOnce -= 1;
      throw new Error(`waitForEvent ${name} timed out`);
    }
    const typed = this.events.get(options.type);
    const queued = (typed && typed.length > 0 ? typed : this.events.get("*")) ?? [];
    const payload = queued.length > 0 ? queued.shift() : await new Promise<unknown>((resolve, reject) => {
      this.waiter = { type: options.type, resolve, reject };
      this.markWaiting();
      for (const r of this.nextWaiters.splice(0)) r();
    });
    this.saved.set(name, payload);
    return { payload: payload as T };
  }

  /** Delivers an event (buffered if the job is not waiting yet, like sendEvent). */
  send(payload: unknown, type?: string): void {
    // Without a type, the event goes to whatever the job waits for now (Step 13 tests).
    if (this.waiter && (type === undefined || type === this.waiter.type)) {
      const w = this.waiter;
      this.waiter = null;
      w.resolve(payload);
      return;
    }
    const key = type ?? "*";
    const list = this.events.get(key) ?? [];
    list.push(payload);
    this.events.set(key, list);
  }

  /** Makes the current (or next) waitForEvent time out. */
  /** Makes ONLY the current (or next) waitForEvent time out (one confirmation round). */
  timeOutOnce(): void {
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w.reject(new Error("waitForEvent timed out"));
    } else this.timeoutOnce += 1;
  }

  timeOut(): void {
    this.timeoutNext = true;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w.reject(new Error("waitForEvent timed out"));
    }
  }
}
