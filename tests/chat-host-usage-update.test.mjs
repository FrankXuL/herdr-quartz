import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import test from "node:test";
import { AcpAdapter } from "../runtime/herdr-chat/host/acp-adapter.js";

const source = await readFile(new URL("../runtime/herdr-chat/host/main.js", import.meta.url), "utf8");
const start = source.indexOf("var Chat = class {");
const end = source.indexOf("\n};", start);
assert.ok(start >= 0 && end > start, "the Host bundle should contain Chat");
const Chat = vm.runInNewContext(`${source.slice(start, end + 3)}\nChat;`, {});

test("Chat refreshes provider usage when an adapter reports an ACP usage update", async () => {
  const state = { model: { contextWindow: 1_024 }, usage: null };
  const chat = {
    adapter: {
      alive: true,
      usage: async () => ({ contextTokens: 64, contextWindow: 4096, percent: 1.5625, cost: null }),
    },
    state,
    statsBusy: false,
    statsAgain: false,
    set(patch) { Object.assign(state, patch); },
    refreshStats: Chat.prototype.refreshStats,
  };

  Chat.prototype.onEvent.call(chat, { type: "usage_update" });
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(JSON.parse(JSON.stringify(state.usage)), {
    contextTokens: 64,
    contextWindow: 4096,
    percent: 1.5625,
    cost: null,
  });
});

test("ACP emits a host usage update when its context token count changes", async () => {
  const events = [];
  const adapter = new AcpAdapter({ id: "myflicker" });
  adapter.sessionId = "session-1";
  adapter.host = { emit: (event) => events.push(event) };

  adapter.onNotification("session/update", {
    sessionId: "session-1",
    update: { sessionUpdate: "usage_update", used: 64, size: 4096 },
  });

  assert.deepEqual(events.map((event) => event.type), ["heartbeat", "usage_update"]);
  assert.deepEqual(await adapter.usage(), {
    contextTokens: 64,
    contextWindow: 4096,
    percent: 1.5625,
    cost: null,
  });
});
