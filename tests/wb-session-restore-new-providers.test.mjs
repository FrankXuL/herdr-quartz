import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, copyFile, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { normalizeSnapshot, providerForTerminal, providerResumeArgv, restoreCommand } from "../mods/wb-session-restore/state.js";
import { captureInventory } from "../mods/wb-session-restore/inventory.js";
import { createSessionRestoreDriver } from "../mods/wb-session-restore/runtime.mjs";
import { myflickerProjectDirs, myflickerProjectSlug } from "../runtime/providers/history-paths.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const projectPath = (...segments) => path.join(projectRoot, ...segments);

const providerRegistry = [
  {
    id: "pi",
    command: "pi",
    commandEnv: "HERDR_CHAT_PI",
    resolvedCommand: "/custom/bin/pi",
    history: { driver: "pi-jsonl", rootDir: ".pi/agent/sessions", envRoot: "PI_CODING_AGENT_SESSION_DIR" },
    tuiResumeArgs: ["--session", "{ref}"],
  },
  {
    id: "myflicker",
    command: "myflicker",
    commandEnv: "HERDR_CHAT_MYFLICKER",
    resolvedCommand: "/custom/bin/myflicker",
    history: { driver: "myflicker-jsonl", rootDir: ".myflicker/projects", envRoot: "TAKUMI_CONFIG_HOME" },
    tuiResumeArgs: ["-r", "{id}"],
  },
];

test("shared provider records generate Pi file and MyFlicker session-ID resume commands", () => {
  const piFile = "/sessions/with space.jsonl";
  assert.deepEqual(providerResumeArgv("pi", piFile, { providerRegistry }), [
    "/custom/bin/pi", "--session", piFile,
  ]);
  assert.deepEqual(providerResumeArgv("myflicker", "session-id", { providerRegistry }), [
    "/custom/bin/myflicker", "-r", "session-id",
  ]);

  const myflicker = restoreCommand({
    kind: "agent", key: "myflicker-key", agent: "myflicker", cwd: "/repo", sessionId: "session-id",
  }, { providerRegistry });
  assert.deepEqual(myflicker.args.argv, ["/custom/bin/myflicker", "-r", "session-id"]);
});

test("provider identity can come from a custom executable in foreground argv or program metadata", () => {
  assert.equal(providerForTerminal({
    foreground: { argv: ["/custom/bin/myflicker", "-r", "session-id"] },
  }, providerRegistry), "myflicker");
  assert.equal(providerForTerminal({
    program: { command: "/custom/bin/pi" },
  }, providerRegistry), "pi");
});

test("MyFlicker agent panes survive snapshot normalization", () => {
  const snapshot = normalizeSnapshot({
    v: 1,
    savedAt: 1,
    activeSpaceId: "space",
    spaces: [{
      id: "space",
      folder: "/repo",
      tabs: [{ id: "tab", panes: [{ key: "mf", kind: "agent", agent: "myflicker", cwd: "/repo", sessionId: "session-id" }] }],
    }],
  });
  assert.equal(snapshot.spaces[0].tabs[0].panes[0].agent, "myflicker");
});

test("inventory captures Pi's JSONL session file and MyFlicker's foreground resume id", async () => {
  async function capture(provider, argv) {
    const address = `${provider}-terminal`;
    const terminal = {
      address,
      state: "live",
      pid: 100,
      created_ms: 123,
      foreground: { pid: 101, cwd: "/repo", argv },
      status: { app: provider },
    };
    const spaces = [{ id: "space", folder: "/repo", active: true, tabs: [{ id: "tab" }] }];
    const doc = { spaces: [{ id: "space", tabs: [{ id: "tab", root: {
      id: "pane", type: "block", content: { terminal: address },
    } }] }] };
    const calls = [];
    const result = await captureInventory({
      appHome: "/app",
      node: "node",
      machines: () => [{ name: null, layout: "ready" }],
      spaces: () => spaces,
      panes: () => [{ pane: "pane", tab: "tab", terminal: address, cwd: "/repo" }],
      terminals: () => [terminal],
      readTextFile: async () => null,
      exec: async (_command, args) => {
        calls.push(args[1]);
        if (args[1] === "layout") return { code: 0, stdout: JSON.stringify(doc) };
        if (args[1] === "providers") return { code: 0, stdout: JSON.stringify(providerRegistry) };
        return { code: 1, stderr: "unexpected state CLI operation" };
      },
      hc: async (args) => args[0] === "ls"
        ? { code: 0, stdout: JSON.stringify({ terminals: [terminal], machines: [] }) }
        : { code: 1, stderr: "unexpected hc command" },
    });
    return { ...result, calls };
  }

  const piFile = "/sessions/current pi session.jsonl";
  const pi = await capture("pi", ["/custom/bin/pi", "--session", piFile]);
  assert.equal(pi.ready, true);
  assert.ok(pi.calls.includes("providers"));
  const piPane = pi.snapshot.spaces[0].tabs[0].panes[0];
  assert.equal(piPane.sessionId, piFile);
  assert.deepEqual(providerResumeArgv(piPane.agent, piPane.sessionId, { providerRegistry }), [
    "/custom/bin/pi", "--session", piFile,
  ]);

  const myflicker = await capture("myflicker", ["/custom/bin/myflicker", "-r", "session-id"]);
  assert.equal(myflicker.ready, true);
  assert.ok(myflicker.calls.includes("providers"));
  const myflickerPane = myflicker.snapshot.spaces[0].tabs[0].panes[0];
  assert.equal(myflickerPane.sessionId, "session-id");
  assert.deepEqual(providerResumeArgv(myflickerPane.agent, myflickerPane.sessionId, { providerRegistry }), [
    "/custom/bin/myflicker", "-r", "session-id",
  ]);
});

test("state CLI generates a MyFlicker resume argv from the installed provider registry", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "session-restore-provider-cli-"));
  const appHome = path.join(root, "app");
  const command = path.join(root, "myflicker-bin");
  try {
    await mkdir(path.join(appHome, "data", "quartz"), { recursive: true });
    const installedRegistry = path.join(appHome, "data", "quartz", "providers");
    await mkdir(installedRegistry, { recursive: true });
    await copyFile(projectPath("runtime/providers/registry.mjs"), path.join(installedRegistry, "registry.mjs"));
    await copyFile(projectPath("runtime/providers/builtin.json"), path.join(installedRegistry, "builtin.json"));
    await writeFile(command, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(command, 0o755);
    await writeFile(path.join(appHome, "data", "quartz", "providers.json"), JSON.stringify({ providers: [{
      id: "myflicker",
      label: "MyFlicker",
      command,
      commandEnv: "RESTORE_TEST_MYFLICKER_BIN",
      transport: "acp",
      acpArgs: [],
      tuiResumeArgs: ["-r", "{id}"],
    }] }));

    const output = execFileSync(process.execPath, [
      projectPath("mods/wb-session-restore/state-cli.mjs"),
      "command",
      JSON.stringify({ kind: "agent", key: "myflicker-cli", agent: "myflicker", cwd: "/repo", sessionId: "session-id" }),
      JSON.stringify({ appHome, spaceId: "space" }),
    ], { encoding: "utf8" });
    const action = JSON.parse(output);
    assert.deepEqual(action.args.argv, [command, "-r", "session-id"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("legacy MyFlicker roots keep a duplicate session's exact file reference through CLI and recovery", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "session-restore-myflicker-legacy-roots-"));
  const appHome = path.join(root, "app");
  const cwd = path.join(root, "work tree");
  const installedRegistry = path.join(appHome, "data", "quartz", "providers");
  const env = { ...process.env, HOME: root };
  delete env.TAKUMI_CONFIG_HOME;
  const provider = {
    id: "myflicker",
    command: "myflicker",
    history: {
      driver: "myflicker-jsonl",
      rootDir: ".myflicker/projects",
      envRoot: "TAKUMI_CONFIG_HOME",
      alternateRootDirs: [".codeflicker/projects"],
    },
    tuiResumeArgs: ["-r", "{id}"],
  };
  const providerRegistry = [provider];
  const cliPath = projectPath("mods/wb-session-restore/state-cli.mjs");
  const cliCommand = (pane, options) => JSON.parse(execFileSync(process.execPath, [
    cliPath, "command", JSON.stringify(pane), JSON.stringify(options),
  ], { encoding: "utf8", env }));

  try {
    await mkdir(cwd, { recursive: true });
    await mkdir(installedRegistry, { recursive: true });
    for (const name of ["registry.mjs", "builtin.json", "history-paths.mjs"]) {
      await copyFile(projectPath("runtime/providers", name), path.join(installedRegistry, name));
    }
    const projectDirs = myflickerProjectDirs(cwd, {
      home: root,
      configHome: null,
      rootDir: provider.history.rootDir,
      alternateRootDirs: provider.history.alternateRootDirs,
    });
    assert.deepEqual(projectDirs, [
      path.join(root, ".myflicker", "projects", myflickerProjectSlug(cwd)),
      path.join(root, ".codeflicker", "projects", myflickerProjectSlug(cwd)),
    ]);
    const [legacyProjectDir, alternateProjectDir] = projectDirs;
    await Promise.all(projectDirs.map((directory) => mkdir(directory, { recursive: true })));

    const duplicateId = "same-session-id";
    const legacyTranscript = path.join(legacyProjectDir, `${duplicateId}.jsonl`);
    const alternateTranscript = path.join(alternateProjectDir, `${duplicateId}.jsonl`);
    await Promise.all([
      writeFile(legacyTranscript, "{}\n"),
      writeFile(alternateTranscript, "{}\n"),
    ]);
    const pane = { kind: "agent", key: "legacy-root", agent: "myflicker", cwd, sessionId: duplicateId, sessionFile: legacyTranscript };
    const options = { appHome, spaceId: "space", providerRegistry };
    const action = cliCommand(pane, options);
    assert.deepEqual(action.args.argv.slice(-2), ["-r", legacyTranscript]);

    const snapshot = normalizeSnapshot({
      v: 1, savedAt: 1, activeSpaceId: "space",
      spaces: [{
        id: "space", folder: cwd, active: true, activeTabId: "tab",
        tabs: [{ id: "tab", panes: [{ ...pane, key: "legacy-recovery" }] }],
      }],
    });
    let promptPlan = null;
    const storage = new Map();
    const driver = createSessionRestoreDriver({
      appHome,
      readState: async () => snapshot,
      captureInventory: async () => ({
        ready: true, currentSpaces: [], liveTerminals: [], providerRegistry,
      }),
      stateCli: async (operation, args) => ({
        code: 0,
        stdout: execFileSync(process.execPath, [cliPath, operation, ...args], { encoding: "utf8", env }),
      }),
      localStorage: {
        getItem: (key) => storage.get(key) ?? null,
        setItem: (key, value) => storage.set(key, value),
        removeItem: (key) => storage.delete(key),
      },
      onPrompt: (plan) => { promptPlan = plan; },
    });
    const started = await driver.start();
    assert.equal(started.prompt, true);
    assert.deepEqual(promptPlan.actions[0].command.args.argv.slice(-2), ["-r", legacyTranscript]);
    driver.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("TAKUMI_CONFIG_HOME project files keep ID-based MyFlicker resume through CLI and recovery", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "session-restore-myflicker-roots-"));
  const appHome = path.join(root, "app");
  const cwd = path.join(root, "work tree");
  const installedRegistry = path.join(appHome, "data", "quartz", "providers");
  const env = { ...process.env, HOME: root, TAKUMI_CONFIG_HOME: root };
  const provider = {
    id: "myflicker",
    command: "myflicker",
    history: {
      driver: "myflicker-jsonl",
      rootDir: ".myflicker/projects",
      envRoot: "TAKUMI_CONFIG_HOME",
      alternateRootDirs: [".codeflicker/projects"],
    },
    tuiResumeArgs: ["-r", "{id}"],
  };
  const providerRegistry = [provider];
  const cliPath = projectPath("mods/wb-session-restore/state-cli.mjs");
  const cliCommand = (pane, options) => JSON.parse(execFileSync(process.execPath, [
    cliPath, "command", JSON.stringify(pane), JSON.stringify(options),
  ], { encoding: "utf8", env }));

  try {
    await mkdir(cwd, { recursive: true });
    await mkdir(installedRegistry, { recursive: true });
    for (const name of ["registry.mjs", "builtin.json", "history-paths.mjs"]) {
      await copyFile(projectPath("runtime/providers", name), path.join(installedRegistry, name));
    }
    const projectDirs = myflickerProjectDirs(cwd, {
      home: os.homedir(), configHome: root,
      rootDir: provider.history.rootDir,
      alternateRootDirs: provider.history.alternateRootDirs,
    });
    assert.deepEqual(projectDirs, [path.join(root, "projects", myflickerProjectSlug(cwd))]);
    const [projectDir] = projectDirs;
    await mkdir(projectDir, { recursive: true });

    const duplicateId = "same-session-id";
    const transcript = path.join(projectDir, `${duplicateId}.jsonl`);
    await writeFile(transcript, "{}\n");
    const pane = { kind: "agent", key: "config-root", agent: "myflicker", cwd, sessionId: duplicateId, sessionFile: transcript };
    const action = cliCommand(pane, { appHome, spaceId: "space", providerRegistry });
    assert.deepEqual(action.args.argv.slice(-2), ["-r", duplicateId]);

    const nativeId = "native-session-id";
    const nativeTranscript = path.join(projectDir, `${nativeId}.jsonl`);
    await writeFile(nativeTranscript, "{}\n");
    const nativePane = { ...pane, key: "another-session", sessionId: nativeId, sessionFile: nativeTranscript };
    const nativeAction = cliCommand(nativePane, { appHome, spaceId: "space", providerRegistry });
    assert.deepEqual(nativeAction.args.argv.slice(-2), ["-r", nativeId]);

    const snapshot = normalizeSnapshot({
      v: 1, savedAt: 1, activeSpaceId: "space",
      spaces: [{
        id: "space", folder: cwd, active: true, activeTabId: "tab",
        tabs: [{ id: "tab", panes: [{ ...pane, key: "recovery" }] }],
      }],
    });
    let promptPlan = null;
    const storage = new Map();
    const driver = createSessionRestoreDriver({
      appHome,
      readState: async () => snapshot,
      captureInventory: async () => ({
        ready: true, currentSpaces: [], liveTerminals: [], providerRegistry,
      }),
      stateCli: async (operation, args) => ({
        code: 0,
        stdout: execFileSync(process.execPath, [cliPath, operation, ...args], { encoding: "utf8", env }),
      }),
      localStorage: {
        getItem: (key) => storage.get(key) ?? null,
        setItem: (key, value) => storage.set(key, value),
        removeItem: (key) => storage.delete(key),
      },
      onPrompt: (plan) => { promptPlan = plan; },
    });
    const started = await driver.start();
    assert.equal(started.prompt, true);
    assert.deepEqual(promptPlan.actions[0].command.args.argv.slice(-2), ["-r", duplicateId]);
    driver.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
