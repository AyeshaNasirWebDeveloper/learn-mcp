// PlanStatus: the result of get_my_plan as a small card.
//
// It shows the plan, this month's usage and when the count resets. It has NO
// button, link or form: upgrading is done with the upgrade_plan tool, which
// opens Stripe's own page outside the chat. Where upgrades are not offered
// (the ChatGPT listing setting) the server sends no upgrade text at all.
// Every string is rendered as React text, never as HTML.
import { getMyPlanOutputSchema } from "../../src/billing/schemas";
import { parseResult } from "../shared/host";
import type { WidgetProps } from "../shared/mount";

const number = (value: number): string => value.toLocaleString("en-US");

export function PlanStatus({ state }: WidgetProps) {
  if (state.phase === "waiting") return <p className="w w-note" role="status">Loading your plan…</p>;
  if (state.phase === "cancelled") return <p className="w w-note">The request was cancelled.</p>;
  const parsed = parseResult(state.result, getMyPlanOutputSchema);
  if (!parsed.ok) return <p className="w w-error" role="alert">{parsed.message}</p>;
  const plan = parsed.data;
  const reached = plan.remaining === 0;
  return (
    <section className="w" aria-label="Plan and usage">
      <div className="w-head">
        <h2 className="w-title">{plan.plan_name} plan</h2>
        <span className="w-sub">{plan.period}</span>
      </div>
      <p>
        <b>{number(plan.used)}</b> of {number(plan.monthly_limit)} tool calls used
      </p>
      <progress value={Math.min(plan.used, plan.monthly_limit)} max={plan.monthly_limit} aria-label="Monthly usage" style={{ width: "100%" }} />
      <p className={reached ? "w-error" : "w-sub"}>
        {reached ? "Monthly limit reached." : `${number(plan.remaining)} calls left.`} Resets {plan.resets_at.slice(0, 10)} (UTC).
      </p>
      {plan.upgrade.how ? <p className="w-sub">{plan.upgrade.how}</p> : null}
    </section>
  );
}
