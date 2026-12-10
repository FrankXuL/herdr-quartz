import assert from "node:assert/strict";
import { execFile as nodeExecFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  myflickerProjectDir,
  myflickerProjectDirs,
  myflickerProjectSlug,
  myflickerProjectsRoots,
} from "../runtime/providers/history-paths.mjs";
import { listSessions, previewSession } from "../mods/wb-history/history-cli.mjs";

const execFile = promisify(nodeExecFile);
const uuid = "11111111-2222-3333-4444-555555555555";
const failAgy = async () => ({ code: 1, stdout: "", stderr: "agy unavailable in fixture" });
const line = (value) => JSON.stringify(value);

async function mkdirFor(file) {
  await mkdir(dirname(file), { recursive: true });
}

test("MyFlicker path helpers canonicalize cwd aliases and return alternate app-local roots", async () => {
  const home = await mkdtemp(join(tmpdir(), "wb-history-paths-"));
  try {
    const cwd = join(home, "workspace with spaces");
    const alias = join(home, "workspace-alias");
    await mkdir(cwd);
    await symlink(cwd, alias);
    const canonical = await realpath(cwd);
    const options = {
      home,
      rootDir: ".myflicker/projects",
      alternateRootDirs: [".codeflicker/projects", ".myflicker/projects"],
    };
    const roots = [
      join(home, ".myflicker", "projects"),
      join(home, ".codeflicker", "projects"),
    ];

    assert.equal(myflickerProjectSlug(alias), myflickerProjectSlug(canonical));
    assert.deepEqual(myflickerProjectsRoots(options), roots, "duplicate root entries collapse while preserving primary-first order");
    assert.deepEqual(myflickerProjectDirs(alias, options), roots.map((root) => join(root, myflickerProjectSlug(canonical))));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("MyFlicker history finds cwd-scoped JSONL sessions, ignores lock files, and previews turns", async () => {
  const home = await mkdtemp(join(tmpdir(), "wb-history-myflicker-"));
  try {
    const cwd = join(home, "project with spaces");
    const otherCwd = join(home, "other-project");
    await Promise.all([mkdir(cwd), mkdir(otherCwd)]);
    const normalizedCwd = await realpath(cwd);
    const normalizedOtherCwd = await realpath(otherCwd);
    const options = { home, rootDir: ".myflicker/projects", configHome: null };
    const project = myflickerProjectDir(normalizedCwd, options);
    const otherProject = myflickerProjectDir(normalizedOtherCwd, options);
    const ref = join(project, `${uuid}.jsonl`);
    const lockedOtherRef = join(project, "33333333-2222-3333-4444-555555555555.jsonl");
    const otherRef = join(otherProject, "22222222-2222-3333-4444-555555555555.jsonl");
    await Promise.all([mkdirFor(ref), mkdirFor(lockedOtherRef), mkdirFor(otherRef)]);
    await writeFile(ref, [
      line({ type: "config", config: { version: 1 } }),
      line({ type: "message", sessionId: uuid, role: "user", text: "Find MyFlicker history", content: [{ type: "text", text: "Find MyFlicker history" }], timestamp: "2026-12-09T10:00:00.000Z" }),
      line({ type: "message", sessionId: uuid, role: "assistant", text: "The session matches this workspace.", content: [{ type: "text", text: "The session matches this workspace." }], timestamp: "2026-12-09T10:00:01.000Z" }),
      line({ type: "custom-title", meta: { generatedTitle: "Generated MyFlicker title" }, timestamp: "2026-12-09T10:00:02.000Z" }),
      line({ type: "snapshot", sessionId: uuid, timestamp: "2026-12-09T10:00:02.000Z" }),
      "",
    ].join("\n"));
    await writeFile(lockedOtherRef, [
      line({ type: "message", sessionId: "33333333-2222-3333-4444-555555555555", role: "user", text: "Lock points to another cwd" }),
      "",
    ].join("\n"));
    await writeFile(otherRef, [
      line({ type: "message", sessionId: "22222222-2222-3333-4444-555555555555", role: "user", text: "Other workspace", timestamp: "2026-12-09T11:00:00.000Z" }),
      "",
    ].join("\n"));
    await writeFile(`${ref}.lock`, JSON.stringify({ cwd: normalizedCwd, sessionId: uuid }));
    await writeFile(join(project, `${uuid}.lock`), JSON.stringify({ cwd: normalizedCwd, sessionId: uuid }));
    await writeFile(join(project, "33333333-2222-3333-4444-555555555555.lock"), JSON.stringify({ cwd: normalizedOtherCwd, sessionId: "33333333-2222-3333-4444-555555555555" }));

    const sessions = await listSessions({ cwd, provider: "myflicker", home, env: { TAKUMI_CONFIG_HOME: null }, runCommand: failAgy });
    assert.equal(sessions.length, 1);
    assert.deepEqual(sessions[0], {
      id: uuid,
      provider: "myflicker",
      cwd: normalizedCwd,
      title: "Generated MyFlicker title",
      firstMessage: "Find MyFlicker history",
      updatedAt: (await stat(ref)).mtimeMs,
      messageCount: 2,
      sessionRef: ref,
    });

    const preview = await previewSession({ provider: "myflicker", ref, turns: 8, home });
    assert.deepEqual(preview, {
      provider: "myflicker",
      ref,
      turns: [
        { role: "user", text: "Find MyFlicker history" },
        { role: "assistant", text: "The session matches this workspace." },
      ],
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("MyFlicker CLI scans the built-in alternate root and prefers primary duplicates", async () => {
  const home = await mkdtemp(join(tmpdir(), "wb-history-myflicker-alternates-"));
  try {
    const cwd = join(home, "project with spaces");
    const alias = join(home, "project-alias");
    await mkdir(cwd);
    await symlink(cwd, alias);
    const normalizedCwd = await realpath(cwd);
    const slug = myflickerProjectSlug(normalizedCwd);
    const primaryRoot = join(home, ".myflicker", "projects");
    const alternateRoot = join(home, ".codeflicker", "projects");
    const primaryRef = join(primaryRoot, slug, "duplicate-session-id.jsonl");
    const alternateDuplicateRef = join(alternateRoot, slug, "duplicate-session-id.jsonl");
    const alternateOnlyRef = join(alternateRoot, slug, "alternate-only-session-id.jsonl");
    await Promise.all([mkdirFor(primaryRef), mkdirFor(alternateDuplicateRef), mkdirFor(alternateOnlyRef)]);
    await writeFile(primaryRef, [
      line({ type: "message", cwd: normalizedCwd, role: "user", text: "Primary duplicate" }),
      line({ type: "custom-title", meta: { generatedTitle: "Primary title" } }),
      "",
    ].join("\n"));
    await writeFile(alternateDuplicateRef, [
      line({ type: "message", cwd: normalizedCwd, role: "user", text: "Alternate duplicate" }),
      line({ type: "custom-title", meta: { generatedTitle: "Alternate title" } }),
      "",
    ].join("\n"));
    await writeFile(alternateOnlyRef, [
      line({ type: "message", cwd: normalizedCwd, role: "user", text: "Alternate-only session" }),
      "",
    ].join("\n"));

    const env = { ...process.env, HOME: home };
    delete env.TAKUMI_CONFIG_HOME;
    const sessions = await listSessions({
      cwd: alias,
      provider: "myflicker",
      home,
      env,
      runCommand: failAgy,
    });
    const byId = new Map(sessions.map((session) => [session.id, session]));
    assert.equal(sessions.length, 2, "one duplicate row is returned alongside the alternate-only session");
    assert.equal(byId.get("duplicate-session-id").title, "Primary title");
    assert.equal(byId.get("duplicate-session-id").sessionRef, primaryRef, "Chat receives the primary absolute transcript path");
    assert.equal(byId.get("alternate-only-session-id").sessionRef, alternateOnlyRef);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a MyFlicker root override does not scan default or alternate roots", async () => {
  const home = await mkdtemp(join(tmpdir(), "wb-history-myflicker-custom-root-"));
  try {
    const appHome = join(home, "app-home");
    const cwd = join(home, "custom project");
    await mkdir(cwd);
    await mkdir(join(appHome, "data", "quartz"), { recursive: true });
    const normalizedCwd = await realpath(cwd);
    const slug = myflickerProjectSlug(normalizedCwd);
    const roots = [
      join(home, "custom-history", "projects"),
      join(home, ".myflicker", "projects"),
      join(home, ".codeflicker", "projects"),
    ];
    const refs = roots.map((root, index) => join(root, slug, `session-${index}.jsonl`));
    await Promise.all(refs.map(mkdirFor));
    await Promise.all(refs.map((ref, index) => writeFile(ref, [
      line({ type: "message", cwd: normalizedCwd, role: "user", text: `Session ${index}` }),
      "",
    ].join("\n"))));
    await writeFile(join(appHome, "data", "quartz", "providers.json"), JSON.stringify({ providers: [{
      id: "myflicker",
      label: "MyFlicker",
      command: "custom-agent",
      transport: "acp",
      acpArgs: [],
      history: { driver: "myflicker-jsonl", rootDir: roots[0], envRoot: "" },
      tuiResumeArgs: ["-r", "{id}"],
    }] }));

    const env = { ...process.env, HOME: home };
    delete env.TAKUMI_CONFIG_HOME;
    const result = await execFile(process.execPath, [
      new URL("../mods/wb-history/history-cli.mjs", import.meta.url).pathname,
      "list", "--cwd", cwd, "--provider", "myflicker", "--app-home", appHome,
    ], { env });
    const sessions = JSON.parse(result.stdout);
    assert.deepEqual(sessions.map((session) => session.sessionRef), [refs[0]]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Pi history reads session JSONL, filters by cwd, and previews user and assistant turns", async () => {
  const home = await mkdtemp(join(tmpdir(), "wb-history-pi-"));
  try {
    const cwd = join(home, "pi-project");
    const otherCwd = join(home, "other-project");
    await Promise.all([mkdir(cwd), mkdir(otherCwd)]);
    const normalizedCwd = await realpath(cwd);
    const normalizedOtherCwd = await realpath(otherCwd);
    const root = join(home, ".pi", "agent", "sessions");
    const ref = join(root, "--encoded-pi-project--", "2026-12-09T10-00-00-pi-session-id.jsonl");
    const otherRef = join(root, "--encoded-other-project--", "other-session-id.jsonl");
    await Promise.all([mkdirFor(ref), mkdirFor(otherRef)]);
    await writeFile(ref, [
      line({ type: "session", version: 3, id: "pi-session-id", cwd: normalizedCwd, timestamp: "2026-12-09T10:00:00.000Z" }),
      line({ type: "message", id: "u1", parentId: null, cwd: normalizedCwd, timestamp: "2026-12-09T10:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "Find Pi history" }] } }),
      line({ type: "message", id: "a1", parentId: "u1", cwd: normalizedCwd, timestamp: "2026-12-09T10:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "The Pi session matches this workspace." }] } }),
      line({ type: "message", id: "s1", parentId: "a1", cwd: normalizedCwd, timestamp: "2026-12-09T10:00:03.000Z", message: { role: "system", content: [{ type: "text", text: "Ignore system rows." }] } }),
      "",
    ].join("\n"));
    await writeFile(otherRef, [
      line({ type: "session", version: 3, id: "other-session-id", cwd: normalizedOtherCwd }),
      line({ type: "message", id: "u2", parentId: null, cwd: normalizedOtherCwd, message: { role: "user", content: [{ type: "text", text: "Other Pi workspace" }] } }),
      "",
    ].join("\n"));
    await writeFile(`${ref}.lock`, JSON.stringify({ cwd: normalizedCwd }));

    const sessions = await listSessions({ cwd, provider: "pi", home, runCommand: failAgy });
    assert.equal(sessions.length, 1);
    assert.deepEqual(sessions[0], {
      id: "pi-session-id",
      provider: "pi",
      cwd: normalizedCwd,
      title: "Find Pi history",
      firstMessage: "Find Pi history",
      updatedAt: (await stat(ref)).mtimeMs,
      messageCount: 2,
      sessionRef: ref,
    });

    const preview = await previewSession({ provider: "pi", ref, turns: 8, home });
    assert.deepEqual(preview, {
      provider: "pi",
      ref,
      turns: [
        { role: "user", text: "Find Pi history" },
        { role: "assistant", text: "The Pi session matches this workspace." },
      ],
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("CLI can include Registry-driven history filters without changing its legacy array output", async () => {
  const home = await mkdtemp(join(tmpdir(), "wb-history-registry-"));
  try {
    const cwd = join(home, "project");
    const appHome = join(home, "app-home");
    const normalizedCwd = await mkdir(cwd).then(() => realpath(cwd));
    const customRoot = join(home, "custom-history-root");
    const customRef = join(customRoot, "--custom-project--", "custom-file-stem.jsonl");
    await Promise.all([mkdir(join(appHome, "data", "quartz"), { recursive: true }), mkdirFor(customRef)]);
    await writeFile(customRef, [
      line({ type: "session", version: 3, id: "custom-session-id", cwd: normalizedCwd }),
      line({ type: "message", id: "custom-user", cwd: normalizedCwd, message: { role: "user", content: [{ type: "text", text: "Custom root history" }] } }),
      "",
    ].join("\n"));
    const providersFile = join(appHome, "data", "quartz", "providers.json");
    await writeFile(providersFile, JSON.stringify({ providers: [{
      id: "custom-history",
      label: "Custom History",
      command: "custom-agent",
      transport: "acp",
      acpArgs: [],
      icon: "missing-provider-icon",
      tint: true,
      history: { driver: "pi-jsonl", rootDir: customRoot, envRoot: "" },
      tuiResumeArgs: ["--session", "{ref}"],
    }] }));

    const script = new URL("../mods/wb-history/history-cli.mjs", import.meta.url).pathname;
    const result = await execFile(process.execPath, [
      script, "list", "--cwd", cwd, "--app-home", appHome, "--include-providers",
    ], { env: { ...process.env, HOME: home } });
    const payload = JSON.parse(result.stdout);
    assert.ok(Array.isArray(payload.sessions));
    assert.ok(Array.isArray(payload.providers));
    assert.deepEqual(payload.providers.map((item) => item.id), ["pi", "claude", "codex", "agy", "myflicker", "custom-history"]);
    assert.deepEqual(payload.sessions.filter((item) => item.provider === "custom-history").map((item) => item.sessionRef), [customRef]);
    assert.deepEqual(payload.providers.at(-1), {
      id: "custom-history",
      label: "Custom History",
      icon: null,
      tint: true,
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

const panelSource = await readFile(new URL("../mods/wb-history/main.js", import.meta.url), "utf8");
const stateCliPath = fileURLToPath(new URL("../mods/wb-session-restore/state-cli.mjs", import.meta.url));

function makeBuilder(events) {
  let id = null;
  let builder;
  builder = new Proxy({}, {
    get(_target, method) {
      if (method === "id") return (value) => { id = value; return builder; };
      if (method === "on_click") return (callback) => { if (id) events.set(id, callback); return builder; };
      if (method === "when") return (condition, render) => { if (condition) render(builder); return builder; };
      if (method === "child" || method === "children") return () => builder;
      return () => builder;
    },
  });
  return builder;
}

function loadPanel(api) {
  const source = panelSource
    .replace(/^import [^\n]+\n/gm, "")
    .replace("export default class History extends View", "class History extends View");
  const names = ["View", "div", "image", "svg", "h_flex", "v_flex", "InputState", "Input", "ScrollHandle",
    "appHome", "exec", "nextCommand", "notify", "readTextFile", "run", "shared", "spaces", "theme", "checking"];
  return new Function(...names, `${source}\nreturn { History };`)(...names.map((name) => api[name]));
}

function inputState() {
  return {
    on() {},
    value() { return ""; },
  };
}

const piSession = {
  id: "pi-session-id",
  provider: "pi",
  cwd: "/repo",
  title: "Pi history",
  sessionRef: "/test-home/.pi/agent/sessions/repo/pi-file-session.jsonl",
};

const myflickerSession = {
  id: "myflicker-session-id",
  provider: "myflicker",
  cwd: "/repo",
  title: "MyFlicker history",
  sessionRef: "/test-home/.myflicker/projects/repo/myflicker-session-id.jsonl",
};

const providerChoices = [
  { id: "pi", label: "Pi", icon: "pi", tint: true },
  { id: "myflicker", label: "MyFlicker", icon: "myflicker", tint: true },
  { id: "future-provider", label: "Future Provider", icon: null, tint: false },
];

function makeHarness(sessions = [piSession, myflickerSession], options = {}) {
  const tasks = [];
  const events = new Map();
  const execCalls = [];
  const runCalls = [];
  const notifications = [];
  const appHome = options.appHome ?? "/isolated-herdr-home";
  const installedCommands = options.installedCommands ?? { pi: "/test/bin/pi", myflicker: "/test/bin/myflicker" };
  const settings = options.settings ?? {};
  const providerMetadata = options.providerMetadata ?? true;
  const stateEnv = options.stateEnv ?? {};
  const cx = {
    spawn(task) { tasks.push(task); },
    timer: { every() {} },
    notify() {},
    stop_propagation() {},
  };
  const ui = () => makeBuilder(events);
  const api = {
    View: class View {},
    div: ui,
    image: ui,
    svg: ui,
    h_flex: ui,
    v_flex: ui,
    InputState: { new: inputState },
    Input: { new: ui },
    ScrollHandle: { new: () => ({ scroll_to_item() {} }) },
    appHome: () => appHome,
    nextCommand: () => new Promise(() => {}),
    notify: (value) => notifications.push(value),
    readTextFile: async (file) => file.endsWith("/mods/chat/config.json")
      ? JSON.stringify({ node: "node-stub", ...installedCommands })
      : file.endsWith("/data/herdr-chat/settings.json") ? JSON.stringify(settings) : null,
    run: (name, args) => runCalls.push({ name, args }),
    shared: (key) => key === "ide.roots" ? { "space-1": { path: "/repo" } } : null,
    spaces: () => [{ id: "space-1", active: true, folder: "/repo" }],
    theme: () => ({ background: "#fff", foreground: "#111", border: "#ddd", muted: "#777", accent: "#55f", selected: "#eee", hover: "#ddd", raised: "#fafafa", dim: "#888", ansi1: "#f00" }),
    checking: () => false,
    exec: async (command, args) => {
      execCalls.push({ command, args });
      const script = args[0];
      if (script.endsWith("/wb-history/history-cli.mjs") && args[1] === "list") {
        const option = (name) => args[args.indexOf(name) + 1];
        const cwd = option("--cwd"), provider = option("--provider"), limit = Number(option("--limit"));
        const listed = sessions.filter((session) => session.cwd === cwd && (provider === "all" || session.provider === provider)).slice(0, limit);
        return {
          code: 0,
          stdout: JSON.stringify(providerMetadata ? { sessions: listed, providers: providerChoices } : listed),
          stderr: "",
        };
      }
      if (script.endsWith("/wb-history/history-cli.mjs") && args[1] === "preview") {
        const ref = args[args.indexOf("--ref") + 1];
        return { code: 0, stdout: JSON.stringify({ provider: "pi", ref, turns: [{ role: "user", text: "History preview" }] }), stderr: "" };
      }
      if (script.endsWith("/wb-session-restore/state-cli.mjs") && args[1] === "command") {
        const stdout = execFileSync(process.execPath, [stateCliPath, ...args.slice(1)], {
          encoding: "utf8",
          env: { ...process.env, ...stateEnv },
        });
        return { code: 0, stdout, stderr: "" };
      }
      return { code: 1, stdout: "", stderr: `unexpected command ${command} ${args.join(" ")}` };
    },
  };
  const { History } = loadPanel(api);
  const view = new History();
  return {
    view, cx, tasks, events, execCalls, runCalls, notifications,
    async load() {
      view.init({}, cx);
      const firstLoad = tasks.shift();
      assert.ok(firstLoad, "the panel queued its initial history list request");
      tasks.length = 0;
      await firstLoad(cx);
      events.clear();
    },
    async runNextTask() {
      const task = tasks.shift();
      assert.ok(task, "the panel queued an async task");
      await task(cx);
    },
  };
}

async function appHomeWithProviders(providers) {
  const home = await mkdtemp(join(tmpdir(), "wb-history-panel-registry-"));
  await mkdir(join(home, "data", "quartz"), { recursive: true });
  await writeFile(join(home, "data", "quartz", "providers.json"), JSON.stringify({ providers }));
  return home;
}

async function waitFor(predicate) {
  for (let i = 0; i < 30 && !predicate(); i++) await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(predicate(), "the restore action completed");
}

test("History filters use provider choices returned by the registry CLI", async () => {
  const h = makeHarness();
  await h.load();
  h.view.render();

  assert.ok(h.events.has("history-provider-pi"));
  assert.ok(h.events.has("history-provider-myflicker"));
  assert.ok(h.events.has("history-provider-future-provider"), "a provider unknown to the panel is available as a filter");

  h.events.get("history-provider-myflicker")(null, h.cx);
  await h.runNextTask();
  const listCall = h.execCalls.filter((call) => call.args[0].endsWith("history-cli.mjs") && call.args[1] === "list").at(-1);
  assert.equal(listCall.args[listCall.args.indexOf("--provider") + 1], "myflicker");
  assert.deepEqual(h.view.sessions.map((session) => session.provider), ["myflicker"]);
});

test("Pi and MyFlicker detail actions restore Chat sessions and provider-specific terminal refs", async () => {
  const appHome = await appHomeWithProviders([
    { id: "pi", command: process.execPath, commandEnv: null },
    { id: "myflicker", command: process.execPath, commandEnv: null },
  ]);
  const h = makeHarness([piSession, myflickerSession], { appHome });

  const restoreFromDetails = async (session) => {
    h.view.select(session, h.cx);
    await h.runNextTask();
    h.events.clear();
    h.view.render();

    h.events.get("history-open-chat")(null, h.cx);
    await waitFor(() => h.runCalls.length % 2 === 1);
    const chat = h.runCalls.at(-1);
    assert.equal(chat.name, "tab.new");
    assert.equal(chat.args.space, "space-1");
    assert.equal(chat.args.mod, "chat");
    assert.equal(chat.args.props.provider, session.provider);
    assert.equal(chat.args.props.cwd, session.cwd);
    assert.equal(chat.args.props.session, session.sessionRef);

    h.events.clear();
    h.view.render();
    h.events.get("history-open-terminal")(null, h.cx);
    await waitFor(() => h.runCalls.length % 2 === 0);
    const terminal = h.runCalls.at(-1);
    assert.equal(terminal.name, "tab.new");
    assert.equal(terminal.args.folder, session.cwd);
    return terminal.args.argv;
  };

  try {
    await h.load();
    assert.deepEqual(await restoreFromDetails(piSession), [
      process.execPath, "--session", piSession.sessionRef,
    ]);
    assert.deepEqual(await restoreFromDetails(myflickerSession), [
      process.execPath, "-r", myflickerSession.id,
    ]);
  } finally {
    await rm(appHome, { recursive: true, force: true });
  }
});

test("History terminal restore prefers current registry commands and preserves explicit user overrides", async () => {
  const runTerminal = async ({
    providerPatch,
    providerMetadata = true,
    installedCommands = { pi: "/stale/install/pi" },
    settings = {},
    stateEnv = {},
  }) => {
    const appHome = await appHomeWithProviders([providerPatch]);
    try {
      const h = makeHarness([piSession], { appHome, providerMetadata, installedCommands, settings, stateEnv });
      await h.load();
      h.view.select(piSession, h.cx);
      await h.runNextTask();
      h.events.clear();
      h.view.render();
      h.events.get("history-open-terminal")(null, h.cx);
      await waitFor(() => h.runCalls.length === 1);
      const stateCall = h.execCalls.findLast((call) => call.args[0].endsWith("state-cli.mjs") && call.args[1] === "command");
      return { argv: h.runCalls[0].args.argv, options: JSON.parse(stateCall.args[3]) };
    } finally {
      await rm(appHome, { recursive: true, force: true });
    }
  };

  const registryCommand = await runTerminal({ providerPatch: { id: "pi", command: process.execPath, commandEnv: null } });
  assert.equal(registryCommand.argv[0], process.execPath);
  assert.equal("command" in registryCommand.options, false, "registry metadata supplies the executable when the user has no override");

  const registryCommandEnv = await runTerminal({
    providerPatch: { id: "pi", command: "/registry/default-pi", commandEnv: "HERDR_HISTORY_TEST_PI" },
    stateEnv: { HERDR_HISTORY_TEST_PI: process.execPath },
  });
  assert.equal(registryCommandEnv.argv[0], process.execPath, "registry commandEnv is resolved after installation");

  const userCommand = await runTerminal({
    providerPatch: { id: "pi", command: process.execPath, commandEnv: null },
    settings: { pi: { command: "/user/settings/pi" } },
  });
  assert.equal(userCommand.argv[0], "/user/settings/pi");

  const userTui = await runTerminal({
    providerPatch: { id: "pi", command: process.execPath, commandEnv: null },
    settings: { pi: { tui: ["/user/settings/pi-tui"] } },
  });
  assert.equal(userTui.argv[0], "/user/settings/pi-tui");

  const legacyArray = await runTerminal({
    providerPatch: { id: "pi", command: process.execPath, commandEnv: null },
    providerMetadata: false,
  });
  assert.equal(legacyArray.argv[0], "/stale/install/pi", "legacy array responses retain their install-config fallback");
});
