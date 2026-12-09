import assert from "node:assert/strict";
import test from "node:test";

import { createSessionRestoreDriver, AUTO_RESTORE_KEY } from "../mods/wb-session-restore/runtime.mjs";
import { consumeRecoveryPlan, normalizeSnapshot } from "../mods/wb-session-restore/state.js";

function makeSnapshot(tabSpecs, { spaceId = "saved-space", spaceName = "Repo", folder = "/repo", machine = null } = {}) {
  return normalizeSnapshot({
    v: 1,
    savedAt: 100,
    activeSpaceId: spaceId,
    spaces: [{
      id: spaceId,
      name: spaceName,
      folder,
      machine,
      active: true,
      activeTabId: tabSpecs[0]?.id ?? null,
      tabs: tabSpecs.map((tab) => ({
        id: tab.id,
        name: tab.name,
        layout: tab.panes.length > 1
          ? { type: "row", ratio: 0.5, children: tab.panes.map((pane) => ({ type: "block", id: pane.paneId, paneKey: pane.key })) }
          : { type: "block", id: tab.panes[0]?.paneId, paneKey: tab.panes[0]?.key },
        panes: tab.panes,
      })),
    }],
  });
}

const filePane = (key, path = `/repo/${key}.txt`, paneId = `saved-${key}`) => ({
  key,
  kind: "file",
  path,
  on: null,
  paneId,
});

const agentPane = (key, { sessionId, cwd = "/repo", paneId = `saved-${key}`, terminal = `terminal-${key}`, process = null } = {}) => ({
  key,
  kind: "agent",
  agent: "claude",
  cwd,
  ...(sessionId ? { sessionId } : {}),
  paneId,
  terminal,
  ...(process ? { process } : {}),
});

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); },
    values,
  };
}

function makeHarness(initialState, {
  spaces: initialSpaces = [],
  panes: initialPanes = [],
  terminals: initialTerminals = [],
  localStorage = memoryStorage(),
  failSplitOnce = null,
} = {}) {
  let durable = structuredClone(initialState);
  let spaces = structuredClone(initialSpaces);
  let panes = structuredClone(initialPanes);
  let terminals = structuredClone(initialTerminals);
  let activeSpaceId = spaces.find((space) => space.active)?.id ?? spaces[0]?.id ?? null;
  let clock = 1_000;
  let nextSpace = 1, nextTab = 1, nextPane = 1, nextTerminal = 1;
  let failKey = failSplitOnce;
  let focusedPane = null;
  const runCalls = [], writeCalls = [], prompts = [], errors = [];
  let closedPrompts = 0;

  const terminalArgv = (args) => {
    if (!Array.isArray(args.argv)) return ["zsh"];
    if (args.argv[2] === "launch-cwd.mjs") return args.argv.slice(5);
    return args.argv;
  };
  const terminalCwd = (args) => {
    if (typeof args.folder === "string") return args.folder;
    if (Array.isArray(args.argv) && args.argv[2] === "launch-cwd.mjs") return args.argv[3];
    return args.cwd ?? "/repo";
  };

  const spacesWithPanes = () => spaces.map((space) => ({
    ...space,
    tabs: (space.tabs ?? []).map((tab) => ({
      ...tab,
      panes: panes.filter((pane) => pane.tab === tab.id).map((pane) => ({
        ...pane,
        content: pane.content ?? {
          ...(pane.mod ? { mod: pane.mod } : {}),
          ...(pane.props ? { props: pane.props } : {}),
          ...(pane.terminal ? { terminal: pane.terminal } : {}),
        },
      })),
    })),
  }));

  const currentSnapshot = () => ({
    v: 1,
    savedAt: clock,
    activeSpaceId,
    spaces: spacesWithPanes().map((space) => ({
      id: space.id,
      name: space.name ?? "",
      folder: space.folder ?? "",
      machine: space.machine ?? null,
      active: Boolean(space.active),
      activeTabId: space.activeTabId ?? space.tabs?.[0]?.id ?? null,
      tabs: (space.tabs ?? []).map((tab) => ({
        id: tab.id,
        name: tab.name ?? "",
        panes: (tab.panes ?? []).map((pane) => {
          const provider = pane.agent ?? terminals.find((terminal) => terminal.address === pane.terminal)?.program?.key;
          const kind = pane.mod === "ide-editor" ? "file" : pane.mod === "chat" ? "chat" : provider ? "agent" : "terminal";
          return {
            key: pane.props?.restoreKey ?? pane.content?.props?.restoreKey ?? `current:${pane.pane}`,
            kind,
            paneId: pane.pane,
            ...(pane.mod === "ide-editor" ? { path: pane.props?.path, on: pane.props?.on ?? null } : {}),
            ...(pane.mod === "chat" ? { chat: pane.props?.chat, provider: pane.props?.provider, cwd: pane.props?.cwd } : {}),
            ...(kind === "agent" ? {
              agent: pane.agent ?? (provider === "claude-code" ? "claude" : provider),
              cwd: pane.cwd ?? terminals.find((terminal) => terminal.address === pane.terminal)?.foreground?.cwd ?? "/repo",
              sessionId: pane.sessionId ?? terminals.find((terminal) => terminal.address === pane.terminal)?.labels?.["herdr-chat.session"],
            } : {}),
            ...(pane.terminal ? { terminal: pane.terminal } : {}),
          };
        }),
      })),
    })),
  });

  const createPane = (tab, args = {}) => {
    const id = `pane-${nextPane++}`;
    const pane = {
      pane: id,
      tab,
      ...(args.mod ? { mod: args.mod } : {}),
      ...(args.props ? { props: structuredClone(args.props) } : {}),
      ...(Array.isArray(args.argv) ? { argv: [...args.argv] } : {}),
      ...(args.cwd ?? args.folder ? { cwd: args.cwd ?? args.folder } : {}),
      content: {
        ...(args.mod ? { mod: args.mod } : {}),
        ...(args.props ? { props: structuredClone(args.props) } : {}),
      },
    };
    if (Array.isArray(args.argv)) {
      const launchedArgv = terminalArgv(args);
      const cwd = terminalCwd(args);
      pane.cwd = cwd;
      const providerArg = launchedArgv[0];
      const provider = providerArg === "claude" ? "claude-code" : providerArg;
      const sessionAt = launchedArgv.indexOf("--resume");
      const sessionId = sessionAt >= 0 ? launchedArgv[sessionAt + 1] : null;
      const address = `terminal-${nextTerminal++}`;
      pane.terminal = address;
      pane.content.terminal = address;
      terminals.push({
        address,
        state: "live",
        pid: 500 + nextTerminal,
        created_ms: clock,
        argv: launchedArgv,
        cwd,
        foreground: { pid: 600 + nextTerminal, cwd, argv: launchedArgv },
        program: { key: provider },
        ...(sessionId ? { labels: { "herdr-chat.session": sessionId } } : {}),
      });
    } else if (!args.mod) {
      const address = `shell-${nextTerminal++}`;
      pane.terminal = address;
      pane.content.terminal = address;
      terminals.push({
        address, state: "live", cwd: args.cwd ?? args.folder ?? "/repo", argv: ["zsh"],
        foreground: { pid: 600 + nextTerminal, cwd: args.cwd ?? args.folder ?? "/repo", argv: ["zsh"] },
      });
    }
    panes.push(pane);
    return pane;
  };

  const api = {
    readState: async () => structuredClone(durable),
    writeState: async (snapshot) => {
      durable = structuredClone(snapshot);
      writeCalls.push(structuredClone(snapshot));
      return { changed: true, snapshot: durable };
    },
    consumeState: async (keys) => {
      durable = consumeRecoveryPlan(durable, keys);
      return { snapshot: structuredClone(durable) };
    },
    captureInventory: async () => ({
      ready: true,
      snapshot: currentSnapshot(),
      currentSpaces: spacesWithPanes(),
      liveTerminals: structuredClone(terminals),
    }),
    spaces: () => structuredClone(spaces),
    panes: () => structuredClone(panes),
    terminals: () => structuredClone(terminals),
    launchArgv: async (cwd, argv) => ["node", "--no-warnings", "launch-cwd.mjs", cwd, "--", ...argv],
    run: async (command, args) => {
      const call = { command, args: structuredClone(args ?? {}) };
      runCalls.push(call);
      if (command === "space.new") {
        const spaceId = `actual-space-${nextSpace++}`;
        const tabId = `default-tab-${nextTab++}`;
        if (!activeSpaceId) activeSpaceId = spaceId;
        spaces.push({
          id: spaceId,
          name: args.name ?? "Repo",
          folder: args.folder ?? "/repo",
          machine: args.machine || null,
          active: activeSpaceId === spaceId,
          activeTabId: tabId,
          tabs: [{ id: tabId, name: args.name ?? "Repo", active: true }],
        });
        const shell = `placeholder-${nextPane++}`;
        panes.push({ pane: shell, tab: tabId, terminal: `placeholder-terminal-${shell}`, content: { terminal: `placeholder-terminal-${shell}` } });
        const cwd = args.folder ?? "/repo";
        terminals.push({
          address: `placeholder-terminal-${shell}`, state: "live", cwd, argv: ["zsh"], pid: 400 + nextTerminal,
          created_ms: clock, foreground: { pid: 500 + nextTerminal, cwd, argv: ["zsh"] },
        });
      } else if (command === "tab.new") {
        const space = spaces.find((entry) => entry.id === args.space);
        if (!space) throw new Error("tab.new missing target space");
        const tabId = `actual-tab-${nextTab++}`;
        space.tabs ??= [];
        space.tabs.push({ id: tabId, name: args.name ?? "Untitled" });
        createPane(tabId, args);
      } else if (command === "pane.split") {
        if (failKey && args.props?.restoreKey === failKey) {
          failKey = null;
          throw new Error("simulated pane split failure");
        }
        const anchor = panes.find((pane) => pane.pane === args.pane);
        if (!anchor) throw new Error("pane.split missing anchor");
        createPane(anchor.tab, args);
      } else if (command === "pane.close") {
        const index = panes.findIndex((pane) => pane.pane === args.pane);
        if (index >= 0) {
          const [closed] = panes.splice(index, 1);
          if (closed.terminal) terminals = terminals.filter((terminal) => terminal.address !== closed.terminal);
        }
      } else if (command === "pane.focus") {
        focusedPane = args.pane;
      } else if (command === "terminal.open") {
        const anchor = panes.find((pane) => pane.pane === focusedPane);
        if (!anchor) throw new Error("terminal.open missing focused anchor");
        createPane(anchor.tab, args);
      } else if (command === "space.select") {
        activeSpaceId = args.id;
        spaces = spaces.map((space) => ({ ...space, active: space.id === activeSpaceId }));
      } else if (command === "tab.select") {
        spaces = spaces.map((space) => space.id === activeSpaceId
          ? { ...space, activeTabId: args.id, tabs: (space.tabs ?? []).map((tab) => ({ ...tab, active: tab.id === args.id })) }
          : space);
      }
    },
    sleep: async () => {},
    now: () => clock,
    localStorage,
    onPrompt: (plan) => prompts.push(plan),
    onError: (error) => errors.push(error),
    onClosePrompt: () => { closedPrompts++; },
  };

  return {
    driver: createSessionRestoreDriver(api),
    newDriver: () => createSessionRestoreDriver(api),
    api,
    runCalls,
    writeCalls,
    prompts,
    errors,
    localStorage,
    get durable() { return structuredClone(durable); },
    get spaces() { return structuredClone(spaces); },
    get panes() { return structuredClone(panes); },
    get closedPrompts() { return closedPrompts; },
    advance(ms) { clock += ms; },
  };
}

test("reload leaves a live workspace quiet", async () => {
  const saved = makeSnapshot([{ id: "tab-1", name: "Editor", panes: [filePane("file-a")] }]);
  const current = makeHarness(saved, {
    spaces: [{
      id: "saved-space", name: "Repo", folder: "/repo", active: true, activeTabId: "tab-1",
      tabs: [{ id: "tab-1", name: "Editor" }],
    }],
    panes: [{
      pane: "saved-file-a", tab: "tab-1", mod: "ide-editor",
      props: { path: "/repo/file-a.txt", restoreKey: "file-a" },
      content: { mod: "ide-editor", props: { path: "/repo/file-a.txt", restoreKey: "file-a" } },
    }],
  });

  const result = await current.driver.start();

  assert.equal(result.ready, true);
  assert.equal(current.prompts.length, 0);
  assert.deepEqual(current.runCalls, []);
});

test("cold split workspace restores each pane once", async () => {
  const saved = makeSnapshot([{
    id: "tab-1", name: "Editor", panes: [filePane("file-a"), filePane("file-b")],
  }]);
  const current = makeHarness(saved);

  const started = await current.driver.start();
  assert.equal(started.prompt, true);
  const restored = await current.driver.restore();
  assert.equal(restored.ok, true, JSON.stringify(restored.failed?.map(({ key, error }) => ({ key, message: error?.message })) ?? restored));
  assert.equal(restored.remaining, 0);
  assert.equal(current.runCalls.filter(({ command }) => command === "space.new").length, 1);
  assert.equal(current.runCalls.filter(({ command }) => command === "pane.split").length, 2);
  assert.deepEqual(current.panes.filter((pane) => pane.props?.restoreKey).map((pane) => pane.props.restoreKey).sort(), ["file-a", "file-b"]);
  assert.equal(current.spaces[0].tabs.length, 1, "restored splits should stay in the new space's original tab");
  assert.equal(current.panes.some((pane) => pane.pane.startsWith("placeholder-")), false, "the unused new-space shell should close after the first split");

  const beforeRetry = current.runCalls.length;
  const repeated = await current.driver.restore();
  assert.equal(repeated.empty, true);
  assert.equal(current.runCalls.length, beforeRetry);
});

test("a failed pane is retried without repeating successful panes", async () => {
  const saved = makeSnapshot([{
    id: "tab-1", name: "Editor", panes: [filePane("file-a"), filePane("file-b")],
  }]);
  const current = makeHarness(saved, { failSplitOnce: "file-b" });

  await current.driver.start();
  const partial = await current.driver.restore();
  assert.equal(partial.ok, false);
  assert.equal(partial.remaining, 1);
  assert.deepEqual(current.durable.spaces.flatMap((space) => space.tabs.flatMap((tab) => tab.panes.map((pane) => pane.key))), ["file-b"]);

  const retried = await current.driver.restore();
  assert.equal(retried.ok, true, JSON.stringify(retried.failed?.map(({ key, error }) => ({ key, message: error?.message })) ?? retried));
  assert.equal(retried.remaining, 0);
  assert.equal(current.runCalls.filter(({ command, args }) => command === "pane.split" && args.props?.restoreKey === "file-a").length, 1);
  assert.equal(current.runCalls.filter(({ args }) => args.props?.restoreKey === "file-b").length, 2);
  assert.deepEqual(current.panes.filter((pane) => pane.props?.restoreKey).map((pane) => pane.props.restoreKey).sort(), ["file-a", "file-b"]);
  const space = current.spaces.find((entry) => entry.id.startsWith("actual-space-"));
  assert.equal(current.spaces.length, 1);
  assert.equal(space.tabs.length, 1, "retry should keep the saved split group in its original tab");
  assert.equal(new Set(current.panes.map((pane) => pane.pane)).size, current.panes.length, "each layout leaf should have one pane id");
});

test("a partial split retry after a view reload reuses the saved tab topology", async () => {
  const saved = makeSnapshot([{
    id: "tab-1", name: "Editor", panes: [filePane("file-a"), filePane("file-b")],
  }]);
  const current = makeHarness(saved, { failSplitOnce: "file-b" });

  await current.driver.start();
  const partial = await current.driver.restore();
  assert.equal(partial.ok, false);
  assert.deepEqual(current.durable.spaces.flatMap((space) => space.tabs.flatMap((tab) => tab.panes.map((pane) => pane.key))), ["file-b"]);
  current.driver.dispose();

  const reloadedDriver = current.newDriver();
  const startup = await reloadedDriver.start();
  assert.equal(startup.prompt, true);
  const retried = await reloadedDriver.restore();
  assert.equal(retried.ok, true, JSON.stringify(retried.failed?.map(({ key, error }) => ({ key, message: error?.message })) ?? retried));
  const targetSpace = current.spaces.find((space) => space.id.startsWith("actual-space-"));
  assert.equal(current.spaces.length, 1);
  assert.equal(targetSpace.tabs.length, 1, "reload retry should not create another tab");
  const restored = current.panes.filter((pane) => pane.props?.restoreKey);
  assert.deepEqual(restored.map((pane) => pane.props.restoreKey).sort(), ["file-a", "file-b"]);
  assert.equal(new Set(restored.map((pane) => pane.pane)).size, 2, "each restored layout leaf should have its own pane id");
  assert.equal(new Set(restored.map((pane) => `${pane.tab}:${pane.props.restoreKey}`)).size, 2);
});

test("a failed first pane retry after a view reload reuses the new-space placeholder", async () => {
  const saved = makeSnapshot([{
    id: "tab-1", name: "Editor", panes: [filePane("file-a"), filePane("file-b")],
  }]);
  const current = makeHarness(saved, { failSplitOnce: "file-a" });

  await current.driver.start();
  const partial = await current.driver.restore();
  assert.equal(partial.ok, false);
  assert.equal(current.spaces.length, 1);
  assert.equal(current.spaces[0].tabs.length, 1);
  current.driver.dispose();

  const reloadedDriver = current.newDriver();
  assert.equal((await reloadedDriver.start()).prompt, true);
  const retried = await reloadedDriver.restore();
  assert.equal(retried.ok, true, JSON.stringify(retried.failed?.map(({ key, error }) => ({ key, message: error?.message })) ?? retried));
  assert.equal(current.runCalls.filter(({ command }) => command === "space.new").length, 1);
  const targetSpace = current.spaces.find((space) => space.id.startsWith("actual-space-"));
  assert.equal(targetSpace.tabs.length, 1, "the recovered pane should fill the original placeholder tab");
  const restored = current.panes.filter((pane) => pane.props?.restoreKey);
  assert.deepEqual(restored.map((pane) => pane.props.restoreKey).sort(), ["file-a", "file-b"]);
  assert.equal(new Set(restored.map((pane) => pane.pane)).size, 2);
  assert.equal(current.panes.some((pane) => pane.pane.startsWith("placeholder-")), false, "the unused default shell should be closed after filling its split");
});

test("two same-name tabs in a new space restore to separate tabs", async () => {
  const saved = makeSnapshot([
    { id: "tab-1", name: "Notes", panes: [filePane("file-a")] },
    { id: "tab-2", name: "Notes", panes: [filePane("file-b")] },
  ], { spaceName: "Notes" });
  const current = makeHarness(saved);

  await current.driver.start();
  const result = await current.driver.restore();
  assert.equal(result.ok, true, JSON.stringify(result.failed?.map(({ key, error }) => ({ key, message: error?.message })) ?? result));
  const restored = current.panes.filter((pane) => pane.props?.restoreKey);
  const tabByKey = new Map(restored.map((pane) => [pane.props.restoreKey, pane.tab]));
  assert.notEqual(tabByKey.get("file-a"), tabByKey.get("file-b"));
  const targetSpace = current.spaces.find((space) => space.folder === "/repo");
  assert.equal(targetSpace.tabs.filter((tab) => tab.name === "Notes").length, 2);
});

test("restore selects each saved active tab and returns to the active space last", async () => {
  const makeTab = (id, name, key, path) => {
    const pane = filePane(key, path);
    return {
      id,
      name,
      layout: { type: "block", id: pane.paneId, paneKey: pane.key },
      panes: [pane],
    };
  };
  const saved = normalizeSnapshot({
    v: 1,
    savedAt: 100,
    activeSpaceId: "space-b",
    spaces: [
      {
        id: "space-a", name: "Alpha", folder: "/alpha", active: false, activeTabId: "tab-a-active",
        tabs: [makeTab("tab-a-first", "Alpha first", "alpha-first", "/alpha/first.txt"), makeTab("tab-a-active", "Alpha active", "alpha-active", "/alpha/active.txt")],
      },
      {
        id: "space-b", name: "Beta", folder: "/beta", active: true, activeTabId: "tab-b-active",
        tabs: [makeTab("tab-b-first", "Beta first", "beta-first", "/beta/first.txt"), makeTab("tab-b-active", "Beta active", "beta-active", "/beta/active.txt")],
      },
    ],
  });
  const current = makeHarness(saved);

  await current.driver.start();
  const restored = await current.driver.restore();
  assert.equal(restored.ok, true, JSON.stringify(restored.failed?.map(({ key, error }) => ({ key, message: error?.message })) ?? restored));

  const alpha = current.spaces.find((space) => space.folder === "/alpha");
  const beta = current.spaces.find((space) => space.folder === "/beta");
  assert.equal(alpha.tabs.find((tab) => tab.name === "Alpha active").active, true);
  assert.equal(beta.tabs.find((tab) => tab.name === "Beta active").active, true);
  assert.equal(current.spaces.find((space) => space.active).id, beta.id);
  const spaceSelections = current.runCalls.filter(({ command }) => command === "space.select").map(({ args }) => args.id);
  const tabSelections = current.runCalls.filter(({ command }) => command === "tab.select").map(({ args }) => args.id);
  assert.deepEqual(spaceSelections, [alpha.id, beta.id]);
  assert.deepEqual(tabSelections, [alpha.activeTabId, beta.activeTabId]);
  assert.equal(current.runCalls.at(-1).command, "tab.select");
  assert.equal(current.runCalls.at(-1).args.id, beta.activeTabId, "the active space and its saved tab should be selected last");
});

test("auto-restore preference stays enabled after successful restores and is reused next boot", async () => {
  const storage = memoryStorage({ [AUTO_RESTORE_KEY]: "1" });
  const first = makeHarness(makeSnapshot([{ id: "tab-1", name: "Editor", panes: [filePane("file-a")] }]), { localStorage: storage });

  const result = await first.driver.start();
  assert.equal(result.automatic, true);
  assert.equal(result.ok, true, JSON.stringify(result.failed?.map(({ key, error }) => ({ key, message: error?.message })) ?? result));
  assert.equal(first.prompts.length, 0);
  assert.equal(storage.getItem(AUTO_RESTORE_KEY), "1");

  const second = makeHarness(makeSnapshot([{ id: "tab-2", name: "Editor", panes: [filePane("file-next")] }]), { localStorage: storage });
  const nextBoot = await second.driver.start();
  assert.equal(nextBoot.automatic, true);
  assert.equal(nextBoot.ok, true);
  assert.equal(second.prompts.length, 0);
  assert.equal(storage.getItem(AUTO_RESTORE_KEY), "1");
});

test("toggling auto restore neither consumes the prompt state nor blocks later snapshots, and ignore keeps the preference", async () => {
  const saved = makeSnapshot([{ id: "tab-1", name: "Editor", panes: [filePane("file-a")] }]);
  const current = makeHarness(saved);
  await current.driver.start();

  const beforeToggle = current.durable;
  await current.driver.rememberAuto();
  assert.equal(current.localStorage.getItem(AUTO_RESTORE_KEY), "1");
  assert.equal(current.closedPrompts, 0);
  assert.deepEqual(current.durable, beforeToggle);

  const ignored = await current.driver.ignore();
  assert.equal(ignored.ok, true);
  assert.equal(current.localStorage.getItem(AUTO_RESTORE_KEY), "1");
  current.advance(15_001);
  const tick = await current.driver.tick();
  assert.equal(tick.ready, true);
  assert.equal(current.writeCalls.length, 1);
});

test("a changed shell process with an unrelated foreground process is left open", async () => {
  const saved = makeSnapshot([{
    id: "tab-1",
    name: "Agent",
    panes: [agentPane("agent-a", {
      paneId: "old-pane",
      terminal: "old-terminal",
      sessionId: "11111111-2222-3333-4444-555555555555",
      process: { terminal: "old-terminal", pid: 100, foregroundPid: 200, createdAt: 1000 },
    })],
  }]);
  const current = makeHarness(saved, {
    spaces: [{
      id: "saved-space", name: "Repo", folder: "/repo", active: true, activeTabId: "tab-1",
      tabs: [{ id: "tab-1", name: "Agent" }],
    }],
    panes: [{ pane: "old-pane", tab: "tab-1", terminal: "old-terminal", content: { terminal: "old-terminal" } }],
    terminals: [{
      address: "old-terminal", state: "live", pid: 101, created_ms: 2000,
      foreground: { pid: 999, cwd: "/repo", argv: ["unrelated-process"] },
      program: { key: "zsh" },
    }],
  });

  await current.driver.start();
  const result = await current.driver.restore();
  assert.equal(result.ok, true);
  assert.equal(current.runCalls.some(({ command }) => command === "pane.close"), false);
  assert.ok(current.panes.some((pane) => pane.pane === "old-pane"));
});

test("agent resume argv has no labels, while an agent without a session restores as a plain shell", async () => {
  const session = "11111111-2222-3333-4444-555555555555";
  const resumable = makeHarness(makeSnapshot([{ id: "tab-1", name: "Agent", panes: [agentPane("with-session", { sessionId: session })] }]));
  await resumable.driver.start();
  const resumed = await resumable.driver.restore();
  assert.equal(resumed.ok, true, JSON.stringify(resumed.failed?.map(({ key, error }) => ({ key, message: error?.message })) ?? resumed));
  const resumeCall = resumable.runCalls.find(({ command, args }) => command === "pane.split" && Array.isArray(args.argv));
  assert.ok(resumeCall);
  assert.deepEqual(resumeCall.args.argv.slice(5, 7), ["claude", "--resume"]);
  assert.equal(resumeCall.args.argv[3], "/repo", "the resumed process should start at its saved cwd");
  assert.equal(resumeCall.args.argv.some((part) => /label/i.test(part)), false);

  const noSession = makeHarness(makeSnapshot([{ id: "tab-1", name: "Agent", panes: [agentPane("without-session", { cwd: "/repo/subdir" })] }]));
  await noSession.driver.start();
  const shell = await noSession.driver.restore();
  assert.equal(shell.ok, true, JSON.stringify(shell.failed?.map(({ key, error }) => ({ key, message: error?.message })) ?? shell));
  const shellCall = noSession.runCalls.find(({ command }) => command === "pane.split");
  assert.ok(shellCall);
  assert.equal(shellCall.args.argv[2], "launch-cwd.mjs");
  assert.equal(shellCall.args.argv[3], "/repo/subdir", "the shell launcher should receive the exact saved cwd");
  assert.equal(shellCall.args.mod, undefined);
  assert.ok(noSession.api.terminals().some((terminal) => terminal.state === "live" && !terminal.program?.key));
  const shellSplit = noSession.runCalls.find(({ command }) => command === "pane.split");
  assert.equal(shellSplit.args.cwd, undefined, "pane.split does not accept cwd directly");
  const shellTerminal = noSession.api.terminals().find((terminal) => terminal.address === noSession.panes.find((pane) => pane.cwd === "/repo/subdir")?.terminal);
  assert.equal(shellTerminal.cwd, "/repo/subdir");
  assert.equal(noSession.spaces.find((space) => space.id.startsWith("actual-space-")).tabs.length, 1, "a cwd mismatch should not move the restored shell into a second tab");
});

test("remote terminal recovery uses supported pane focus and terminal.open folder arguments", async () => {
  const saved = makeSnapshot([{
    id: "tab-remote", name: "Remote agent", panes: [agentPane("remote-shell", { cwd: "/srv/repo/subdir" })],
  }], { folder: "/srv/repo", machine: "build-box" });
  const current = makeHarness(saved);

  await current.driver.start();
  const restored = await current.driver.restore();
  assert.equal(restored.ok, true, JSON.stringify(restored.failed?.map(({ key, error }) => ({ key, message: error?.message })) ?? restored));
  const createdSpace = current.runCalls.find(({ command }) => command === "space.new");
  assert.equal(createdSpace.args.machine, "build-box");
  const focusIndex = current.runCalls.findIndex(({ command }) => command === "pane.focus");
  const openIndex = current.runCalls.findIndex(({ command }) => command === "terminal.open");
  assert.ok(focusIndex >= 0 && focusIndex < openIndex);
  const opened = current.runCalls[openIndex];
  assert.deepEqual(opened.args, { place: "right", folder: "/srv/repo/subdir" });
  assert.equal(current.spaces[0].tabs.length, 1);
  assert.equal(current.api.terminals().find((terminal) => terminal.address === current.panes.find((pane) => pane.cwd === "/srv/repo/subdir")?.terminal)?.cwd, "/srv/repo/subdir");
});
