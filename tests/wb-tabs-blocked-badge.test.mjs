import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { blockedCount } from "../mods/wb-tabs/blocked.js";

const agent = (address, status = "working") => ({ address, status, pane: "p1", tab: "t1" });
const terminal = (address, { parent = null, state = "live", status = "idle", labels = {} } = {}) => ({
  address, parent, state, status, labels,
});
const delegated = (address, parent, status, state = "live") => terminal(address, {
  parent, state, status,
  labels: {
    "herdr-chat.chat": `s-${address}`,
    "herdr-chat.role": "subagent",
    "herdr-chat.provider": "codex",
    "herdr-chat.session-label": "codex #1",
  },
});

test("the Dock badge counts every blocked agent", () => {
  assert.equal(blockedCount([agent("a1", "blocked"), agent("a2", "working"), agent("a3", "idle")], []), 1);
  assert.equal(blockedCount([agent("a1", "blocked"), agent("a2", "blocked")], []), 2);
  assert.equal(blockedCount([], []), 0);
  assert.equal(blockedCount(), 0, "a window with nothing running needs nobody");
});

test("a paneless delegated session under a blocked-too agent still counts its own approval", () => {
  const agents = [agent("t-parent", "blocked")];
  const terminals = [
    terminal("t-parent", { state: "live", status: "blocked" }),
    delegated("t-child", "t-parent", "blocked"),
  ];

  assert.equal(blockedCount(agents, terminals), 2,
    "the parent Chat's own block plus the Delegated Session it waits on");
});

test("a paneless delegated session that failed needs the person just like a blocked one", () => {
  const agents = [agent("t-parent", "working")];
  const terminals = [
    terminal("t-parent", { state: "live", status: "working" }),
    delegated("t-child", "t-parent", "error"),
  ];

  assert.equal(blockedCount(agents, terminals), 1);
});

test("a sub-agent that herdr adopted into a pane is counted once, by its agent entry", () => {
  const agents = [agent("t-parent", "working"), agent("t-child", "blocked")];
  const terminals = [
    terminal("t-parent", { state: "live", status: "working" }),
    delegated("t-child", "t-parent", "blocked"),
  ];

  assert.equal(blockedCount(agents, terminals), 1, "the sidebar already lists it: no second tally");
});

test("quiet sub-terminals and those outside an agent's tree are not counted", () => {
  const agents = [agent("t-parent", "working")];
  const terminals = [
    terminal("t-parent", { state: "live", status: "working" }),
    delegated("t-busy", "t-parent", "working"),
    delegated("t-idle", "t-parent", "idle"),
    delegated("t-done", "t-parent", "done"),
    delegated("t-dead", "t-parent", "blocked", "exited"),
    delegated("t-orphan", "t-unknown", "blocked"),
    terminal("t-shell", { state: "live", status: "blocked" }),
  ];

  assert.equal(blockedCount(agents, terminals), 0,
    "only a live sub-agent hanging under an agent is the person's business");
});

test("a deeper parent chain still reaches its agent", () => {
  const agents = [agent("t-agent", "working")];
  const terminals = [
    terminal("t-agent", { state: "live", status: "working" }),
    terminal("t-pane", { parent: "t-agent", state: "live", status: "idle" }),
    delegated("t-grandchild", "t-pane", "blocked"),
  ];

  assert.equal(blockedCount(agents, terminals), 1, "a grandchild of the agent is still under it");
});

test("a parent chain that loops back on itself ends the walk", () => {
  const agents = [agent("t-agent", "working")];
  const terminals = [
    terminal("t-agent", { state: "live", status: "working" }),
    terminal("t-loop-a", { parent: "t-loop-b", state: "live", status: "idle" }),
    terminal("t-loop-b", { parent: "t-loop-a", state: "live", status: "idle" }),
    delegated("t-child", "t-loop-a", "blocked"),
  ];

  assert.equal(blockedCount(agents, terminals), 0);
});

test("the tab strip's Dock badge is fed by that count", async () => {
  const source = await readFile(new URL("../mods/wb-tabs/main.js", import.meta.url), "utf8");

  assert.match(source, /import \{ blockedCount \} from "\.\/blocked\.js";/,
    "wb-tabs must count its badge with the tested module");
  assert.match(source, /const blocked = blockedCount\(agents\(\), terminals\(\)\);/,
    "and hand it what herdr reports: agents with panes, and every terminal");
  assert.match(source, /import \{[^}]*\bterminals\b[^}]*\} from "herdr";/, "terminals() is the second input");
  assert.match(source, /if \(blocked !== this\.badge\) \{ this\.badge = blocked; setBadge\(/, "the count reaches the Dock");
});
