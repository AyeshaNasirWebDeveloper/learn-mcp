// Connects ONE widget to its host with the standard MCP Apps `App` class and
// renders it with React. Used by every widget's main.tsx; it is the only file
// that touches the real host bridge.
//
// Lifecycle (MCP Apps): the host mounts a fresh iframe for each tool call,
// loads our ui:// HTML, and then sends, over postMessage:
//   ontoolinput   the arguments the model passed to the tool
//   ontoolresult  the tool's result (text + structuredContent)
//   onhostcontextchanged  theme, style variables, display mode, ...
// Handlers are set BEFORE connect(), because the result can arrive right after.
import "./zod-jitless";
import { App, applyDocumentTheme, applyHostStyleVariables, type McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import type { ComponentType } from "react";
import { createRoot } from "react-dom/client";
import type { WidgetHost, WidgetState } from "./host";

export type WidgetProps = { state: WidgetState; host: WidgetHost };

/** Applies the host's theme and style variables; anything missing keeps our fallbacks. */
export function applyHostContext(context: McpUiHostContext | undefined): void {
  if (!context) return;
  if (context.theme === "dark" || context.theme === "light") applyDocumentTheme(context.theme);
  if (context.styles?.variables) applyHostStyleVariables(context.styles.variables);
}

export function mountWidget(name: string, Widget: ComponentType<WidgetProps>): void {
  const element = document.getElementById("root");
  if (!element) return;
  const root = createRoot(element);
  // autoResize: the iframe's height follows our content (no clipped tables).
  const app = new App({ name, version: "1.0.0" }, {}, { autoResize: true });

  // Only these two host calls are exposed to the components.
  const host: WidgetHost = {
    callServerTool: (params) => app.callServerTool(params),
    updateModelContext: (params) => app.updateModelContext(params),
  };

  let state: WidgetState = { phase: "waiting" };
  const render = (next: WidgetState): void => {
    state = next;
    root.render(<Widget state={state} host={host} />);
  };

  app.ontoolinput = ({ arguments: args }) => {
    if (state.phase === "waiting") render({ phase: "waiting", input: args ?? {} });
  };
  app.ontoolresult = (result) => {
    render({ phase: "result", input: state.input, result });
  };
  app.ontoolcancelled = () => {
    render({ phase: "cancelled", input: state.input });
  };
  app.onhostcontextchanged = (context) => applyHostContext(context);

  render(state);
  app
    .connect()
    .then(() => applyHostContext(app.getHostContext()))
    .catch(() => {
      // Not inside an MCP Apps host (for example the file opened directly):
      // keep showing the waiting state instead of crashing.
    });
}
