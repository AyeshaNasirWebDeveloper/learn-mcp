// Test helpers for the widgets: render into happy-dom with React's act(), and a
// fake host that records every call the widget makes.
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { vi } from "vitest";
import type { ToolResultLike, WidgetHost, WidgetState } from "../../widgets/shared/host";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLElement | null = null;

export function render(element: ReactElement): HTMLElement {
  container = document.createElement("div");
  document.body.replaceChildren(container);
  root = createRoot(container);
  act(() => root!.render(element));
  return container;
}

export function rerender(element: ReactElement): void {
  act(() => root!.render(element));
}

export function cleanup(): void {
  if (root) act(() => root!.unmount());
  root = null;
  container = null;
}

export function fakeHost(answer: (name: string, args: Record<string, unknown>) => Promise<ToolResultLike> = async () => ({ content: [] })) {
  const callServerTool = vi.fn(async (params: { name: string; arguments: Record<string, unknown> }) => answer(params.name, params.arguments));
  const updateModelContext = vi.fn(async (_params: { content: { type: "text"; text: string }[] }) => ({}));
  const host: WidgetHost = { callServerTool, updateModelContext };
  return { host, callServerTool, updateModelContext };
}

export const resultState = (structuredContent: unknown, input: Record<string, unknown> = {}): WidgetState => ({
  phase: "result",
  input,
  result: { content: [{ type: "text", text: "text answer" }], structuredContent },
});

export const errorState = (message: string): WidgetState => ({
  phase: "result",
  result: { isError: true, content: [{ type: "text", text: message }] },
});

/** Clicks and lets pending promises (tool calls) settle inside act(). */
export async function click(element: Element | null | undefined): Promise<void> {
  if (!element) throw new Error("element not found");
  await act(async () => {
    (element as HTMLElement).click();
  });
}

export async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** Sets a <select> or <input> value the way React notices. */
export async function setValue(element: Element | null, value: string): Promise<void> {
  if (!element) throw new Error("element not found");
  const el = element as HTMLInputElement | HTMLSelectElement;
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
}
