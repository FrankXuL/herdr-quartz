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
