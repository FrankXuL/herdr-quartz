// Keep workspace and recovery decisions pure. Node direct callers read the
// single built-in registry source; embedded callers pass the app registry.

export const STATE_VERSION = 1;

const object = (value) => value && typeof value === "object" && !Array.isArray(value) ? value : null;
const text = (value) => typeof value === "string" && value.length ? value : null;
const positiveInt = (value) => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : null;

const registryRows = (registry) => Array.isArray(registry) ? registry : registry && typeof registry === "object" ? Object.values(registry) : [];

let builtinProviders;

/** Node callers can read the single built-in registry source. Sandbox callers pass the app registry. */
function defaultProviderRegistry() {
  if (builtinProviders) return builtinProviders;
  const getBuiltinModule = globalThis.process?.getBuiltinModule;
  if (typeof getBuiltinModule !== "function") return [];
  try {
    const fs = getBuiltinModule("node:fs");
    const { fileURLToPath } = getBuiltinModule("node:url");
    for (const relative of ["../../data/quartz/providers/builtin.json", "../../runtime/providers/builtin.json"]) {
      try {
        const file = fileURLToPath(new URL(relative, import.meta.url));
        const value = JSON.parse(fs.readFileSync(file, "utf8"));
        if (Array.isArray(value)) {
          builtinProviders = value;
          return builtinProviders;
        }
      } catch {}
    }
  } catch {}
  return [];
}

function providerRecords(registry) {
  return registry == null ? defaultProviderRegistry() : registryRows(registry);
}

function registeredProvider(value, registry = null) {
  const normalized = String(value ?? "").toLowerCase();
  if (!normalized) return null;
  return providerRecords(registry).find((provider) => typeof provider?.id === "string"
    && [provider.id, provider.herdrApp].some((name) => typeof name === "string" && name.toLowerCase() === normalized)) ?? null;
}

function providerId(value, registry = null) {
  return registeredProvider(value, registry)?.id ?? null;
}

function normalizedProviderId(value, registry = null) {
  return providerId(value, registry) ?? (/^[a-z][a-z0-9_-]*$/i.test(String(value ?? "")) ? String(value).toLowerCase() : null);
}

function executableName(value) {
  if (Array.isArray(value)) value = value[0];
  if (typeof value !== "string" || !value.trim()) return null;
  const match = /^(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(value.trim());
  const executable = match?.[1] ?? match?.[2] ?? match?.[3];
  return executable?.split(/[\\/]/).at(-1).replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase() ?? null;
}

function providerFromCommand(value, registry) {
  const name = executableName(value);
  if (!name) return null;
  const rows = providerRecords(registry);
  const record = rows.find((provider) => [provider?.id, provider?.command, provider?.resolvedCommand]
    .some((command) => executableName(command) === name));
  return record?.id ?? (name === "pi-coding-agent" && rows.some((provider) => provider.id === "pi") ? "pi" : null);
}

export function providerForTerminal(terminal, registry = null) {
  for (const value of [terminal?.agent, terminal?.status?.app, terminal?.app, terminal?.report?.app, terminal?.provider, terminal?.program?.key]) {
    const provider = providerId(value, registry);
    if (provider) return provider;
  }
  for (const value of [
    typeof terminal?.program === "string" ? terminal.program : null,
    terminal?.program?.command, terminal?.program?.path, terminal?.program?.executable, terminal?.program?.name,
    terminal?.foreground?.command, terminal?.command, terminal?.foreground?.argv?.[0], terminal?.argv?.[0],
  ]) {
    const provider = providerFromCommand(value, registry);
    if (provider) return provider;
  }
  return null;
}

/** Convert a local provider session reference to the raw id its TUI command accepts. Pi uses its session file. */
export function providerSessionId(providerValue, reference, registry = null) {
  const record = registeredProvider(providerValue, registry);
  const provider = record?.id;
  const ref = text(reference);
  if (!provider || !ref) return null;
  const template = Array.isArray(record.tuiResumeArgs) ? record.tuiResumeArgs : [];
  if (template.includes("{ref}")) return ref;
  const leaf = ref.split(/[\\/]/).pop() ?? "";
  if (record.history?.driver === "codex-jsonl") return /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\.jsonl)?$/i.exec(leaf)?.[1]
    ?? (leaf && !leaf.includes(".") ? leaf : null);
  return leaf.replace(/\.(?:db|jsonl)$/i, "") || null;
}

function stateTime(terminal) {
  for (const value of [terminal?.created_ms, terminal?.createdAt, terminal?.created_at]) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return null;
}

function terminalProcess(terminal) {
  if (!terminal?.address) return null;
  const pid = positiveInt(terminal.pid);
  const foregroundPid = positiveInt(terminal.foreground?.pid);
  const createdAt = stateTime(terminal);
  if (!pid && !foregroundPid && createdAt == null) return { terminal: terminal.address };
  return {
    terminal: terminal.address,
    ...(pid ? { pid } : {}),
    ...(foregroundPid ? { foregroundPid } : {}),
    ...(createdAt != null ? { createdAt } : {}),
  };
}

function paneKey(spaceId, tabId, layoutPath, node) {
  return text(node?.content?.props?.restoreKey) ?? text(node?.restoreKey) ?? `${spaceId}/${tabId}:${layoutPath.length ? layoutPath.join(".") : "0"}`;
}

function chatRecord(chat, props, chats, providerRegistry = null) {
  const registry = object(chats?.[chat]);
  if (!registry) return null;
  const provider = normalizedProviderId(registry.provider, providerRegistry);
  const cwd = text(registry.cwd);
  const sessionFile = text(registry.sessionFile);
  const sessionId = text(registry.sessionId);
  const title = text(registry.title) ?? text(registry.sessionName);
  // A registry needs both launch coordinates; an empty layout placeholder is
  // ignored, while an initialized chat survives before it has a session file.
  if (!provider || !cwd) return null;
  return {
    chat,
    ...(provider ? { provider } : {}),
    ...(cwd ? { cwd } : {}),
    ...(sessionFile ? { sessionFile } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(title ? { title } : {}),
  };
}

function argvSession(provider, terminal, providerRegistry = null) {
  const record = registeredProvider(provider, providerRegistry);
  const template = Array.isArray(record?.tuiResumeArgs) ? record.tuiResumeArgs : [];
  const placeholder = template.includes("{ref}") ? "{ref}" : "{id}";
  const marker = template.indexOf(placeholder);
  const prefix = marker > 0 ? template.slice(0, marker) : [];
  const lists = [terminal?.foreground?.argv, terminal?.argv].filter(Array.isArray);
  const readOption = (argv, options) => {
    for (const option of options) {
      const direct = argv.find((value) => typeof value === "string" && value.startsWith(`${option}=`));
      if (direct) return direct.slice(option.length + 1);
      const index = argv.indexOf(option);
      if (index >= 0 && typeof argv[index + 1] === "string") return argv[index + 1];
    }
    return null;
  };
  for (const argv of lists) {
    let session = null;
    const option = [...prefix].reverse().find((value) => value.startsWith("-"));
    if (option) session = readOption(argv, [option]);
    if (!session && prefix.length) {
      const markerIndex = argv.indexOf(prefix.at(-1));
      if (markerIndex >= 0) session = argv.slice(markerIndex + 1).find((value) => typeof value === "string" && value && !value.startsWith("-")) ?? null;
    }
    if (session) return session;
  }
  return null;
}

function sessionForTui(provider, terminal, tuiSessions, providerRegistry = null) {
  const supplied = object(tuiSessions?.[terminal.address]);
  const argvRef = argvSession(provider, terminal, providerRegistry);
  const session = text(supplied?.sessionId) ?? text(supplied?.session) ?? text(supplied?.sessionFile)
    ?? text(terminal.labels?.["herdr-chat.session"]) ?? argvRef;
  if (!session) return {};
  const sessionId = providerSessionId(provider, session, providerRegistry);
  const record = registeredProvider(provider, providerRegistry);
  const sessionFile = text(supplied?.sessionFile)
    ?? (record?.history?.driver === "myflicker-jsonl" && typeof argvRef === "string"
      && (argvRef.startsWith("/") || /^[A-Za-z]:[\\/]/.test(argvRef)) && /\.jsonl$/i.test(argvRef) ? argvRef : null);
  return sessionId ? { sessionId, ...(sessionFile ? { sessionFile } : {}) } : {};
}

function normalizeProcess(value) {
  const process = object(value);
  if (!process) return null;
  const terminal = text(process.terminal);
  if (!terminal) return null;
  const pid = positiveInt(process.pid), foregroundPid = positiveInt(process.foregroundPid);
  const createdAt = typeof process.createdAt === "number" && Number.isFinite(process.createdAt) ? process.createdAt : null;
  return { terminal, ...(pid ? { pid } : {}), ...(foregroundPid ? { foregroundPid } : {}), ...(createdAt != null ? { createdAt } : {}) };
}

function normalizePane(pane, providerRegistry = null) {
  const source = object(pane);
  if (!source || !text(source.key)) return null;
  const kind = source.kind;
  const process = normalizeProcess(source.process);
  const common = { key: source.key, kind, ...(process ? { process } : {}) };
  if (kind === "chat") {
    const chat = text(source.chat);
    if (!chat) return null;
    return {
      ...common, chat,
      ...(normalizedProviderId(source.provider, providerRegistry) ? { provider: normalizedProviderId(source.provider, providerRegistry) } : {}),
      ...(text(source.cwd) ? { cwd: source.cwd } : {}),
      ...(text(source.sessionFile) ? { sessionFile: source.sessionFile } : {}),
      ...(text(source.sessionId) ? { sessionId: source.sessionId } : {}),
      ...(text(source.title) ? { title: source.title } : {}),
      ...(text(source.paneId) ? { paneId: source.paneId } : {}),
      ...(Array.isArray(source.layoutPath) ? { layoutPath: source.layoutPath.filter((x) => Number.isInteger(x) && x >= 0) } : []),
    };
  }
  if (kind === "agent") {
    const agent = normalizedProviderId(source.agent ?? source.provider, providerRegistry);
    const cwd = text(source.cwd);
    if (!agent || !cwd) return null;
    const sessionFile = text(source.sessionFile);
    const sessionId = text(source.sessionId) ?? providerSessionId(agent, sessionFile, providerRegistry);
    return { ...common, agent, cwd, ...(sessionFile ? { sessionFile } : {}), ...(sessionId ? { sessionId } : {}), ...(text(source.title) ? { title: source.title } : {}), ...(text(source.paneId) ? { paneId: source.paneId } : {}), ...(text(source.terminal) ? { terminal: source.terminal } : {}), ...(Array.isArray(source.layoutPath) ? { layoutPath: source.layoutPath.filter((x) => Number.isInteger(x) && x >= 0) } : []) };
  }
  if (kind === "file") {
    const path = text(source.path);
    if (!path) return null;
    return { ...common, path, on: text(source.on), ...(text(source.uid) ? { uid: source.uid } : {}), ...(text(source.paneId) ? { paneId: source.paneId } : {}), ...(Array.isArray(source.layoutPath) ? { layoutPath: source.layoutPath.filter((x) => Number.isInteger(x) && x >= 0) } : []) };
  }
  if (kind === "terminal") {
    const cwd = text(source.cwd);
    if (!cwd) return null;
    const provider = normalizedProviderId(source.provider, providerRegistry);
    return { ...common, cwd, ...(text(source.on) ? { on: source.on } : {}), ...(provider ? { provider } : {}), ...(text(source.sessionFile) ? { sessionFile: source.sessionFile } : {}), ...(text(source.sessionId) ? { sessionId: source.sessionId } : {}), ...(text(source.paneId) ? { paneId: source.paneId } : {}), ...(Array.isArray(source.layoutPath) ? { layoutPath: source.layoutPath.filter((x) => Number.isInteger(x) && x >= 0) } : []) };
  }
  return null;
}

function normalizeLayout(layout, paneKeys) {
  if (!object(layout)) return null;
  const type = text(layout.type) ?? "block";
  if (type === "row" || type === "column") {
    const children = (Array.isArray(layout.children) ? layout.children : []).map((child) => normalizeLayout(child, paneKeys)).filter(Boolean);
    if (!children.length) return null;
    if (children.length === 1) return children[0];
    const preserved = Object.fromEntries(Object.entries(layout).filter(([key]) => !["children", "content", "paneKey", "key"].includes(key)));
    return { ...preserved, type, children };
  }
  if (layout.paneKey && paneKeys.has(layout.paneKey)) return { type: "block", ...(text(layout.id) ? { id: layout.id } : {}), paneKey: layout.paneKey };
  if (layout.content || layout.kind || layout.key || layout.paneKey) {
    const key = text(layout.paneKey) ?? text(layout.key);
    return key && paneKeys.has(key) ? { type: "block", ...(text(layout.id) ? { id: layout.id } : {}), paneKey: key } : null;
  }
  return null;
}

function snapshotPaneForLeaf({ node, spaceId, tabId, path, panes, terminals, chats, tuiSessions, providerRegistry, space, tab }) {
  const content = object(node?.content) ?? {};
  const meta = panes.find((pane) => pane.pane === node?.id || pane.id === node?.id) ?? {};
  const key = paneKey(spaceId, tabId, path, node);
  const termAddress = text(content.terminal) ?? text(meta.terminal);
  const terminal = terminals.find((item) => item.address === termAddress) ?? null;
  const props = object(content.props) ?? object(meta.props) ?? {};
  const on = text(meta.on) ?? text(space.machine);
  if (content.mod === "chat") {
    const chat = text(props.chat);
    const record = chat && chatRecord(chat, props, chats, providerRegistry);
    if (!record) return null;
    const host = terminals.find((item) => item.address === chats?.[chat]?.terminal)
      ?? terminals.find((item) => item.labels?.["herdr-chat.chat"] === chat && !item.labels?.["herdr-chat.tui"]) ?? null;
    return { key, kind: "chat", paneId: text(node?.id), layoutPath: path, ...record, ...(host ? { process: terminalProcess(host) } : {}) };
  }
  if (content.mod === "ide-editor") {
    const pathValue = text(props.path) ?? text(meta.path);
    return pathValue ? { key, kind: "file", paneId: text(node?.id), layoutPath: path, path: pathValue, on: text(props.on) ?? on } : null;
  }
  if (termAddress) {
    if (terminal?.labels?.["herdr-chat.chat"] && !terminal?.labels?.["herdr-chat.tui"]) return null;
    const cwd = text(meta.cwd) ?? text(terminal?.foreground?.cwd) ?? text(terminal?.cwd) ?? text(space.folder);
    if (!cwd) return null;
    const provider = providerForTerminal(terminal, providerRegistry);
    if (provider) {
      const session = sessionForTui(provider, terminal, tuiSessions, providerRegistry);
      return { key, kind: "agent", paneId: text(node?.id), layoutPath: path, agent: provider, cwd, ...session, title: text(meta.title) ?? text(node.content?.title) ?? text(terminal?.title) ?? text(terminal?.name) ?? text(tab?.name) ?? "", terminal: termAddress, ...(terminal ? { process: terminalProcess(terminal) } : {}) };
    }
    return { key, kind: "terminal", paneId: text(node?.id), layoutPath: path, cwd, ...(on ? { on } : {}), ...(terminal ? { process: terminalProcess(terminal) } : {}) };
  }
  return null;
}

function mapLayout(node, spaceId, tabId, path, context, paneList) {
  if (!object(node)) return null;
  const type = text(node.type) ?? "block";
  if (type === "row" || type === "column") {
    const children = (Array.isArray(node.children) ? node.children : []).map((child, index) => mapLayout(child, spaceId, tabId, [...path, index], context, paneList)).filter(Boolean);
    if (!children.length) return null;
    if (children.length === 1) return { layout: children[0].layout, panes: children[0].panes };
    const preserved = Object.fromEntries(Object.entries(node).filter(([key]) => !["children", "content", "paneKey", "key"].includes(key)));
    return { layout: { ...preserved, type, children: children.map((child) => child.layout) }, panes: children.flatMap((child) => child.panes) };
  }
  const pane = snapshotPaneForLeaf({ node, spaceId, tabId, path, ...context });
  if (!pane) return null;
  paneList.push(pane);
  return { layout: { type: "block", ...(text(node.id) ? { id: node.id } : {}), paneKey: pane.key }, panes: [pane] };
}

/** Build the durable v1 snapshot from Herdr spaces, the layout document, and local process records. */
export function createSnapshot({
  spaces = [], activeSpaceId = null, paneTrees = {}, panes = [], terminals = [], chats = {}, tuiSessions = {}, providerRegistry = null, savedAt = Date.now(),
} = {}) {
  const sourceSpaces = Array.isArray(spaces) ? spaces : [];
  const paneList = Array.isArray(panes) ? panes : [];
  const terminalList = Array.isArray(terminals) ? terminals : [];
  const active = activeSpaceId ?? sourceSpaces.find((space) => space?.active)?.id ?? null;
  const resultSpaces = [];
  for (const space of sourceSpaces) {
    if (!text(space?.id)) continue;
    const tabs = [];
    for (const tab of Array.isArray(space.tabs) ? space.tabs : []) {
      if (!text(tab?.id)) continue;
      const rawTree = paneTrees?.[tab.id] ?? tab.layout ?? tab.root ?? null;
      const paneNodes = [];
      const mapped = mapLayout(rawTree, space.id, tab.id, [], { panes: paneList, terminals: terminalList, chats, tuiSessions, providerRegistry, space, tab }, paneNodes);
      const panesForTab = (mapped?.panes ?? paneNodes).map((pane) => normalizePane(pane, providerRegistry)).filter(Boolean);
      const keys = new Set(panesForTab.map((pane) => pane.key));
      const layout = normalizeLayout(mapped?.layout, keys);
      tabs.push({
        id: tab.id,
        name: text(tab.name) ?? "",
        ...(layout ? { layout } : {}),
        panes: panesForTab,
      });
    }
    const usableTabs = tabs.filter((tab) => tab.panes.length);
    resultSpaces.push({
      id: space.id,
      name: text(space.name) ?? "",
      folder: text(space.folder) ?? "",
      active: space.id === active,
      activeTabId: text(space.activeTabId) ?? text(space.tabs?.find((tab) => tab.active)?.id) ?? null,
      machine: text(space.machine),
      tabs: usableTabs,
    });
  }
  return normalizeSnapshot({ v: STATE_VERSION, savedAt, activeSpaceId: active, spaces: resultSpaces }, providerRegistry);
}

/** Normalize and validate a v1 snapshot; unsupported/empty panes are removed. */
export function normalizeSnapshot(value, providerRegistry = null) {
  const source = object(value);
  if (!source || Number(source.v) !== STATE_VERSION || !Array.isArray(source.spaces)) return null;
  const spaces = [];
  for (const entry of source.spaces) {
    if (!text(entry?.id)) continue;
    const tabs = [];
    for (const tab of Array.isArray(entry.tabs) ? entry.tabs : []) {
      if (!text(tab?.id)) continue;
      const panes = (Array.isArray(tab.panes) ? tab.panes : []).map((pane) => normalizePane(pane, providerRegistry)).filter(Boolean);
      if (!panes.length) continue;
      const keys = new Set(panes.map((pane) => pane.key));
      const layout = normalizeLayout(tab.layout, keys);
      tabs.push({ id: tab.id, name: text(tab.name) ?? "", ...(layout ? { layout } : {}), panes });
    }
    if (!tabs.length) continue;
    spaces.push({
      id: entry.id, name: text(entry.name) ?? "", folder: text(entry.folder) ?? "",
      active: Boolean(entry.active), activeTabId: text(entry.activeTabId) ?? null, tabs,
      machine: text(entry.machine),
    });
  }
  const activeSpaceId = text(source.activeSpaceId) && spaces.some((space) => space.id === source.activeSpaceId) ? source.activeSpaceId : spaces.find((space) => space.active)?.id ?? spaces[0]?.id ?? null;
  return {
    v: STATE_VERSION,
    savedAt: typeof source.savedAt === "number" && Number.isFinite(source.savedAt) ? source.savedAt : 0,
    activeSpaceId,
    spaces: spaces.map((space) => ({ ...space, active: space.id === activeSpaceId })),
  };
}

function flattenPanes(snapshot) {
  const out = [];
  for (const space of snapshot.spaces) for (const tab of space.tabs) for (const pane of tab.panes) {
    out.push({ spaceId: space.id, spaceName: space.name, folder: space.folder, machine: space.machine, activeSpaceId: snapshot.activeSpaceId, tabId: tab.id, tabName: tab.name, activeTabId: space.activeTabId, pane });
  }
  return out;
}

function processStillLive(saved, current, kind) {
  if (!saved?.terminal) return null;
  if (!current) return false;
  if (current.state !== "live") return current.state == null ? null : false;
  const currentPid = positiveInt(current.pid);
  const currentForegroundPid = positiveInt(current.foreground?.pid);
  const currentCreatedAt = stateTime(current);
  const sameTerminalInstance = saved.createdAt != null && currentCreatedAt != null && saved.createdAt === currentCreatedAt;
  if (saved.createdAt != null && currentCreatedAt != null && saved.createdAt !== currentCreatedAt) return false;
  if (kind === "agent" && saved.foregroundPid && currentForegroundPid === saved.foregroundPid) {
    return sameTerminalInstance ? true : null;
  }
  if (!saved.pid || !currentPid) return null;
  if (saved.pid !== currentPid) return false;
  return sameTerminalInstance ? true : null;
}

function savedProcessState(pane, liveTerminals) {
  const saved = pane.process;
  if (!saved?.terminal) return false;
  const exact = liveTerminals.find((terminal) => terminal?.address === saved.terminal) ?? null;
  return exact ? processStillLive(saved, exact, pane.kind) : false;
}

function restorable(pane, folder) {
  if (pane.kind === "chat") return Boolean(pane.chat && (pane.provider || pane.sessionFile || pane.sessionId) && (pane.cwd || folder));
  if (pane.kind === "agent" || pane.kind === "terminal") return Boolean(pane.cwd || folder);
  if (pane.kind === "file") return Boolean(pane.path);
  return false;
}

function currentPaneRecords(currentSpaces) {
  const byScopeAndId = new Map(), restoreKeys = new Set();
  let anonymousId = 0;
  const visit = (value, spaceId, tabId) => {
    if (!object(value) || value.hidden) return;
    if (text(value.pane) || text(value.paneId) || value.content) {
      const paneId = paneIdentity(value) ?? `anonymous-${anonymousId++}`;
      const key = `${spaceId ?? ""}\u0000${tabId ?? ""}\u0000${paneId}`;
      const previous = byScopeAndId.get(key) ?? {};
      byScopeAndId.set(key, { ...previous, ...value, spaceId, tabId: text(value.tab) ?? text(value.tabId) ?? tabId });
    }
    if (Array.isArray(value.panes)) for (const pane of value.panes) visit(pane, spaceId, text(pane?.tab) ?? text(pane?.tabId) ?? tabId);
    if (Array.isArray(value.tabs)) for (const tab of value.tabs) visit(tab, spaceId, text(tab?.id) ?? tabId);
    if (Array.isArray(value.children)) for (const child of value.children) visit(child, spaceId, tabId);
    if (object(value.layout)) visit(value.layout, spaceId, tabId);
  };
  for (const space of Array.isArray(currentSpaces) ? currentSpaces : []) {
    for (const key of Array.isArray(space?.restoreKeys) ? space.restoreKeys : []) if (typeof key === "string") restoreKeys.add(key);
    for (const tab of Array.isArray(space?.tabs) ? space.tabs : []) visit(tab, text(space?.id), text(tab?.id));
  }
  return { panes: [...byScopeAndId.values()], restoreKeys };
}

function paneIdentity(pane) {
  return text(pane?.pane) ?? text(pane?.paneId) ?? text(pane?.id) ?? text(pane?.content?.id) ?? null;
}

function paneTarget(pane) {
  if (!pane) return null;
  return {
    ...pane,
    pane: paneIdentity(pane),
    ...(pane.terminal || pane.content?.terminal ? { terminal: pane.terminal ?? pane.content.terminal } : {}),
    ...(pane.mod || pane.content?.mod ? { mod: pane.mod ?? pane.content.mod } : {}),
    ...(pane.props || pane.content?.props ? { props: pane.props ?? pane.content.props } : {}),
  };
}

function currentRestoreKey(pane) {
  return text(pane?.restoreKey) ?? text(pane?.props?.restoreKey) ?? text(pane?.content?.props?.restoreKey);
}

function currentTerminalAddress(pane) {
  return text(pane?.terminal) ?? text(pane?.content?.terminal);
}

function currentMod(pane) {
  return text(pane?.mod) ?? text(pane?.content?.mod);
}

function currentProps(pane) {
  return object(pane?.props) ?? object(pane?.content?.props) ?? {};
}

function matchesPaneIdentity(pane, targetPane) {
  const mod = currentMod(pane);
  const props = currentProps(pane);
  if (targetPane.kind === "chat") return mod === "chat" && props.chat === targetPane.chat;
  if (targetPane.kind === "file") return mod === "ide-editor" && props.path === targetPane.path && (props.on ?? null) === (targetPane.on ?? null);
  if (targetPane.kind === "agent" || targetPane.kind === "terminal") {
    if (mod) return false;
    const expectedAddress = text(targetPane.terminal) ?? text(targetPane.process?.terminal);
    return Boolean(expectedAddress && currentTerminalAddress(pane) === expectedAddress);
  }
  return false;
}

function samePaneScope(pane, target) {
  return pane.spaceId === target.spaceId && pane.tabId === target.tabId;
}

function currentPaneFor(target, current, claimed = null) {
  const explicitlyRestored = current.panes.find((pane) => !claimed?.has(pane) && currentRestoreKey(pane) === target.pane.key);
  if (explicitlyRestored) return explicitlyRestored;
  const available = current.panes.filter((pane) => !claimed?.has(pane) && matchesPaneIdentity(pane, target.pane));
  const scoped = available.filter((pane) => samePaneScope(pane, target));
  const exact = target.pane.paneId ? scoped.find((pane) => paneIdentity(pane) === target.pane.paneId) : null;
  if (exact) return exact;
  const scopedSemantic = scoped[0];
  if (scopedSemantic) return scopedSemantic;
  // Chat IDs identify a single live conversation even if its pane moved tabs.
  return target.pane.kind === "chat" ? available[0] ?? null : null;
}

function splitDirection(layout, key, parentType = null) {
  if (!layout) return null;
  if (layout.paneKey === key) return parentType === "column" ? "down" : "right";
  for (const child of layout.children ?? []) {
    const found = splitDirection(child, key, layout.type);
    if (found) return found;
  }
  return null;
}

/**
 * Recovery only starts when every recorded terminal process is definitely gone.
 * `currentSpaces[].restoreKeys` lets callers reconcile actions completed just
 * before a crash; `consumeRecoveryPlan` gives normal partial retries the same key.
 */
export function detectRecoveryPlan(snapshotValue, currentSpaces = [], liveTerminals = [], providerRegistry = null) {
  const snapshot = normalizeSnapshot(snapshotValue, providerRegistry);
  if (!snapshot) return { eligible: false, reason: "invalid-snapshot", actions: [], skipped: [] };
  if (!Array.isArray(liveTerminals)) return { eligible: false, reason: "terminal-state-unknown", actions: [], skipped: [] };
  const existingSpaces = Array.isArray(currentSpaces) ? currentSpaces : [];
  const processes = flattenPanes(snapshot).filter(({ pane }) => pane.process?.terminal);
  for (const { pane } of processes) {
    const alive = savedProcessState(pane, liveTerminals);
    if (alive === true) return { eligible: false, reason: "process-live", terminal: pane.process.terminal, actions: [], skipped: [] };
    if (alive == null) return { eligible: false, reason: "terminal-state-unknown", terminal: pane.process.terminal, actions: [], skipped: [] };
  }
  const current = currentPaneRecords(existingSpaces);
  const actions = [], skipped = [], consumeKeys = [];
  const targets = flattenPanes(snapshot);
  const claimedCurrentPanes = new Set();
  const currentByTarget = new Map();
  const restoreSpaces = snapshot.spaces.filter((space) => !existingSpaces.some((currentSpace) => currentSpace?.id === space.id)).map((space) => ({
    id: space.id, name: space.name, folder: space.folder, machine: space.machine, active: space.active, activeTabId: space.activeTabId,
  }));
  for (const target of targets) {
    if (!restorable(target.pane, target.folder)) { skipped.push({ key: target.pane.key, reason: "unrecoverable" }); continue; }
    const rawTargetPane = currentPaneFor(target, current, claimedCurrentPanes);
    if (rawTargetPane) {
      claimedCurrentPanes.add(rawTargetPane);
      currentByTarget.set(target, rawTargetPane);
    }
    const targetPane = paneTarget(rawTargetPane);
    if (current.restoreKeys.has(target.pane.key)) { skipped.push({ key: target.pane.key, reason: "already-restored" }); consumeKeys.push(target.pane.key); continue; }
    if (targetPane && target.pane.kind !== "agent") { skipped.push({ key: target.pane.key, reason: "already-present" }); consumeKeys.push(target.pane.key); continue; }
    if (targetPane && target.pane.kind === "agent" && !target.pane.sessionId) { skipped.push({ key: target.pane.key, reason: "shell-present" }); consumeKeys.push(target.pane.key); continue; }
    const pane = !target.pane.cwd && (target.pane.kind === "agent" || target.pane.kind === "terminal") ? { ...target.pane, cwd: target.folder } : target.pane;
    const tab = snapshot.spaces.find((space) => space.id === target.spaceId)?.tabs.find((entry) => entry.id === target.tabId);
    const direction = (tab ? splitDirection(tab.layout, target.pane.key) : null) ?? "right";
    const tabTargets = targets.filter((entry) => entry.spaceId === target.spaceId && entry.tabId === target.tabId);
    const order = tabTargets.findIndex((entry) => entry.pane.key === target.pane.key);
    const anchorKey = order > 0 ? tabTargets[order - 1].pane.key : null;
    const previousTarget = order > 0 ? tabTargets[order - 1] : null;
    const anchorPane = previousTarget ? currentByTarget.get(previousTarget) ?? null : null;
    actions.push({
      key: pane.key,
      spaceId: target.spaceId,
      spaceName: target.spaceName,
      folder: target.folder,
      machine: target.machine,
      tabId: target.tabId,
      tabName: target.tabName,
      activeSpaceId: target.activeSpaceId,
      activeTabId: target.activeTabId,
      order,
      totalInTab: tabTargets.length,
      anchorKey,
      pane,
      paneId: target.pane.paneId ?? null,
      terminal: target.pane.process?.terminal ?? target.pane.terminal ?? null,
      layoutPath: target.pane.layoutPath ?? [],
      splitDirection: direction,
      targetPane: targetPane ?? null,
      anchorPane: paneTarget(anchorPane),
      command: restoreCommand(pane, { spaceId: target.spaceId, name: target.tabName || target.spaceName || target.pane.kind, targetPaneId: targetPane && target.pane.kind === "agent" ? paneIdentity(targetPane) : null, splitDirection: direction, providerRegistry }),
    });
  }
  return actions.length
    ? { eligible: true, reason: null, snapshotSavedAt: snapshot.savedAt, activeSpaceId: snapshot.activeSpaceId, restoreSpaces, actions, skipped, consumeKeys }
    : { eligible: false, reason: skipped.some((item) => item.reason === "already-restored") ? "already-restored" : "nothing-recoverable", actions: [], skipped, consumeKeys };
}

function stableUid(key) {
  let hash = 5381;
  for (let i = 0; i < key.length; i++) hash = (hash * 33 + key.charCodeAt(i)) >>> 0;
  return `restore-${hash.toString(36)}`;
}

function idFromRef(provider, ref, providerRegistry = null) {
  return providerSessionId(provider, ref, providerRegistry);
}

/** Return a provider's resume argv as separate arguments, or null if no ref is known. */
export function providerResumeArgv(providerValue, sessionRef, { command, args = [], tui = [], providerRegistry = null, env = null } = {}) {
  const registry = providerRegistry ?? defaultProviderRegistry();
  const provider = providerId(providerValue, registry);
  const ref = text(sessionRef);
  if (!provider || !ref) return null;
  const record = registeredProvider(provider, registry);
  if (!record) return null;
  const envCommand = typeof record?.commandEnv === "string"
    ? env?.[record.commandEnv] ?? globalThis.process?.env?.[record.commandEnv]
    : null;
  const program = text(command) ?? text(envCommand) ?? text(record?.resolvedCommand) ?? text(record?.command) ?? provider;
  const extra = Array.isArray(args) ? args.filter((arg) => typeof arg === "string") : [];
  const template = Array.isArray(record?.tuiResumeArgs) ? record.tuiResumeArgs : null;
  if (!Array.isArray(template) || !template.length) return null;
  const id = idFromRef(provider, ref, registry) ?? ref;
  const extraArgs = template.includes("resume") ? extra : [];
  const resumeArgs = template.map((part) => String(part).replaceAll("{ref}", ref).replaceAll("{id}", id));
  const argv = [program, ...extraArgs, ...resumeArgs];
  if (Array.isArray(tui) && tui.every((part) => typeof part === "string") && tui.length) return [...tui, ...argv.slice(1)];
  return argv;
}

/** Build safe Herdr action args for history and workspace recovery. */
export function restoreCommand(paneValue, { spaceId = null, name = null, command = null, args = [], tui = [], targetPaneId = null, splitDirection: direction = "right", chat = null, providerRegistry = null, env = null } = {}) {
  const source = object(paneValue);
  if (!source) return null;
  const key = text(source.key) ?? `${source.kind ?? "pane"}:${source.agent ?? source.provider ?? ""}:${source.sessionId ?? source.sessionFile ?? source.path ?? source.cwd ?? ""}`;
  const paneChat = text(source.chat) ?? text(chat) ?? `c-${stableUid(key).slice("restore-".length)}`;
  const pane = normalizePane({ ...source, key, ...(source.kind === "chat" ? { chat: paneChat } : {}) }, providerRegistry);
  if (!pane) return null;
  const tabName = text(name) ?? pane.title ?? (pane.kind === "file" ? pane.path.split(/[\\/]/).pop() : pane.kind === "chat" ? pane.title ?? pane.chat : pane.agent ?? pane.provider ?? pane.kind);
  const common = { name: tabName, ...(text(spaceId) ? { space: spaceId } : {}) };
  if (pane.kind === "chat") {
    const session = pane.sessionFile ?? pane.sessionId;
    return {
      kind: "tab.new",
      key: pane.key,
      args: { ...common, mod: "chat", props: { chat: pane.chat, ...(pane.provider ? { provider: pane.provider } : {}), ...(pane.cwd ? { cwd: pane.cwd } : {}), ...(session ? { session } : {}), restoreKey: pane.key } },
    };
  }
  if (pane.kind === "file") {
    const uid = stableUid(pane.key);
    return {
      kind: "tab.new",
      key: pane.key,
      args: { ...common, mod: "ide-editor", props: { uid, space: spaceId, kind: "file", path: pane.path, on: pane.on ?? null, restoreKey: pane.key } },
    };
  }
  const cwd = pane.cwd;
  const provider = pane.agent ?? pane.provider;
  const record = registeredProvider(provider, providerRegistry);
  const sessionTemplate = Array.isArray(record?.tuiResumeArgs) ? record.tuiResumeArgs : [];
  const usesFileReference = sessionTemplate.includes("{ref}");
  const sessionRef = pane.kind === "agent" && !usesFileReference
    ? pane.sessionId ?? pane.sessionFile
    : pane.sessionFile ?? pane.sessionId;
  const argv = provider && sessionRef ? providerResumeArgv(provider, sessionRef, { command, args, tui, providerRegistry, env }) : null;
  if (targetPaneId && pane.kind === "agent" && argv) {
    return { kind: "pane.split", key: pane.key, args: { pane: targetPaneId, direction, argv } };
  }
  return {
    kind: "tab.new",
    key: pane.key,
    args: { ...common, ...(cwd ? { folder: cwd } : {}), ...(argv ? { argv } : {}) },
  };
}

function pruneLayout(layout, removed) {
  if (!layout) return null;
  if (layout.paneKey) return removed.has(layout.paneKey) ? null : layout;
  const children = (layout.children ?? []).map((child) => pruneLayout(child, removed)).filter(Boolean);
  if (!children.length) return null;
  if (children.length === 1) return children[0];
  return { ...layout, children };
}

/** Remove only successfully restored pane keys. Repeating the same consumption is a no-op. */
export function consumeRecoveryPlan(snapshotValue, planOrKeys, consumedKeys = null) {
  const snapshot = normalizeSnapshot(snapshotValue);
  if (!snapshot) return null;
  const keys = consumedKeys ?? (Array.isArray(planOrKeys) ? planOrKeys : planOrKeys?.actions?.map((action) => action.key)) ?? [];
  const removed = new Set((Array.isArray(keys) ? keys : [keys]).filter((key) => typeof key === "string"));
  if (!removed.size) return snapshot;
  const spaces = [];
  for (const space of snapshot.spaces) {
    const tabs = [];
    for (const tab of space.tabs) {
      const panes = tab.panes.filter((pane) => !removed.has(pane.key));
      if (!panes.length) continue;
      const layout = pruneLayout(tab.layout, removed);
      tabs.push({ ...tab, ...(layout ? { layout } : {}), panes });
    }
    if (tabs.length) spaces.push({ ...space, tabs });
  }
  const activeSpaceId = spaces.some((space) => space.id === snapshot.activeSpaceId) ? snapshot.activeSpaceId : spaces.find((space) => space.active)?.id ?? spaces[0]?.id ?? null;
  return {
    ...snapshot,
    activeSpaceId,
    spaces: spaces.map((space) => ({ ...space, active: space.id === activeSpaceId })),
  };
}
