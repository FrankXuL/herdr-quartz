import assert from "node:assert/strict";
import test from "node:test";

import { routeSubagentClick } from "../mods/wb-agents/chat-routing.js";

test("a selected chat host opens its own chat overlay", () => {
  const terminal = {
    address: "t7",
    labels: {
      "herdr-chat.chat": "chat-42",
      "herdr-chat.provider": "codex",
    },
  };

  assert.deepEqual(routeSubagentClick(terminal, true, false), {
    kind: "chat",
    overlay: {
      mod: "chat",
      kind: "dialog",
      width: 0.8,
      height: 0.8,
      props: { chat: "chat-42", peek: "t7", provider: "codex" },
    },
  });
});

test("a chat host opens as chat even when it has a pane", () => {
  const terminal = { address: "t7", labels: { "herdr-chat.chat": "chat-42" } };

  assert.deepEqual(routeSubagentClick(terminal, true, true), {
    kind: "chat",
    overlay: {
      mod: "chat",
      kind: "dialog",
      width: 0.8,
      height: 0.8,
      props: { chat: "chat-42", peek: "t7" },
    },
  });
});

test("a labeled terminal uses its normal peek when Quartz Chat is disabled", () => {
  const terminal = { address: "t7", labels: { "herdr-chat.chat": "chat-42" } };

  assert.deepEqual(routeSubagentClick(terminal, false, false), { kind: "peek", terminal: "t7" });
  assert.deepEqual(routeSubagentClick(terminal, false, true), { kind: "focus", terminal: "t7" });
});

test("unlabeled subagents keep their normal pane focus or peek behavior", () => {
  const terminal = { address: "t7", labels: {} };

  assert.deepEqual(routeSubagentClick(terminal, true, true), { kind: "focus", terminal: "t7" });
  assert.deepEqual(routeSubagentClick(terminal, true, false), { kind: "peek", terminal: "t7" });
});

test("a blocked Delegated Session under its parent Chat opens its own Peek from the sidebar", () => {
  // What the delegated host advertises: a child of the parent Chat's host,
  // labelled the same way for every run, whatever status it reports.
  const terminal = {
    address: "t-child",
    parent: "t-parent",
    status: "blocked",
    labels: {
      "herdr-chat.chat": "s-1a2b3c4d",
      "herdr-chat.role": "subagent",
      "herdr-chat.provider": "codex",
      "herdr-chat.session-label": "codex #1",
    },
  };

  const route = routeSubagentClick(terminal, true, false);
  assert.deepEqual(route, {
    kind: "chat",
    overlay: {
      mod: "chat",
      kind: "dialog",
      width: 0.8,
      height: 0.8,
      props: { chat: "s-1a2b3c4d", peek: "t-child", provider: "codex" },
    },
  }, "clicking the blocked sidebar entry answers it in Peek instead of a bare shell peek");
  assert.equal(route.overlay.props.peek, terminal.address, "Peek attaches to the blocked session's own terminal");
  for (const status of ["working", "done", "idle", "error"]) {
    assert.deepEqual(routeSubagentClick({ ...terminal, status }, true, false), route,
      "the sidebar's status never changes where a click goes");
  }
});
