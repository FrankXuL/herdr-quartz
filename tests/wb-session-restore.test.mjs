import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  consumeRecoveryPlan,
  createSnapshot,
  detectRecoveryPlan,
  normalizeSnapshot,
  providerResumeArgv,
  providerSessionId,
  restoreCommand,
} from "../mods/wb-session-restore/state.js";
import {
  consumeWorkspaceState,
  lookupTuiSession,
  readWorkspaceState,
  statePath,
  writeWorkspaceState,
} from "../mods/wb-session-restore/state-cli.mjs";

const block = (id, content) => ({ id, type: "block", content });

function tabState(panes, {
  savedAt = 100,
  spaceId = "space-1",
  spaceName = "Repo",
  folder = "/repo",
  machine = null,
  activeSpaceId = spaceId,
  tabId = "tab-1",
  tabName = "Editor",
  layoutType = "row",
} = {}) {
  return normalizeSnapshot({
    v: 1,
    savedAt,
    activeSpaceId,
    spaces: [{
      id: spaceId, name: spaceName, folder, active: spaceId === activeSpaceId,
      activeTabId: tabId, machine,
      tabs: [{
        id: tabId,
        name: tabName,
        layout: { id: `${tabId}-layout`, type: layoutType, ratio: 0.4, children: panes.map(({ key, paneId }, index) => ({ type: "block", id: paneId ?? `${tabId}-pane-${index}`, paneKey: key })) },
        panes,
      }],
    }],
  });
}

function agentPane(key, {
  paneId = `pane-${key}`,
  terminal = `term-${key}`,
  agent = "claude",
  cwd = "/repo",
  sessionId = "session-123",
  title = "Work",
  pid = 100,
  foregroundPid = 200,
  createdAt = 1000,
  layoutPath = [0],
} = {}) {
  return {
    key, kind: "agent", agent, cwd, sessionId, title, paneId, terminal, layoutPath,
    process: { terminal, pid, foregroundPid, createdAt },
  };
}

test("snapshot captures the v1 workspace tree, latest chat registry, agent session, and remote file target", () => {
  const snapshot = createSnapshot({
    savedAt: 400,
    activeSpaceId: "space-a",
    spaces: [{
      id: "space-a", name: "Quartz", folder: "/repo", machine: "build-box", active: true,
      tabs: [{ id: "tab-a", name: "Notes", active: true }],
    }],
    paneTrees: {
      "tab-a": {
        id: "root", type: "row", ratio: 0.55, children: [
          block("chat-pane", { mod: "chat", props: { chat: "c-one", provider: "pi", cwd: "/stale" } }),
          { id: "nested", type: "column", ratio: 0.65, children: [
            block("agent-pane", { terminal: "agent-term" }),
            block("file-pane", { mod: "ide-editor", props: { uid: "file-uid", path: "/repo/src/main.js", on: "build-box" } }),
            block("shell-pane", { terminal: "shell-term" }),
          ] },
        ],
      },
    },
    panes: [
      { pane: "agent-pane", tab: "tab-a", cwd: "/repo" },
      { pane: "shell-pane", tab: "tab-a", cwd: "/repo/src" },
    ],
    terminals: [
      { address: "agent-term", state: "live", pid: 601, created_ms: 10, foreground: { pid: 777, cwd: "/repo", argv: ["claude"] }, program: { key: "claude-code" } },
      { address: "shell-term", state: "live", pid: 602, created_ms: 11, cwd: "/repo/src" },
      { address: "chat-host", state: "live", pid: 603, created_ms: 12, labels: { "herdr-chat.chat": "c-one", "herdr-chat.role": "host" }, argv: ["herdr-chat-host"] },
    ],
    tuiSessions: { "agent-term": { session: "/Users/me/.claude/projects/repo/a session.jsonl" } },
    chats: {
      "c-one": {
        chat: "c-one", terminal: "chat-host", provider: "codex", cwd: "/repo/chat",
        sessionFile: "/Users/me/.codex/rollout 1.jsonl", sessionId: "chat-thread", title: "Latest title",
      },
    },
  });

  assert.equal(snapshot.v, 1);
  assert.equal(snapshot.savedAt, 400);
  assert.equal(snapshot.activeSpaceId, "space-a");
  const space = snapshot.spaces[0];
  assert.equal(space.machine, "build-box");
  assert.deepEqual({ id: space.id, name: space.name, folder: space.folder, active: space.active, activeTabId: space.activeTabId }, {
    id: "space-a", name: "Quartz", folder: "/repo", active: true, activeTabId: "tab-a",
  });
  const tab = space.tabs[0];
  assert.equal(tab.id, "tab-a");
  assert.equal(tab.layout.ratio, 0.55);
  assert.equal(tab.layout.children[1].type, "column");
  assert.equal(tab.layout.children[1].ratio, 0.65);
  assert.deepEqual(tab.panes.map((pane) => pane.kind), ["chat", "agent", "file", "terminal"]);

  const [chat, agent, file, terminal] = tab.panes;
  assert.deepEqual({ provider: chat.provider, cwd: chat.cwd, sessionFile: chat.sessionFile, sessionId: chat.sessionId, title: chat.title }, {
    provider: "codex", cwd: "/repo/chat", sessionFile: "/Users/me/.codex/rollout 1.jsonl", sessionId: "chat-thread", title: "Latest title",
  });
  assert.deepEqual(chat.process, { terminal: "chat-host", pid: 603, createdAt: 12 });
  assert.deepEqual({ agent: agent.agent, cwd: agent.cwd, sessionId: agent.sessionId, title: agent.title }, {
    agent: "claude", cwd: "/repo", sessionId: "a session", title: "Notes",
  });
  assert.deepEqual(agent.process, { terminal: "agent-term", pid: 601, foregroundPid: 777, createdAt: 10 });
  assert.deepEqual({ kind: file.kind, path: file.path, on: file.on }, { kind: "file", path: "/repo/src/main.js", on: "build-box" });
  assert.equal(terminal.cwd, "/repo/src");
  assert.ok(!tab.panes.some((pane) => pane.terminal === "chat-host"), "the hidden chat host is liveness evidence, not a visible pane");
  assert.match(agent.key, /^space-a\/tab-a:/, "pane keys are scoped by space and tab");
});

test("empty chats are omitted, provider plus cwd is enough to keep a registry entry, and a single remaining leaf stays in the layout", () => {
  const snapshot = createSnapshot({
    savedAt: 12,
    spaces: [{ id: "s", name: "S", folder: "/repo", active: true, tabs: [{ id: "t", name: "T" }] }],
    paneTrees: { t: { id: "row", type: "row", children: [
      block("empty", { mod: "chat", props: { chat: "empty-chat", provider: "pi", cwd: "/repo" } }),
      block("kept", { mod: "chat", props: { chat: "kept-chat" } }),
    ] } },
    chats: { "empty-chat": {}, "kept-chat": { provider: "codex", cwd: "/repo" } },
  });
  const tab = snapshot.spaces[0].tabs[0];
  assert.equal(tab.panes.length, 1);
  assert.equal(tab.panes[0].chat, "kept-chat");
  assert.deepEqual(tab.layout, { type: "block", id: "kept", paneKey: tab.panes[0].key });
  assert.equal(tab.panes[0].provider, "codex");
  assert.equal(tab.panes[0].cwd, "/repo");
});

test("a persisted process gates the entire recovery plan until every old process is proven dead", () => {
  const snapshot = tabState([
    agentPane("a", { pid: 31, foregroundPid: 32, createdAt: 300, terminal: "ta" }),
    agentPane("b", { pid: 41, foregroundPid: 42, createdAt: 400, terminal: "tb", layoutPath: [1] }),
  ]);
  const oneLive = detectRecoveryPlan(snapshot, [], [
    { address: "ta", state: "live", pid: 31, created_ms: 300, foreground: { pid: 900 } },
  ]);
  assert.equal(oneLive.eligible, false);
  assert.equal(oneLive.reason, "process-live", "same outer terminal process is still this session even after its foreground TUI exits");

  const unavailable = detectRecoveryPlan(snapshot, [], null);
  assert.equal(unavailable.eligible, false);
  assert.equal(unavailable.reason, "terminal-state-unknown");

  const aliveOnAnotherTerminal = detectRecoveryPlan(snapshot, [], [
    { address: "elsewhere", state: "live", pid: 31, created_ms: 300, foreground: { pid: 32 } },
  ]);
  assert.equal(aliveOnAnotherTerminal.eligible, true, "a matching PID on another terminal is not proof the saved terminal is alive");

  const samePidOnAnotherMachine = detectRecoveryPlan(tabState([
    agentPane("remote", { terminal: "build-box/t1", pid: 31, foregroundPid: 32, createdAt: 300 }),
  ]), [], [
    { address: "other-box/t9", state: "live", pid: 31, created_ms: 300, foreground: { pid: 32 } },
  ]);
  assert.equal(samePidOnAnotherMachine.eligible, true, "PIDs are scoped to the saved terminal address and machine");

  const dead = detectRecoveryPlan(snapshot, [], [
    { address: "ta", state: "live", pid: 301, created_ms: 301, foreground: { pid: 302 } },
    { address: "tb", state: "exited", pid: 41, created_ms: 400 },
  ]);
  assert.equal(dead.eligible, true);
  assert.equal(dead.actions.length, 2);
  assert.deepEqual(dead.restoreSpaces.map((space) => space.id), ["space-1"]);
});

test("core-replaced agent shells reuse their old pane identity with a provider resume split", () => {
  const snapshot = tabState([
    agentPane("agent-key", { paneId: "old-pane", terminal: "agent-term", agent: "claude", sessionId: "/sessions/a session.jsonl", createdAt: 20 }),
    { key: "file-key", kind: "file", paneId: "file-pane", layoutPath: [1], path: "/repo/a.js", on: null },
  ], { layoutType: "column", machine: "remote-1" });
  const currentSpaces = [{
    id: "space-1", name: "Repo", folder: "/repo", machine: "remote-1",
    tabs: [{ id: "tab-1", layout: { id: "column", type: "column", children: [
      block("old-pane", { terminal: "agent-term" }),
      block("file-pane", { mod: "ide-editor", props: { path: "/repo/a.js", on: null } }),
    ] } }],
  }];
  const plan = detectRecoveryPlan(snapshot, currentSpaces, [
    { address: "agent-term", state: "live", pid: 201, created_ms: 21, foreground: { pid: 202, cwd: "/repo", argv: ["zsh"] } },
  ]);
  assert.equal(plan.eligible, true);
  assert.equal(plan.actions.length, 1, "the same-id file pane is already present and isn't duplicated");
  const action = plan.actions[0];
  assert.equal(action.paneId, "old-pane");
  assert.equal(action.targetPane.pane, "old-pane");
  assert.equal(action.splitDirection, "down");
  assert.deepEqual(action.command, {
    kind: "pane.split",
    key: "agent-key",
    args: { pane: "old-pane", direction: "down", argv: ["claude", "--resume", "a session"] },
  });
  assert.equal(action.machine, "remote-1");
});

test("an identical file-only workspace after reload does not offer recovery without process IDs", () => {
  const snapshot = tabState([{ key: "file-key", kind: "file", paneId: "file-pane", layoutPath: [], path: "/repo/a.ts", on: "remote" }]);
  const currentSpaces = [{
    id: "space-1",
    tabs: [{ id: "tab-1", layout: block("file-pane", { mod: "ide-editor", props: { path: "/repo/a.ts", on: "remote" } }) }],
  }];
  const plan = detectRecoveryPlan(snapshot, currentSpaces, []);
  assert.equal(plan.eligible, false);
  assert.equal(plan.reason, "nothing-recoverable");
  assert.deepEqual(plan.skipped.map((item) => item.reason), ["already-present"]);
});

test("reused pane IDs with a different pane kind do not consume a saved chat", () => {
  const snapshot = normalizeSnapshot({
    v: 1, savedAt: 10, activeSpaceId: "space-1", spaces: [{
      id: "space-1", name: "Repo", folder: "/repo", active: true, activeTabId: "tab-1", machine: null,
      tabs: [{ id: "tab-1", name: "Chat", panes: [{
        key: "chat-key", kind: "chat", chat: "c-stable", provider: "codex", cwd: "/repo", paneId: "p1",
      }] }],
    }],
  });
  const plan = detectRecoveryPlan(snapshot, [{
    id: "space-1", folder: "/repo", tabs: [{ id: "tab-1", layout: block("p1", { terminal: "fresh-shell" }) }],
  }], []);
  assert.equal(plan.eligible, true);
  assert.equal(plan.actions.length, 1);
  assert.equal(plan.actions[0].pane.kind, "chat");
  assert.equal(plan.actions[0].targetPane, null);
  assert.equal(plan.actions[0].command.args.mod, "chat");
});

test("the same file in another saved tab does not satisfy a missing file pane", () => {
  const snapshot = normalizeSnapshot({
    v: 1, savedAt: 10, activeSpaceId: "space-1", spaces: [{
      id: "space-1", name: "Repo", folder: "/repo", active: true, activeTabId: "tab-b", machine: null,
      tabs: [
        { id: "tab-a", name: "A", panes: [{ key: "file-a", kind: "file", path: "/repo/a.ts", on: null, paneId: "p1" }] },
        { id: "tab-b", name: "B", panes: [{ key: "file-b", kind: "file", path: "/repo/a.ts", on: null, paneId: "p2" }] },
      ],
    }],
  });
  const plan = detectRecoveryPlan(snapshot, [{
    id: "space-1", folder: "/repo", tabs: [{ id: "tab-b", layout: block("p9", { mod: "ide-editor", props: { path: "/repo/a.ts", on: null } }) }],
  }], []);
  assert.equal(plan.eligible, true);
  assert.deepEqual(plan.actions.map((action) => action.key), ["file-a"]);
  assert.deepEqual(plan.skipped, [{ key: "file-b", reason: "already-present" }]);
});

test("an explicit restoreKey maps a restored pane across changed space and tab IDs", () => {
  const snapshot = tabState([{ key: "file-key", kind: "file", paneId: "old-file-pane", path: "/repo/a.ts", on: null }]);
  const plan = detectRecoveryPlan(snapshot, [{
    id: "new-space", folder: "/repo", tabs: [{ id: "new-tab", panes: [{
      pane: "new-file-pane", mod: "ide-editor", props: { path: "/repo/a.ts", on: null, restoreKey: "file-key" },
    }] }],
  }], []);
  assert.equal(plan.eligible, false);
  assert.equal(plan.reason, "nothing-recoverable");
  assert.deepEqual(plan.skipped, [{ key: "file-key", reason: "already-present" }]);
});

test("partial consumption is deterministic and prunes only consumed leaves", () => {
  const snapshot = tabState([
    agentPane("agent-key", { paneId: "agent-pane", terminal: "agent-term" }),
    { key: "file-key", kind: "file", paneId: "file-pane", layoutPath: [1], path: "/repo/a.ts", on: null },
  ]);
  const afterOne = consumeRecoveryPlan(snapshot, ["agent-key"]);
  assert.deepEqual(afterOne.spaces[0].tabs[0].panes.map((pane) => pane.key), ["file-key"]);
  assert.deepEqual(afterOne.spaces[0].tabs[0].layout, { type: "block", id: "file-pane", paneKey: "file-key" });
  assert.deepEqual(consumeRecoveryPlan(afterOne, ["agent-key"]), afterOne, "re-consuming a key is a no-op");
  const plan = detectRecoveryPlan(afterOne, [], []);
  assert.equal(plan.eligible, true);
  assert.deepEqual(plan.actions.map((action) => action.key), ["file-key"]);
});

test("provider resume argv keeps path references as single arguments and supports custom executables", () => {
  assert.deepEqual(providerResumeArgv("pi", "/Users/a b/it's here.jsonl"), ["pi", "--session", "/Users/a b/it's here.jsonl"]);
  assert.deepEqual(providerResumeArgv("claude", "/Users/a b/it's-here.jsonl"), ["claude", "--resume", "it's-here"]);
  assert.deepEqual(providerResumeArgv("codex", "/Users/a b/rollout-2026-01-01-01234567-89ab-cdef-0123-456789abcdef.jsonl", { args: ["--profile", "fast lane"] }), [
    "codex", "--profile", "fast lane", "resume", "01234567-89ab-cdef-0123-456789abcdef",
  ]);
  assert.deepEqual(providerResumeArgv("agy", "/Users/a b/conversation 'one'.db"), ["agy", "--conversation", "conversation 'one'"]);
  assert.deepEqual(providerResumeArgv("claude", "/tmp/a.jsonl", { tui: ["env", "MODEL=big model", "claude-wrapper"] }), [
    "env", "MODEL=big model", "claude-wrapper", "--resume", "a",
  ]);
  assert.equal(providerResumeArgv("claude", null), null);
  assert.equal(providerSessionId("codex", "/Users/me/.codex/rollout-2026-01-01-01234567-89ab-cdef-0123-456789abcdef.jsonl"), "01234567-89ab-cdef-0123-456789abcdef");
  assert.equal(providerSessionId("agy", "/Users/me/.gemini/conversation id.db"), "conversation id");
});

test("restore command descriptors cover chat, editor, agent TUI, and shell fallback without shell quoting", () => {
  assert.deepEqual(restoreCommand({ kind: "chat", key: "chat-key", chat: "c-1", provider: "codex", cwd: "/repo with space", sessionFile: "/sessions/a b.jsonl" }, { spaceId: "s", name: "Work" }), {
    kind: "tab.new", key: "chat-key",
    args: { name: "Work", space: "s", mod: "chat", props: { chat: "c-1", provider: "codex", cwd: "/repo with space", session: "/sessions/a b.jsonl", restoreKey: "chat-key" } },
  });
  const fileCommand = restoreCommand({ kind: "file", key: "file-key", path: "/repo/x y.ts", on: "remote" }, { spaceId: "s" });
  assert.equal(fileCommand.kind, "tab.new");
  assert.equal(fileCommand.args.mod, "ide-editor");
  assert.match(fileCommand.args.props.uid, /^restore-[a-z0-9]+$/);
  assert.deepEqual({ space: fileCommand.args.space, kind: fileCommand.args.props.kind, path: fileCommand.args.props.path, on: fileCommand.args.props.on }, {
    space: "s", kind: "file", path: "/repo/x y.ts", on: "remote",
  });
  assert.deepEqual(restoreCommand({ kind: "agent", key: "agent-key", agent: "codex", cwd: "/repo/a b", sessionId: "01234567-89ab-cdef-0123-456789abcdef" }, { spaceId: "s", command: "codex-cli" }), {
    kind: "tab.new", key: "agent-key", args: { name: "codex", space: "s", folder: "/repo/a b", argv: ["codex-cli", "resume", "01234567-89ab-cdef-0123-456789abcdef"] },
  });
  assert.deepEqual(restoreCommand({ kind: "agent", key: "agent-no-session", agent: "claude", cwd: "/repo/a b" }), {
    kind: "tab.new", key: "agent-no-session", args: { name: "claude", folder: "/repo/a b" },
  });
  const target = restoreCommand({ kind: "agent", key: "agent-key", agent: "claude", cwd: "/repo", sessionId: "a.jsonl" }, { targetPaneId: "p", splitDirection: "down" });
  assert.deepEqual(target, { kind: "pane.split", key: "agent-key", args: { pane: "p", direction: "down", argv: ["claude", "--resume", "a"] } });
});

test("a live host CLI associates an ordinary initial TUI by terminal, while ambiguous cwd evidence falls back to a shell", async () => {
  const appHome = await fs.mkdtemp(path.join(os.tmpdir(), "wb-session-cli-"));
  const host = path.join(appHome, "fixture-host.mjs");
  try {
    await fs.mkdir(path.join(appHome, "mods", "chat"), { recursive: true });
    await fs.writeFile(path.join(appHome, "mods", "chat", "config.json"), JSON.stringify({ host, node: process.execPath, hc: "/usr/bin/hc" }));
    await fs.writeFile(host, `
      const argv = process.argv.slice(2);
      const value = (key) => argv[argv.indexOf(key) + 1];
      if (argv[0] !== "tui-session") process.exit(2);
      const terminal = JSON.parse(value("--terminal"));
      if (terminal.pid !== 501 || terminal.foreground.pid !== 502 || value("--cwd") !== "/repo") process.exit(3);
      if (value("--provider") === "claude") process.stdout.write(JSON.stringify({session:"/Users/me/.claude/projects/repo/session with space.jsonl",pid:502,model:"anthropic/sonnet",thinking:"high"}));
      else if (value("--provider") === "codex") process.stdout.write(JSON.stringify({session:process.env.HERDR_APP_HOME + "/codex-rollout-01234567-89ab-cdef-0123-456789abcdef.jsonl",pid:502}));
      else process.exit(2);
    `);

    const session = await lookupTuiSession({
      appHome,
      provider: "claude",
      cwd: "/repo",
      terminal: { pid: 501, argv: ["zsh"], foreground: { pid: 502, argv: ["claude"] } },
    });
    assert.deepEqual(session, {
      sessionId: "session with space", pid: 502,
      model: "anthropic/sonnet", thinking: "high",
    });

    const space = [{ id: "s", name: "Repo", folder: "/repo", active: true, tabs: [{ id: "t", name: "Claude" }] }];
    const paneTrees = { t: block("p", { terminal: "known-terminal" }) };
    const terminal = { address: "known-terminal", state: "live", pid: 501, created_ms: 55, foreground: { pid: 502, cwd: "/repo", argv: ["claude"] }, program: { key: "claude-code" } };
    const known = createSnapshot({ spaces: space, paneTrees, terminals: [terminal], tuiSessions: { "known-terminal": session } });
    assert.equal(known.spaces[0].tabs[0].panes[0].sessionId, session.sessionId);
    assert.deepEqual(restoreCommand(known.spaces[0].tabs[0].panes[0]).args.argv, ["claude", "--resume", "session with space"]);

    const uncertain = createSnapshot({
      spaces: [{ ...space[0], tabs: [{ id: "t", name: "Two agents" }] }],
      paneTrees: { t: { id: "row", type: "row", children: [block("p1", { terminal: "t1" }), block("p2", { terminal: "t2" })] } },
      panes: [{ pane: "p1", cwd: "/repo" }, { pane: "p2", cwd: "/repo" }],
      terminals: [
        { address: "t1", state: "live", pid: 601, foreground: { pid: 602, cwd: "/repo" }, agent: "codex" },
        { address: "t2", state: "live", pid: 701, foreground: { pid: 702, cwd: "/repo" }, agent: "codex" },
      ],
    });
    const [first, second] = uncertain.spaces[0].tabs[0].panes;
    assert.equal(first.sessionId, undefined);
    assert.equal(second.sessionId, undefined);
    assert.equal(restoreCommand(first).args.argv, undefined);
    assert.equal(restoreCommand(first).args.folder, "/repo");
    assert.equal(restoreCommand(second).args.argv, undefined, "same cwd is not reliable session evidence");

    await fs.writeFile(path.join(appHome, "codex-rollout-01234567-89ab-cdef-0123-456789abcdef.jsonl"), JSON.stringify({ type: "session_meta", payload: { id: "meta-session-id" } }) + "\n");
    const codex = await lookupTuiSession({
      appHome,
      provider: "codex",
      cwd: "/repo",
      terminal: { pid: 501, argv: ["zsh"], foreground: { pid: 502, argv: ["codex"] } },
    });
    assert.equal(codex.sessionId, "meta-session-id", "Codex session_meta.id is preferred to its rollout filename");

    const agy = createSnapshot({
      spaces: [{ id: "agy-space", name: "Agy", folder: "/repo", active: true, tabs: [{ id: "agy-tab", name: "Agy" }] }],
      paneTrees: { "agy-tab": block("agy-pane", { terminal: "agy-term" }) },
      terminals: [{ address: "agy-term", state: "live", pid: 801, foreground: { pid: 802, cwd: "/repo", argv: ["agy", "--conversation", "antigravity-id"] }, agent: "agy" }],
    });
    assert.equal(agy.spaces[0].tabs[0].panes[0].sessionId, "antigravity-id");
    assert.deepEqual(restoreCommand(agy.spaces[0].tabs[0].panes[0]).args.argv, ["agy", "--conversation", "antigravity-id"]);
  } finally {
    await fs.rm(appHome, { recursive: true, force: true });
  }
});

test("local Antigravity lookup honors explicit session labels and argv before inspecting open files", async () => {
  const appHome = await fs.mkdtemp(path.join(os.tmpdir(), "wb-session-agy-explicit-"));
  const shouldNotRun = async () => { throw new Error("explicit session evidence should bypass lsof"); };
  try {
    const byLabel = await lookupTuiSession({
      appHome,
      provider: "agy",
      cwd: "/repo",
      label: "labeled-conversation",
      terminal: { pid: 901 },
      runCommand: shouldNotRun,
    });
    assert.deepEqual(byLabel, { sessionId: "labeled-conversation" });

    const byTerminalLabel = await lookupTuiSession({
      appHome,
      provider: "antigravity",
      cwd: "/repo",
      terminal: { pid: 901, labels: { "herdr-chat.session": "terminal-labeled-conversation.db" } },
      runCommand: shouldNotRun,
    });
    assert.deepEqual(byTerminalLabel, { sessionId: "terminal-labeled-conversation" });

    const byArgv = await lookupTuiSession({
      appHome,
      provider: "agy",
      cwd: "/repo",
      terminal: { pid: 901, foreground: { argv: ["agy", "--conversation=argv-conversation"] } },
      runCommand: shouldNotRun,
    });
    assert.deepEqual(byArgv, { sessionId: "argv-conversation" });
  } finally {
    await fs.rm(appHome, { recursive: true, force: true });
  }
});

test("local Antigravity lookup resolves lsof-open databases by exact normalized cwd and restores with --conversation", async () => {
  const appHome = await fs.mkdtemp(path.join(os.tmpdir(), "wb-session-agy-open-"));
  const home = path.join(appHome, "home");
  const project = path.join(home, "workspace", "repo");
  const firstId = "01234567-89ab-cdef-0123-456789abcdef";
  const secondId = "11234567-89ab-cdef-0123-456789abcdef";
  const firstProfile = path.join(home, ".gemini", "profile-one");
  const secondProfile = path.join(home, ".gemini", "profile-two");
  const firstDb = path.join(firstProfile, "conversations", `${firstId}.db`);
  const secondDb = path.join(secondProfile, "conversations", `${secondId}.db`);
  try {
    await fs.mkdir(project, { recursive: true });
    await fs.mkdir(path.dirname(firstDb), { recursive: true });
    await fs.mkdir(path.dirname(secondDb), { recursive: true });
    await fs.writeFile(firstDb, "fixture");
    await fs.writeFile(secondDb, "fixture");
    await fs.mkdir(path.join(firstProfile, "cache"), { recursive: true });
    await fs.mkdir(path.join(secondProfile, "cache"), { recursive: true });
    await fs.writeFile(path.join(firstProfile, "cache", "last_conversations.json"), JSON.stringify({ [project]: firstId }));
    await fs.writeFile(path.join(secondProfile, "cache", "last_conversations.json"), JSON.stringify({ [path.join(project, "child")]: secondId }));

    const calls = [];
    const session = await lookupTuiSession({
      appHome,
      home,
      provider: "agy",
      cwd: path.join(project, "."),
      terminal: { pid: 801, foreground: { pid: 802, argv: ["agy"] } },
      runCommand: async (command, args) => {
        calls.push({ command, args });
        return {
          code: 0,
          stdout: [
            "p801", "f10", "n/var/tmp/unrelated.db",
            "p802", "f11", `n${firstDb}`,
            "p802", "f12", `n${secondDb}`,
          ].join("\n"),
        };
      },
    });

    assert.deepEqual(calls, [{ command: "lsof", args: ["-Fn", "-p", "802,801"] }]);
    assert.deepEqual(session, { sessionId: firstId });
    const command = restoreCommand({ kind: "agent", key: "agy-key", agent: "agy", cwd: project, sessionId: session.sessionId });
    assert.deepEqual(command.args.argv, ["agy", "--conversation", firstId]);
  } finally {
    await fs.rm(appHome, { recursive: true, force: true });
  }
});

test("local Antigravity lookup ignores absent files and leaves ambiguous open databases unresolved", async () => {
  const appHome = await fs.mkdtemp(path.join(os.tmpdir(), "wb-session-agy-ambiguous-"));
  const home = path.join(appHome, "home");
  const project = path.join(home, "workspace", "repo");
  const firstId = "01234567-89ab-cdef-0123-456789abcdef";
  const secondId = "11234567-89ab-cdef-0123-456789abcdef";
  const profile = path.join(home, ".gemini", "profile-one");
  const firstDb = path.join(profile, "conversations", `${firstId}.db`);
  const secondDb = path.join(profile, "conversations", `${secondId}.db`);
  try {
    await fs.mkdir(project, { recursive: true });
    await fs.mkdir(path.dirname(firstDb), { recursive: true });
    await fs.mkdir(path.join(profile, "cache"), { recursive: true });
    await fs.writeFile(firstDb, "fixture");
    await fs.writeFile(path.join(profile, "cache", "last_conversations.json"), JSON.stringify({ [path.join(project, "sibling")]: firstId }));

    const absent = await lookupTuiSession({
      appHome,
      home,
      provider: "agy",
      cwd: project,
      terminal: { pid: 811 },
      runCommand: async () => ({ code: 0, stdout: `p811\nf10\nn${secondDb}` }),
    });
    assert.equal(absent, null, "an lsof name without an existing database file is not session evidence");

    await fs.writeFile(secondDb, "fixture");
    const ambiguous = await lookupTuiSession({
      appHome,
      home,
      provider: "antigravity",
      cwd: project,
      terminal: { pid: 812 },
      runCommand: async () => ({ code: 0, stdout: [`p812\nf10\nn${firstDb}`, `p812\nf11\nn${secondDb}`].join("\n") }),
    });
    assert.equal(ambiguous, null, "a cache entry for a different normalized cwd cannot break the tie");
  } finally {
    await fs.rm(appHome, { recursive: true, force: true });
  }
});

test("state CLI reads, atomically writes, skips unchanged content, and consumes idempotently", async () => {
  const appHome = await fs.mkdtemp(path.join(os.tmpdir(), "wb-session-state-"));
  try {
    const snapshot = tabState([
      agentPane("agent-key", { paneId: "agent-pane", terminal: "agent-term" }),
      { key: "file-key", kind: "file", paneId: "file-pane", layoutPath: [1], path: "/repo/a.ts", on: null },
    ]);
    const first = await writeWorkspaceState(appHome, snapshot);
    assert.equal(first.changed, true);
    assert.equal(statePath(appHome), path.join(appHome, "data", "quartz-workspace-state.json"));
    assert.deepEqual(await readWorkspaceState(appHome), snapshot);
    const contents = await fs.readFile(statePath(appHome), "utf8");
    assert.equal(JSON.parse(contents).v, 1);
    assert.deepEqual((await fs.readdir(path.dirname(statePath(appHome)))).filter((name) => name.endsWith(".tmp")), []);

    const unchanged = await writeWorkspaceState(appHome, { ...snapshot, savedAt: snapshot.savedAt + 1000 });
    assert.equal(unchanged.changed, false);
    assert.deepEqual(await readWorkspaceState(appHome), snapshot, "savedAt advances only when durable workspace content changes");

    const consumed = await consumeWorkspaceState(appHome, ["agent-key"]);
    assert.equal(consumed.changed, true);
    assert.deepEqual(consumed.snapshot.spaces[0].tabs[0].panes.map((pane) => pane.key), ["file-key"]);
    const repeated = await consumeWorkspaceState(appHome, ["agent-key"]);
    assert.equal(repeated.changed, false);
    assert.deepEqual(await readWorkspaceState(appHome), consumed.snapshot);

    const stateCli = fileURLToPath(new URL("../mods/wb-session-restore/state-cli.mjs", import.meta.url));
    const output = execFileSync(process.execPath, [stateCli, "command", JSON.stringify({ kind: "agent", key: "cli", agent: "codex", cwd: "/repo", sessionId: "01234567-89ab-cdef-0123-456789abcdef" }), JSON.stringify({ spaceId: "s" })], { encoding: "utf8" });
    const command = JSON.parse(output);
    assert.equal(command.kind, "tab.new");
    assert.deepEqual(command.args.argv, ["codex", "resume", "01234567-89ab-cdef-0123-456789abcdef"]);
  } finally {
    await fs.rm(appHome, { recursive: true, force: true });
  }
});
