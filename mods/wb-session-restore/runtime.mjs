import {
  detectRecoveryPlan,
  normalizeSnapshot,
  providerForTerminal,
  providerSessionId,
} from "./state.js";

export const SNAPSHOT_INTERVAL_MS = 15_000;
export const AUTO_RESTORE_KEY = "wb-session-restore.auto";
const ALIASES_KEY = "wb-session-restore.ids";

const string = (value) => typeof value === "string" && value.length ? value : null;
const uniq = (values) => [...new Set((values ?? []).filter((value) => typeof value === "string" && value))];

function parseJson(value, fallback = null) {
  try { return JSON.parse(value); } catch { return fallback; }
}

function paneId(pane) {
  return pane?.pane ?? pane?.paneId ?? pane?.id ?? pane?.content?.id ?? null;
}

function firstLeaf(layout) {
  if (!layout) return null;
  if (layout.paneKey) return layout.paneKey;
  for (const child of layout.children ?? []) {
    const found = firstLeaf(child);
    if (found) return found;
  }
  return null;
}

function findLeaf(layout, key, parentType = null) {
  if (!layout) return null;
  if (layout.paneKey === key) return { direction: parentType === "column" ? "down" : "right", anchorKey: null };
  for (let i = 0; i < (layout.children ?? []).length; i++) {
    const child = layout.children[i];
    if (firstLeaf(child) === key && i > 0) {
      return { direction: layout.type === "column" ? "down" : "right", anchorKey: firstLeaf(layout.children[i - 1]) };
    }
    const found = findLeaf(child, key, layout.type);
    if (found?.anchorKey) return found;
  }
  return null;
}

// Create the outer split branches before filling their nested children. For
// row(column(A, B), C), this yields A, C, B so B is split inside A's column.
function layoutActionOrder(layout, actions) {
  const byKey = new Map(actions.map((action) => [action.key, action]));
  const ordered = [], seen = new Set();
  const add = (key) => {
    const action = byKey.get(key);
    if (action && !seen.has(key)) { seen.add(key); ordered.push(action); }
  };
  const visit = (node) => {
    if (!node) return;
    if (node.paneKey) { add(node.paneKey); return; }
    const children = node.children ?? [];
    for (const child of children) add(firstLeaf(child));
    for (const child of children) visit(child);
  };
  visit(layout);
  for (const action of actions) add(action.key);
  return ordered;
}

function keysIn(snapshot) {
  return (snapshot?.spaces ?? []).flatMap((space) => (space.tabs ?? []).flatMap((tab) => (tab.panes ?? []).map((pane) => pane.key)));
}

function flattenSaved(snapshot) {
  return (snapshot?.spaces ?? []).flatMap((space) => (space.tabs ?? []).flatMap((tab) => (tab.panes ?? []).map((pane) => ({ space, tab, pane }))));
}

function flattenCurrent(snapshot) {
  return (snapshot?.spaces ?? []).flatMap((space) => (space.tabs ?? []).flatMap((tab) => (tab.panes ?? []).map((pane) => ({ space, tab, pane }))));
}

function currentLayoutLeaves(currentSpaces) {
  const leaves = [];
  const visit = (node, spaceId, tabId) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node.children) && node.children.length) {
      for (const child of node.children) visit(child, spaceId, tabId);
      return;
    }
    const content = node.content ?? {};
    if (!node.id && !content.mod && !content.terminal) return;
    leaves.push({
      spaceId, tabId, paneId: node.id ?? node.pane ?? node.paneId ?? null,
      mod: content.mod ?? node.mod ?? null,
      props: content.props ?? node.props ?? {},
      terminal: content.terminal ?? node.terminal ?? null,
      node,
    });
  };
  for (const space of currentSpaces ?? []) {
    for (const tab of space?.tabs ?? []) {
      visit(tab.layout ?? tab.root ?? null, space.id, tab.id);
      for (const pane of tab?.panes ?? []) {
        if (pane?.pane || pane?.paneId) leaves.push({ spaceId: space.id, tabId: tab.id, paneId: pane.pane ?? pane.paneId, mod: pane.mod ?? pane.content?.mod ?? null, props: pane.props ?? pane.content?.props ?? {}, terminal: pane.terminal ?? pane.content?.terminal ?? null, node: pane });
      }
    }
    for (const pane of space?.panes ?? []) {
      if (pane?.pane || pane?.paneId) leaves.push({ spaceId: space.id, tabId: pane.tab ?? pane.tabId, paneId: pane.pane ?? pane.paneId, mod: pane.mod ?? pane.content?.mod ?? null, props: pane.props ?? pane.content?.props ?? {}, terminal: pane.terminal ?? pane.content?.terminal ?? null, node: pane });
    }
  }
  return leaves;
}

function addSessionRestoreKeys(saved, currentSpaces, currentSnapshot) {
  if (!Array.isArray(currentSpaces) || !saved || !currentSnapshot) return currentSpaces;
  const existing = flattenCurrent(currentSnapshot).filter(({ pane }) => pane.kind === "agent" && pane.sessionId);
  const keys = flattenSaved(saved).filter(({ pane }) => pane.kind === "agent" && pane.sessionId);
  const matched = [];
  for (const old of keys) {
    const id = providerSessionId(old.pane.agent, old.pane.sessionId);
    if (!id) continue;
    const found = existing.some(({ pane }) => pane.agent === old.pane.agent
      && pane.cwd === old.pane.cwd
      && providerSessionId(pane.agent, pane.sessionId) === id);
    if (found) matched.push(old.pane.key);
  }
  if (!matched.length) return currentSpaces;
  const root = currentSpaces.find((space) => space && typeof space === "object") ?? null;
  if (!root) return currentSpaces;
  root.restoreKeys = uniq([...(root.restoreKeys ?? []), ...matched]);
  return currentSpaces;
}

function savedSpace(snapshot, id) { return (snapshot?.spaces ?? []).find((space) => space.id === id) ?? null; }
function savedTab(space, id) { return (space?.tabs ?? []).find((tab) => tab.id === id) ?? null; }

function currentTab(space, id, name) {
  return (space?.tabs ?? []).find((tab) => tab.id === id) ?? null;
}

function currentSpace(spaces, target, id = target?.id) {
  if (!Array.isArray(spaces)) return null;
  return spaces.find((space) => space.id === id) ?? null;
}

function commandAppearsInTerminal(expected, pane, terminal) {
  if (!Array.isArray(expected) || !expected.length) return false;
  const base = (value) => typeof value === "string" ? value.split(/[\\/]/).pop() : "";
  const lists = [pane?.argv, terminal?.foreground?.argv, terminal?.argv].filter(Array.isArray);
  for (const argv of lists) {
    const start = argv.findIndex((part) => base(part) === base(expected[0]));
    if (start < 0) continue;
    let at = start + 1;
    let matched = true;
    for (const part of expected.slice(1)) {
      const index = argv.indexOf(part, at);
      if (index < 0) { matched = false; break; }
      at = index + 1;
    }
    if (matched) return true;
  }
  return false;
}

function actionForLeaf(snapshot, spaceId, tabId, key) {
  return flattenSaved(snapshot).find((item) => item.space.id === spaceId && item.tab.id === tabId && item.pane.key === key) ?? null;
}

function updateSnapshotTime(snapshot, now) {
  return snapshot ? { ...snapshot, savedAt: now } : null;
}

/**
 * Drives cold-start recovery and the throttled workspace snapshots. All Herdr
 * boundaries are injected so this module can run under Node with fixtures.
 * Required boundaries: captureInventory, run, launchArgv, spaces, panes, terminals,
 * readState/writeState/consumeState (or stateCli), sleep, localStorage.
 */
export function createSessionRestoreDriver(api = {}) {
  const storage = api.localStorage ?? globalThis.localStorage;
  const now = api.now ?? (() => Date.now());
  const sleep = api.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const interval = Number.isFinite(api.snapshotInterval) && api.snapshotInterval > 0 ? api.snapshotInterval : SNAPSHOT_INTERVAL_MS;
  const lookupCache = new Map();
  const aliases = { spaces: {}, tabs: {}, placeholders: {}, topology: null };
  try {
    const stored = parseJson(storage?.getItem(ALIASES_KEY), null);
    if (stored && typeof stored === "object") {
      aliases.spaces = stored.spaces && typeof stored.spaces === "object" ? stored.spaces : {};
      aliases.tabs = stored.tabs && typeof stored.tabs === "object" ? stored.tabs : {};
      aliases.placeholders = stored.placeholders && typeof stored.placeholders === "object" ? stored.placeholders : {};
      aliases.topology = stored.topology && typeof stored.topology === "object" ? stored.topology : null;
    }
  } catch {}
  let started = false;
  let disposed = false;
  let busy = false;
  let stateLoaded = false;
  let state = null;
  let inventory = null;
  let startupResolved = false;
  let promptOpen = false;
  let nextSnapshotAt = 0;
  let lastError = null;

  const notifyChange = (value = null) => { try { api.onChange?.(value); } catch {} };
  const setAuto = (enabled) => {
    try {
      if (enabled) storage?.setItem(AUTO_RESTORE_KEY, "1");
      else storage?.removeItem(AUTO_RESTORE_KEY);
    } catch {}
  };
  const saveAliases = () => {
    try { storage?.setItem(ALIASES_KEY, JSON.stringify(aliases)); } catch {}
  };
  const tabAliasKey = (spaceId, tabId) => `${spaceId}\u0000${tabId}`;

  function rememberTopology(snapshot) {
    if (aliases.topology || !snapshot?.spaces?.length) return;
    aliases.topology = {
      activeSpaceId: snapshot.activeSpaceId,
      spaces: snapshot.spaces.map((space) => ({
        id: space.id, name: space.name, folder: space.folder, machine: space.machine,
        active: space.active, activeTabId: space.activeTabId,
        tabs: (space.tabs ?? []).map((tab) => ({ id: tab.id, name: tab.name, layout: tab.layout ?? null })),
      })),
    };
    saveAliases();
  }

  function topologySpace(snapshot, id) {
    return aliases.topology?.spaces?.find((space) => space.id === id) ?? savedSpace(snapshot, id) ?? null;
  }

  function topologyTab(snapshot, spaceId, tabId) {
    return aliases.topology?.spaces?.find((space) => space.id === spaceId)?.tabs?.find((tab) => tab.id === tabId)
      ?? savedTab(savedSpace(snapshot, spaceId), tabId)
      ?? null;
  }
  const autoEnabled = () => {
    try { return ["1", "true", "yes"].includes(String(storage?.getItem(AUTO_RESTORE_KEY) ?? "").toLowerCase()); }
    catch { return false; }
  };

  async function cli(operation, args = []) {
    if (typeof api.stateCli !== "function") throw new Error("stateCli is not available");
    const result = await api.stateCli(operation, args);
    if (result && typeof result === "object" && "code" in result) {
      if (result.code !== 0) throw new Error((result.stderr || result.stdout || `${operation} failed`).trim());
      return parseJson(result.stdout, null);
    }
    return result;
  }

  async function readDurable() {
    if (typeof api.readState === "function") return normalizeSnapshot(await api.readState());
    return normalizeSnapshot(await cli("read", []));
  }

  async function writeDurable(snapshot) {
    if (typeof api.writeState === "function") return api.writeState(snapshot);
    return cli("write", [JSON.stringify(snapshot)]);
  }

  async function consumeDurable(keys) {
    const values = uniq(keys);
    if (!values.length) return { changed: false, snapshot: state };
    let next;
    if (typeof api.consumeState === "function") next = await api.consumeState(values);
    else next = await cli("consume", [JSON.stringify(values)]);
    // The documented CLI returns the updated raw snapshot. Accept a write-like
    // wrapper too, which keeps fixture adapters small.
    if (next && typeof next === "object" && "snapshot" in next) next = next.snapshot;
    state = normalizeSnapshot(next);
    return { changed: true, snapshot: state };
  }

  async function loadState() {
    if (stateLoaded) return state;
    // Disk is authoritative. A read failure must not replay a stale cache
    // after a partial consume; the next tick retries this read.
    state = await readDurable();
    stateLoaded = true;
    return state;
  }

  async function capture(saved = state) {
    if (typeof api.captureInventory !== "function") throw new Error("captureInventory is not available");
    const value = await api.captureInventory(saved, { lookupCache });
    inventory = value ?? null;
    if (inventory?.ready && Array.isArray(inventory.currentSpaces)) {
      inventory.currentSpaces = addSessionRestoreKeys(saved, inventory.currentSpaces, inventory.snapshot);
    }
    return inventory;
  }

  async function planFor(saved = state) {
    const current = await capture(saved);
    if (!current?.ready) return { ready: false, reason: current?.reason ?? "workspace-not-ready" };
    const plan = detectRecoveryPlan(saved, current.currentSpaces ?? [], current.liveTerminals, current.providerRegistry ?? null);
    if (plan.eligible && typeof api.stateCli === "function" && Array.isArray(current.providerRegistry)) {
      for (const action of plan.actions) {
        const pane = action.pane;
        const provider = current.providerRegistry.find((record) => record?.id === (pane?.agent ?? pane?.provider));
        if (pane?.kind !== "agent" || !pane.sessionFile || provider?.history?.driver !== "myflicker-jsonl") continue;
        const split = action.command?.kind === "pane.split";
        const resolved = await cli("command", [JSON.stringify(pane), JSON.stringify({
          ...(typeof api.appHome === "string" ? { appHome: api.appHome } : {}),
          providerRegistry: current.providerRegistry,
          spaceId: action.spaceId,
          name: action.tabName || action.spaceName || pane.kind,
          ...(split ? { targetPaneId: action.command.args.pane } : {}),
          splitDirection: action.splitDirection || "right",
        })]);
        if (resolved?.kind && resolved?.args) action.command = resolved;
      }
    }
    return { ready: true, inventory: current, plan };
  }

  function prompt(plan) {
    if (promptOpen || disposed) return;
    promptOpen = true;
    api.onPrompt?.(plan, state);
    notifyChange({ prompt: plan, state });
  }

  async function start() {
    if (disposed) return { ready: false, reason: "disposed" };
    if (!started) started = true;
    if (!stateLoaded) {
      try { await loadState(); }
      catch (error) {
        lastError = error;
        notifyChange({ error, state });
        return { ready: false, reason: "state-read-failed", error };
      }
    }
    if (startupResolved) return { ready: true, snapshot: state, pending: promptOpen };
    if (!state?.spaces?.length) {
      startupResolved = true;
      nextSnapshotAt = now();
      return { ready: false, reason: "no-saved-state" };
    }
    rememberTopology(state);
    let result;
    try { result = await planFor(state); } catch (error) {
      lastError = error;
      notifyChange({ error, state });
      return { ready: false, reason: "inventory-failed", error };
    }
    if (!result.ready) return result;
    const { plan } = result;
    if (plan.reason === "terminal-state-unknown") return { ready: false, reason: plan.reason, plan };
    startupResolved = true;
    nextSnapshotAt = now() + interval;
    if (plan.eligible) {
      if (plan.consumeKeys?.length) await consumeDurable(plan.consumeKeys);
      if (autoEnabled()) {
        promptOpen = true;
        const restored = await restore(plan);
        return { ready: true, automatic: true, ...restored };
      }
      prompt(plan);
      return { ready: true, prompt: true, plan };
    }
    if (plan.consumeKeys?.length) await consumeDurable(plan.consumeKeys);
    return { ready: true, reason: plan.reason, plan };
  }

  async function tick() {
    if (disposed || busy) return { ready: false, reason: disposed ? "disposed" : "busy" };
    if (!started || !startupResolved) return start();
    if (promptOpen) return { ready: true, pending: true };
    if (now() < nextSnapshotAt) return { ready: true, throttled: true, snapshot: state };
    busy = true;
    try {
      const captured = await capture(state);
      if (!captured?.ready || !captured.snapshot) return { ready: false, reason: captured?.reason ?? "snapshot-not-ready" };
      const candidate = updateSnapshotTime(captured.snapshot, now());
      const result = await writeDurable(candidate);
      state = normalizeSnapshot(result?.snapshot ?? result ?? candidate);
      aliases.spaces = {};
      aliases.tabs = {};
      aliases.placeholders = {};
      aliases.topology = null;
      saveAliases();
      nextSnapshotAt = now() + interval;
      notifyChange({ snapshot: state });
      return { ready: true, snapshot: state, changed: Boolean(result?.changed) };
    } catch (error) {
      lastError = error;
      nextSnapshotAt = now() + interval;
      api.onError?.(error);
      notifyChange({ error, state });
      return { ready: false, reason: "snapshot-failed", error };
    } finally { busy = false; }
  }

  function getSpaceMap() {
    const values = typeof api.spaces === "function" ? api.spaces() : [];
    return Array.isArray(values) ? values : [];
  }

  function getPanes() {
    const values = typeof api.panes === "function" ? api.panes() : [];
    return Array.isArray(values) ? values : [];
  }

  function getTerminals() {
    const values = typeof api.terminals === "function" ? api.terminals() : [];
    return Array.isArray(values) ? values : inventory?.liveTerminals ?? [];
  }

  async function refresh(saved = state) {
    const value = await capture(saved);
    if (!value?.ready) throw new Error(value?.reason ?? "workspace is not ready");
    return value;
  }

  async function waitFor(check, message, { tries = 40, delay = 150 } = {}) {
    for (let i = 0; i < tries; i++) {
      if (disposed) throw new Error("recovery was stopped");
      const found = await check();
      if (found) return found;
      if (i + 1 < tries) await sleep(delay);
    }
    throw new Error(message);
  }

  function findCurrentPaneByKey(action, current = inventory, sourceSnapshot = state) {
    const target = actionForLeaf(sourceSnapshot, action.spaceId, action.tabId, action.key)?.pane;
    if (!target) return null;
    const expectedSpace = aliases.spaces[action.spaceId] ?? action.spaceId;
    const expectedTab = aliases.tabs[tabAliasKey(action.spaceId, action.tabId)] ?? action.tabId;
    const leaves = currentLayoutLeaves(current?.currentSpaces ?? []);
    const match = leaves.find((leaf) => {
      if (leaf.spaceId !== expectedSpace || leaf.tabId !== expectedTab) return false;
      if (leaf.props?.restoreKey === action.key) return true;
      if (target.paneId && leaf.paneId === target.paneId) {
        if (target.kind === "chat") return leaf.mod === "chat" && leaf.props?.chat === target.chat;
        if (target.kind === "file") return leaf.mod === "ide-editor" && leaf.props?.path === target.path && (leaf.props?.on ?? null) === (target.on ?? null);
        if (target.terminal) return leaf.terminal === target.terminal;
      }
      if (target.kind === "chat") return leaf.mod === "chat" && leaf.props?.chat === target.chat;
      if (target.kind === "file") return leaf.mod === "ide-editor" && leaf.props?.path === target.path && (leaf.props?.on ?? null) === (target.on ?? null);
      if (target.terminal) return leaf.terminal === target.terminal;
      return false;
    });
    return match?.paneId ?? null;
  }

  function mapSpace(action, mappedSpaces, sourceSnapshot = state) {
    if (mappedSpaces.has(action.spaceId)) return mappedSpaces.get(action.spaceId);
    const target = savedSpace(sourceSnapshot, action.spaceId) ?? action;
    const aliased = aliases.spaces[action.spaceId];
    const aliasSpace = getSpaceMap().find((space) => space.id === aliased && space.folder === target.folder && (space.machine ?? null) === (target.machine ?? null));
    if (aliasSpace) {
      mappedSpaces.set(action.spaceId, aliasSpace.id);
      return aliasSpace.id;
    }
    const found = currentSpace(getSpaceMap(), target, action.spaceId);
    if (found) {
      mappedSpaces.set(action.spaceId, found.id);
      return found.id;
    }
    return null;
  }

  async function createSpace(action, mappedSpaces, sourceSnapshot = state) {
    const target = savedSpace(sourceSnapshot, action.spaceId) ?? action;
    const before = new Set(getSpaceMap().map((space) => space.id));
    await api.run("space.new", {
      name: target.name || action.spaceName || undefined,
      folder: target.folder || action.folder || undefined,
      machine: target.machine ?? action.machine ?? "",
      focus: false,
    });
    const made = await waitFor(() => {
      const spaces = getSpaceMap();
      const added = spaces.filter((space) => !before.has(space.id));
      return added.length === 1 ? added[0] : null;
    }, `Could not create space ${target.name || target.folder || action.spaceId}`);
    mappedSpaces.set(action.spaceId, made.id);
    aliases.spaces[action.spaceId] = made.id;
    const tab = made.tabs?.find((entry) => entry.active) ?? made.tabs?.[0] ?? null;
    if (tab) aliases.tabs[tabAliasKey(action.spaceId, action.tabId)] = tab.id;
    const placeholderPane = tab ? await waitFor(() => getPanes().find((pane) => pane.tab === tab.id) ?? null, "The new space did not open its first terminal") : null;
    if (placeholderPane?.pane && placeholderPane.terminal) {
      aliases.placeholders[tabAliasKey(action.spaceId, action.tabId)] = {
        pane: placeholderPane.pane,
        terminal: placeholderPane.terminal,
      };
    }
    saveAliases();
    return { space: made, tab, placeholderPane };
  }

  function paneForKeyInCurrent(action, key, current = inventory, sourceSnapshot = state) {
    const previous = action.anchorPane;
    if (key === action.anchorKey && previous) return paneId(previous);
    const expectedSpace = aliases.spaces[action.spaceId] ?? action.spaceId;
    const expectedTab = aliases.tabs[tabAliasKey(action.spaceId, action.tabId)] ?? action.tabId;
    const restored = currentLayoutLeaves(current?.currentSpaces ?? []).find((candidate) => candidate.props?.restoreKey === key
      && candidate.spaceId === expectedSpace && candidate.tabId === expectedTab);
    if (restored?.paneId) return restored.paneId;
    const saved = actionForLeaf(sourceSnapshot, action.spaceId, action.tabId, key);
    if (!saved) return null;
    const leaf = currentLayoutLeaves(current?.currentSpaces ?? []).find((candidate) => {
      if (candidate.spaceId !== expectedSpace || candidate.tabId !== expectedTab) return false;
      if (saved.pane.paneId && candidate.paneId === saved.pane.paneId) {
        if (saved.pane.kind === "chat") return candidate.mod === "chat" && candidate.props?.chat === saved.pane.chat;
        if (saved.pane.kind === "file") return candidate.mod === "ide-editor" && candidate.props?.path === saved.pane.path && (candidate.props?.on ?? null) === (saved.pane.on ?? null);
        if (saved.pane.terminal) return candidate.terminal === saved.pane.terminal;
      }
      if (saved.pane.kind === "chat") return candidate.mod === "chat" && candidate.props?.chat === saved.pane.chat;
      if (saved.pane.kind === "file") return candidate.mod === "ide-editor" && candidate.props?.path === saved.pane.path && (candidate.props?.on ?? null) === (saved.pane.on ?? null);
      return Boolean(saved.pane.terminal && candidate.terminal === saved.pane.terminal);
    });
    return leaf?.paneId ?? null;
  }

  async function splitArgs(action, anchor, actualSpaceId) {
    const command = action.command;
    if (!command || !command.args) throw new Error(`No restore command for ${action.key}`);
    const terminalArgv = async (sourceArgv) => {
      if (!action.pane.cwd) return sourceArgv;
      if (typeof api.launchArgv !== "function") throw new Error("launchArgv is not available for restoring a terminal cwd");
      return api.launchArgv(action.pane.cwd, Array.isArray(sourceArgv) ? sourceArgv : []);
    };
    if (command.kind === "pane.split") {
      const result = { ...command.args, pane: action.targetPane?.pane ?? command.args.pane };
      if (["agent", "terminal"].includes(action.pane.kind)) result.argv = await terminalArgv(command.args.argv);
      return result;
    }
    const args = command.args;
    const common = { direction: action.splitDirection || "right", pane: anchor };
    if (action.pane.kind === "chat") return {
      ...common, mod: "chat", props: { ...args.props, restoreKey: action.key },
    };
    if (action.pane.kind === "file") return {
      ...common, mod: "ide-editor", props: { ...args.props, ...(actualSpaceId ? { space: actualSpaceId } : {}), restoreKey: action.key },
    };
    if (["agent", "terminal"].includes(action.pane.kind)) return { ...common, argv: await terminalArgv(args.argv) };
    if (Array.isArray(args.argv)) return { ...common, argv: args.argv };
    return common;
  }

  async function runRestoreSplit(action, anchor, actualSpaceId, direction, tabId, beforeIds, options = {}) {
    if (["agent", "terminal"].includes(action.pane.kind) && action.machine) {
      await api.run("pane.focus", { pane: anchor });
      const savedArgv = action.command?.args?.argv;
      const args = {
        place: direction,
        ...(action.pane.cwd ? { folder: action.pane.cwd } : {}),
        ...(Array.isArray(savedArgv) ? { argv: savedArgv } : {}),
      };
      return runAndWait(action, "terminal.open", args, tabId, beforeIds, options);
    }
    const args = await splitArgs(action, anchor, actualSpaceId);
    if (direction) args.direction = direction;
    return runAndWait(action, "pane.split", args, tabId, beforeIds, options);
  }

  function tabFallback(action, actualSpaceId, sourceSnapshot) {
    const sourceSpace = savedSpace(sourceSnapshot, action.spaceId);
    const sourceTab = savedTab(sourceSpace, action.tabId);
    const args = action.command?.args ?? {};
    return {
      ...action,
      command: {
        kind: "tab.new",
        args: {
          name: sourceTab?.name || action.tabName || undefined,
          space: actualSpaceId,
          folder: action.pane.cwd || action.folder || sourceSpace?.folder || undefined,
          ...(Array.isArray(args.argv) ? { argv: args.argv } : {}),
          ...(action.pane.kind === "chat" ? { mod: "chat", props: { ...(args.props ?? {}), restoreKey: action.key } } : {}),
          ...(action.pane.kind === "file" ? { mod: "ide-editor", props: { ...(args.props ?? {}), space: actualSpaceId, restoreKey: action.key } } : {}),
          focus: false,
        },
      },
    };
  }

  function tabFor(spaceId, targetTabId, name) {
    const space = getSpaceMap().find((entry) => entry.id === spaceId);
    if (!space) return null;
    const tab = currentTab(space, targetTabId, name);
    return tab ? { space, tab } : null;
  }

  async function createTab(action, actualSpaceId, sourceSnapshot = state, { remember = true } = {}) {
    const targetSpace = savedSpace(sourceSnapshot, action.spaceId);
    const targetTab = savedTab(targetSpace, action.tabId);
    const command = action.command;
    if (!command?.args || command.kind !== "tab.new") throw new Error(`Cannot make tab for ${action.key}`);
    const space = getSpaceMap().find((entry) => entry.id === actualSpaceId);
    const before = new Set((space?.tabs ?? []).map((tab) => tab.id));
    const args = { ...command.args, space: actualSpaceId, focus: false };
    if (action.pane.kind === "file" && args.props) args.props = { ...args.props, space: actualSpaceId, restoreKey: action.key };
    if (action.pane.kind === "chat" && args.props) args.props = { ...args.props, restoreKey: action.key };
    if (targetTab?.name) args.name = targetTab.name;
    await api.run("tab.new", args);
    const made = await waitFor(() => {
      const current = getSpaceMap().find((entry) => entry.id === actualSpaceId);
      const added = (current?.tabs ?? []).filter((tab) => !before.has(tab.id));
      return currentTab({ tabs: added }, action.tabId) ?? (added.length === 1 ? added[0] : null);
    }, `Could not create tab ${targetTab?.name || action.tabName || action.tabId}`);
    if (remember) {
      aliases.tabs[tabAliasKey(action.spaceId, action.tabId)] = made.id;
      saveAliases();
    }
    return made;
  }

  function tabPaneIds(tabId) {
    return new Set(getPanes().filter((pane) => pane.tab === tabId).map((pane) => pane.pane));
  }

  function placeholderFor(action, tabId) {
    const key = tabAliasKey(action.spaceId, action.tabId);
    const saved = aliases.placeholders[key];
    if (!saved?.pane || !saved?.terminal) return null;
    const pane = getPanes().find((entry) => entry.pane === saved.pane && entry.tab === tabId && entry.terminal === saved.terminal);
    if (!pane) {
      delete aliases.placeholders[key];
      saveAliases();
    }
    return pane ?? null;
  }

  function forgetPlaceholder(action) {
    const key = tabAliasKey(action.spaceId, action.tabId);
    if (!(key in aliases.placeholders)) return;
    delete aliases.placeholders[key];
    saveAliases();
  }

  async function waitForNewPane(action, tabId, beforeIds, { replacement = false } = {}) {
    return waitFor(() => {
      const candidates = getPanes().filter((pane) => pane.tab === tabId && !beforeIds.has(pane.pane));
      const terminals = getTerminals();
      const match = candidates.find((pane) => {
        if (action.pane.kind === "chat") return pane.mod === "chat";
        if (action.pane.kind === "file") return pane.mod === "ide-editor";
        if (action.pane.kind === "agent") {
          if (!pane.terminal) return false;
          const t = terminals.find((item) => item.address === pane.terminal);
          const argv = action.command?.args?.argv;
          if (!Array.isArray(argv) || !argv.length) return t?.state === "live" || Boolean(t);
          if (providerForTerminal(t, inventory?.providerRegistry ?? null) === action.pane.agent) return true;
          return commandAppearsInTerminal(argv, pane, t);
        }
        return Boolean(pane.terminal);
      });
      return match ?? null;
    }, replacement ? `The resumed ${action.pane.agent} pane was not verified` : `The restored ${action.pane.kind} pane did not appear`, { tries: action.pane.kind === "agent" ? 80 : 40 });
  }

  function shellName(value) {
    if (typeof value !== "string" || !value) return false;
    const base = value.split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, "");
    return ["zsh", "bash", "sh", "dash", "fish", "ksh", "nu", "pwsh", "powershell", "cmd"].includes(base);
  }

  function isIdleShell(terminal) {
    if (!terminal || providerForTerminal(terminal, inventory?.providerRegistry ?? null)) return false;
    const foregroundArgv = terminal.foreground?.argv;
    const foregroundProgram = Array.isArray(foregroundArgv) ? foregroundArgv[0] : null;
    if (terminal.foreground?.pid && foregroundProgram && !shellName(foregroundProgram)) return false;
    return shellName(foregroundProgram) || (!terminal.foreground?.pid && shellName(terminal.argv?.[0]));
  }

  async function freshTerminal(address) {
    if (typeof api.getTerminal === "function") return api.getTerminal(address);
    if (typeof api.hc === "function") {
      const result = await api.hc(["get", address, "--json"]);
      if (result?.code !== 0) return null;
      try { return JSON.parse(result.stdout); } catch { return null; }
    }
    return getTerminals().find((terminal) => terminal.address === address) ?? null;
  }

  async function closeVerifiedOldShell(action, actualTabId, oldPaneId) {
    if (!oldPaneId || !action.terminal || !action.pane.process) return false;
    const oldPane = getPanes().find((pane) => pane.pane === oldPaneId && pane.tab === actualTabId);
    if (!oldPane || oldPane.terminal !== action.terminal) return false;
    const oldTerminal = getTerminals().find((terminal) => terminal.address === action.terminal);
    if (!oldTerminal || oldTerminal.state !== "live" || !isIdleShell(oldTerminal)) return false;
    const process = action.pane.process;
    const pidChanged = Number.isSafeInteger(Number(process.pid)) && Number.isSafeInteger(Number(oldTerminal.pid)) && Number(process.pid) !== Number(oldTerminal.pid);
    const startedChanged = Number.isFinite(Number(process.createdAt)) && Number.isFinite(Number(oldTerminal.created_ms)) && Number(process.createdAt) !== Number(oldTerminal.created_ms);
    if (!pidChanged && !startedChanged) return false;
    const fresh = await freshTerminal(action.terminal);
    if (!fresh || fresh.state !== "live" || !isIdleShell(fresh)) return false;
    const sameObservedProcess = Number.isSafeInteger(Number(oldTerminal.pid)) && Number.isSafeInteger(Number(fresh.pid))
      && Number(oldTerminal.pid) === Number(fresh.pid)
      && Number.isFinite(Number(oldTerminal.created_ms)) && Number.isFinite(Number(fresh.created_ms))
      && Number(oldTerminal.created_ms) === Number(fresh.created_ms)
      && Number.isSafeInteger(Number(oldTerminal.foreground?.pid)) && Number.isSafeInteger(Number(fresh.foreground?.pid))
      && Number(oldTerminal.foreground.pid) === Number(fresh.foreground.pid);
    if (!sameObservedProcess) return false;
    // Re-read the pane immediately before closing; a tab/layout change can
    // otherwise make an old pane id point at a different user's content.
    const again = getPanes().find((pane) => pane.pane === oldPaneId && pane.tab === actualTabId && pane.terminal === action.terminal);
    if (!again || again.mod) return false;
    await api.run("pane.close", { pane: oldPaneId });
    return true;
  }

  async function closeCreatedPlaceholder(pane, tabId) {
    if (!pane?.pane || !pane.terminal) return false;
    const current = getPanes().find((entry) => entry.pane === pane.pane && entry.tab === tabId && entry.terminal === pane.terminal);
    if (!current) return false;
    const terminal = await freshTerminal(pane.terminal);
    if (!terminal || terminal.state !== "live" || !isIdleShell(terminal)) return false;
    try { await api.run("pane.close", { pane: pane.pane }); return true; } catch { return false; }
  }

  async function runAndWait(action, command, args, tabId, beforeIds, options = {}) {
    try {
      await api.run(command, args);
      return await waitForNewPane(action, tabId, beforeIds, options);
    } catch (error) {
      const created = getPanes().filter((pane) => pane.tab === tabId && !beforeIds.has(pane.pane));
      if (created.length === 1) {
        try { await api.run("pane.close", { pane: created[0].pane }); } catch {}
      }
      throw error;
    }
  }

  async function waitAndClean(action, tabId, beforeIds, options = {}) {
    try { return await waitForNewPane(action, tabId, beforeIds, options); }
    catch (error) {
      const created = getPanes().filter((pane) => pane.tab === tabId && !beforeIds.has(pane.pane));
      if (created.length === 1) {
        try { await api.run("pane.close", { pane: created[0].pane }); } catch {}
      }
      throw error;
    }
  }

  async function executeAction(action, maps, sourceSnapshot = state) {
    const target = savedSpace(sourceSnapshot, action.spaceId) ?? action;
    let actualSpaceId = mapSpace(action, maps.spaces, sourceSnapshot);
    let createdSpace = null;
    if (!actualSpaceId) {
      createdSpace = await createSpace(action, maps.spaces, sourceSnapshot);
      actualSpaceId = createdSpace.space.id;
      maps.tabs.set(action.tabId, createdSpace.tab?.id ?? null);
      if (createdSpace.placeholderPane) maps.keys.set(`__placeholder:${action.spaceId}`, createdSpace.placeholderPane.pane);
    }

    let actualTabId = maps.actionTabs.get(action.key) ?? maps.tabs.get(action.tabId) ?? null;
    const knownTabId = aliases.tabs[tabAliasKey(action.spaceId, action.tabId)];
    if (!actualTabId && knownTabId && getSpaceMap().some((space) => space.id === actualSpaceId && space.tabs?.some((tab) => tab.id === knownTabId))) {
      actualTabId = knownTabId;
      maps.tabs.set(action.tabId, knownTabId);
    }
    let current = await refresh(sourceSnapshot);
    if (!actualTabId) {
      const found = tabFor(actualSpaceId, action.tabId, action.tabName || savedTab(target, action.tabId)?.name);
      actualTabId = found?.tab.id ?? null;
    }
    const placeholderPane = createdSpace?.placeholderPane ?? (actualTabId ? placeholderFor(action, actualTabId) : null);

    // A reboot may leave the original pane id as a shell. Resume the saved
    // agent beside it, verify the new agent terminal, then close only that old
    // shell after confirming its process identity changed.
    if (action.command?.kind === "pane.split" && action.targetPane) {
      const oldPaneId = action.targetPane.pane;
      const old = getPanes().find((pane) => pane.pane === oldPaneId && pane.tab === (actualTabId ?? action.tabId));
      if (!old || old.terminal !== action.terminal) throw new Error("The original agent shell changed before recovery");
      const before = tabPaneIds(old.tab);
      const resumed = await runRestoreSplit(action, oldPaneId, actualSpaceId, action.splitDirection || "right", old.tab, before, { replacement: true });
      try { await closeVerifiedOldShell(action, old.tab, oldPaneId); } catch {}
      maps.tabs.set(action.tabId, old.tab);
      maps.keys.set(action.key, resumed.pane);
      return { pane: resumed.pane, tab: old.tab };
    }

    let tab = actualTabId ? tabFor(actualSpaceId, actualTabId, action.tabName) : null;
    if (!tab) {
      tab = await createTab(action, actualSpaceId, sourceSnapshot);
      actualTabId = tab.id;
      maps.tabs.set(action.tabId, actualTabId);
      current = await refresh(sourceSnapshot);
      const before = new Set();
      const pane = await waitAndClean(action, actualTabId, before);
      maps.keys.set(action.key, pane.pane);
      return { pane: pane.pane, tab: actualTabId };
    }

    const existing = findCurrentPaneByKey(action, current, sourceSnapshot);
    if (existing) {
      maps.keys.set(action.key, existing);
      return { pane: existing, tab: actualTabId, alreadyPresent: true };
    }

    const saved = savedSpace(sourceSnapshot, action.spaceId);
    const tabState = topologyTab(sourceSnapshot, action.spaceId, action.tabId);
    const structural = findLeaf(tabState?.layout, action.key);
    const structuralAnchor = structural?.anchorKey;
    let anchor = structuralAnchor ? maps.keys.get(structuralAnchor) ?? paneForKeyInCurrent(action, structuralAnchor, current, sourceSnapshot) : null;
    if (!anchor && action.anchorKey) anchor = maps.keys.get(action.anchorKey) ?? paneForKeyInCurrent(action, action.anchorKey, current, sourceSnapshot);
    if (!anchor && action.anchorPane) anchor = paneId(action.anchorPane);
    if (!anchor && placeholderPane) anchor = placeholderPane.pane;
    if (!anchor) {
      // There is no safe saved leaf to split. Keep the user's existing tab
      // intact and reconstruct this leaf in a new tab at its saved folder.
      const fallback = tabFallback(action, actualSpaceId, sourceSnapshot);
      const made = await createTab(fallback, actualSpaceId, sourceSnapshot, { remember: Boolean(createdSpace) });
      maps.actionTabs.set(action.key, made.id);
      actualTabId = made.id;
      if (createdSpace) {
        maps.tabs.set(action.tabId, made.id);
        await closeCreatedPlaceholder(createdSpace.placeholderPane, createdSpace.tab?.id);
        try { await api.run("tab.close", { id: createdSpace.tab?.id, confirmed: true }); } catch {}
      }
      const pane = await waitAndClean(action, actualTabId, new Set());
      maps.keys.set(action.key, pane.pane);
      return { pane: pane.pane, tab: actualTabId };
    }

    const before = tabPaneIds(actualTabId);
    const pane = await runRestoreSplit(action, anchor, actualSpaceId, structural?.direction || action.splitDirection || "right", actualTabId, before);
    if (placeholderPane && placeholderPane.pane !== pane.pane) {
      if (await closeCreatedPlaceholder(placeholderPane, actualTabId)) forgetPlaceholder(action);
    }
    maps.keys.set(action.key, pane.pane);
    return { pane: pane.pane, tab: actualTabId };
  }

  async function restoreSavedLocations(snapshot, maps) {
    const spaces = aliases.topology?.spaces?.length ? aliases.topology.spaces : snapshot?.spaces ?? [];
    const activeSpaceId = aliases.topology?.activeSpaceId ?? snapshot?.activeSpaceId ?? null;
    const ordered = [
      ...spaces.filter((space) => space.id !== activeSpaceId),
      ...spaces.filter((space) => space.id === activeSpaceId),
    ];
    for (const saved of ordered) {
      const spaceId = maps.spaces.get(saved.id) ?? aliases.spaces[saved.id] ?? saved.id;
      const current = getSpaceMap().find((space) => space.id === spaceId);
      if (!current) continue;
      await api.run("space.select", { id: spaceId });
      const savedTabId = saved.activeTabId;
      if (!savedTabId) continue;
      const targetTab = saved.tabs?.find((tab) => tab.id === savedTabId);
      const candidates = [
        maps.tabs.get(savedTabId),
        aliases.tabs[tabAliasKey(saved.id, savedTabId)],
        savedTabId,
      ].filter(Boolean);
      let tabId = candidates.find((candidate) => current.tabs?.some((tab) => tab.id === candidate)) ?? null;
      if (!tabId && targetTab?.name) {
        const matches = (current.tabs ?? []).filter((tab) => tab.name === targetTab.name);
        if (matches.length === 1) tabId = matches[0].id;
      }
      if (tabId) await api.run("tab.select", { id: tabId });
    }
  }

  async function persistConsumed(keys) {
    const values = uniq(keys);
    if (!values.length) return;
    await consumeDurable(values);
    notifyChange({ state });
  }

  async function restore() {
    if (disposed || busy) return { ok: false, reason: disposed ? "disposed" : "busy" };
    busy = true;
    promptOpen = true;
    lastError = null;
    notifyChange({ busy: true, state });
    const succeeded = [], failed = [], failedKeys = new Set();
    try {
      await loadState();
      if (!state?.spaces?.length) return { ok: true, empty: true, remaining: 0 };
      const original = state;
      rememberTopology(original);
      const result = await planFor(state);
      if (!result.ready) return { ok: false, reason: result.reason, remaining: keysIn(state).length };
      const plan = result.plan;
      if (plan.reason === "terminal-state-unknown") return { ok: false, reason: plan.reason, remaining: keysIn(state).length };
      if (!plan.eligible) {
        if (plan.consumeKeys?.length) await persistConsumed(plan.consumeKeys);
        await restoreSavedLocations(original, { spaces: new Map(), tabs: new Map() });
        const remaining = keysIn(state).length;
        if (!remaining) { promptOpen = false; api.onClosePrompt?.(); }
        return { ok: remaining === 0, reason: plan.reason, remaining, plan };
      }
      if (plan.consumeKeys?.length) await persistConsumed(plan.consumeKeys);
      const maps = { spaces: new Map(), tabs: new Map(), keys: new Map(), actionTabs: new Map() };
      for (const action of orderedPlanActions(original, plan.actions)) {
        if (disposed) break;
        const layout = topologyTab(original, action.spaceId, action.tabId)?.layout;
        const anchorKey = findLeaf(layout, action.key)?.anchorKey ?? action.anchorKey;
        if (anchorKey && failedKeys.has(anchorKey)) {
          const error = new Error(`Saved split anchor ${anchorKey} did not restore`);
          failedKeys.add(action.key);
          failed.push({ key: action.key, error, blockedBy: anchorKey });
          lastError = error;
          api.onError?.(error, action);
          continue;
        }
        try {
          const made = await executeAction(action, maps, original);
          succeeded.push(action.key);
          if (made?.pane) maps.keys.set(action.key, made.pane);
          await persistConsumed([action.key]);
        } catch (error) {
          failedKeys.add(action.key);
          failed.push({ key: action.key, error });
          lastError = error;
          api.onError?.(error, action);
        }
      }
      await restoreSavedLocations(original, maps);
      const remaining = keysIn(state).length;
      if (!remaining) {
        promptOpen = false;
        api.onClosePrompt?.();
        startupResolved = true;
        aliases.spaces = {};
        aliases.tabs = {};
        aliases.placeholders = {};
        aliases.topology = null;
        saveAliases();
      }
      const output = { ok: failed.length === 0 && remaining === 0, succeeded, failed, remaining, error: lastError };
      notifyChange({ busy: false, result: output, state });
      return output;
    } catch (error) {
      lastError = error;
      api.onError?.(error);
      const output = { ok: false, succeeded, failed, remaining: keysIn(state).length, error };
      notifyChange({ busy: false, result: output, state });
      return output;
    } finally { busy = false; }
  }

  function orderedPlanActions(snapshot, actions) {
    const byTab = new Map();
    for (const action of actions) {
      const key = `${action.spaceId}\u0000${action.tabId}`;
      if (!byTab.has(key)) byTab.set(key, []);
      byTab.get(key).push(action);
    }
    const ordered = [];
    for (const [key, group] of byTab) {
      const [spaceId, tabId] = key.split("\u0000");
      const tree = topologyTab(snapshot, spaceId, tabId)?.layout;
      ordered.push(...layoutActionOrder(tree, group));
    }
    return ordered;
  }

  async function ignore() {
    if (disposed || busy) return { ok: false, reason: disposed ? "disposed" : "busy" };
    await loadState();
    const all = keysIn(state);
    await persistConsumed(all);
    state = null;
    promptOpen = false;
    startupResolved = true;
    aliases.spaces = {};
    aliases.tabs = {};
    aliases.placeholders = {};
    aliases.topology = null;
    saveAliases();
    api.onClosePrompt?.();
    nextSnapshotAt = now() + interval;
    return { ok: true, ignored: all.length };
  }

  async function setAutoRestore(enabled) {
    setAuto(Boolean(enabled));
    notifyChange({ autoRestore: Boolean(enabled), state });
    return { ok: true, enabled: Boolean(enabled) };
  }

  async function rememberAuto() {
    return setAutoRestore(true);
  }

  function dispose() {
    disposed = true;
    promptOpen = false;
  }

  return {
    start,
    tick,
    restore,
    ignore,
    setAutoRestore,
    rememberAuto,
    dispose,
    get state() { return state; },
    get inventory() { return inventory; },
    get lastError() { return lastError; },
    get busy() { return busy; },
    get started() { return started; },
    get startupResolved() { return startupResolved; },
    get autoRestoreEnabled() { return autoEnabled(); },
  };
}

