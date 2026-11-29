// A small seam between the tools and the MCP handler's notifier.
//
// The handler (created once in index.ts) owns `notify`, but the tools are
// defined before it exists. index.ts plugs the handler's notifier in here at
// startup, and the tools call noteListEvents.changed(). Tests spy on this
// object to prove WHEN a notification is sent, because Vitest cannot keep a
// real subscriptions/listen stream open across two requests.
import type { ServerNotifier } from "@modelcontextprotocol/server";

export const noteListEvents: {
  notifier: ServerNotifier | undefined;
  changed(): void;
} = {
  notifier: undefined,
  // Publishes notifications/resources/list_changed. It only reaches clients
  // holding an open `subscriptions/listen` stream on this handler, in this
  // Worker instance (the handler's event bus lives in memory). Clients on the
  // older 2025 protocol (Claude and ChatGPT today) never open one here, so for
  // them this does nothing, and they ask for the list again when they need it.
  // Safe to call when nobody is listening.
  changed(): void {
    noteListEvents.notifier?.resourcesChanged();
  },
};
