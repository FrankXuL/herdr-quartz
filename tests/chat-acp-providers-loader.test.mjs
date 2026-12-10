import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { appHomeFromArgs, loadProviderFactories } from "../runtime/herdr-chat/host/providers-loader.js";

test("reads app-home only from host arguments before the provider separator", () => {
  assert.equal(appHomeFromArgs(["serve", "--app-home", "/host/home", "--", "--app-home", "/provider/home"]), "/host/home");
  assert.equal(appHomeFromArgs(["serve", "--app-home=/host/home", "--", "--app-home=/provider/home"]), "/host/home");
  assert.equal(appHomeFromArgs(["serve", "--", "--app-home", "/provider/home"]), undefined);
});

test("builds native and ACP factories from registry metadata and effective commands", async (t) => {
  const appHome = await mkdtemp(path.join(os.tmpdir(), "herdr-acp-providers-"));
  t.after(() => rm(appHome, { recursive: true, force: true }));
  const providerFile = path.join(appHome, "data", "quartz", "providers.json");
  await mkdir(path.dirname(providerFile), { recursive: true });
  await writeFile(providerFile, JSON.stringify({ providers: [
    { id: "myflicker", command: "myflicker-custom", commandEnv: "MYFLICKER_TEST_COMMAND", label: "MyFlicker Custom" },
    { id: "agy", command: "agy-custom", commandEnv: "AGY_TEST_COMMAND", label: "Antigravity Custom", transport: "acp", acpArgs: ["acp"], herdrApp: "antigravity-custom" },
    { id: "pi", command: "pi-custom", commandEnv: "PI_TEST_COMMAND", label: "Pi Custom" },
    { id: "custom-acp", label: "Custom ACP", command: "custom-agent", commandEnv: "CUSTOM_ACP_COMMAND", transport: "acp", acpArgs: ["agent", "--stdio"], tuiResumeArgs: ["--resume", "{id}"] },
    { id: "custom-rpc", label: "Custom RPC", command: "custom-rpc", transport: "pi-rpc" },
  ] }));
  const oldMyflicker = process.env.MYFLICKER_TEST_COMMAND;
  const oldPi = process.env.PI_TEST_COMMAND;
  const oldAgy = process.env.AGY_TEST_COMMAND;
  const oldCustom = process.env.CUSTOM_ACP_COMMAND;
  process.env.MYFLICKER_TEST_COMMAND = "/tmp/myflicker-binary";
  process.env.PI_TEST_COMMAND = "/tmp/pi-binary";
  process.env.AGY_TEST_COMMAND = "/tmp/agy-binary";
  process.env.CUSTOM_ACP_COMMAND = "/tmp/custom-agent-binary";
  try {
    const piTuiSession = (query) => ({ session: `pi:${query.label}` });
    const agyTuiSession = () => { throw new Error("native Agy continue contract"); };
    const nativeHooks = {
      pi: { create: (opts) => ({ ...opts, kind: "pi" }), tuiSession: piTuiSession },
      agy: { create: (opts) => ({ ...opts, kind: "agy" }), tuiSession: agyTuiSession },
    };
    const providers = await loadProviderFactories({ appHome, nativeHooks });
    assert.deepEqual(Object.keys(providers), ["pi", "agy", "myflicker", "custom-acp"]);
    assert.equal(providers.pi.command, "pi-binary");
    assert.equal(providers.pi.executable, "/tmp/pi-binary");
    assert.equal(providers.pi.label, "Pi Custom");
    const piAdapter = providers.pi.create({ cwd: "/work", args: [], command: providers.pi.command });
    assert.equal(piAdapter.id, "pi");
    assert.equal(piAdapter.name, "Pi Custom");
    assert.equal(piAdapter.command, "/tmp/pi-binary");
    assert.equal(providers.pi.create({ cwd: "/work", args: [], command: "/tmp/pi-explicit" }).command, "/tmp/pi-explicit");
    assert.equal(providers.pi.tuiSession, piTuiSession);
    assert.equal(providers.agy.command, "agy-binary");
    assert.equal(providers.agy.executable, "/tmp/agy-binary");
    assert.equal(providers.agy.label, "Antigravity Custom");
    assert.equal(providers.agy.herdrApp, "antigravity-custom");
    const agyAdapter = providers.agy.create({ cwd: "/work", args: [] });
    assert.equal(agyAdapter.id, "agy");
    assert.equal(agyAdapter.name, "Antigravity Custom");
    assert.equal(providers.agy.tuiSession, agyTuiSession);
    assert.equal(providers.myflicker.command, "myflicker-binary");
    assert.equal(providers.myflicker.executable, "/tmp/myflicker-binary");
    assert.equal(providers.myflicker.label, "MyFlicker Custom");
    assert.equal(providers["custom-acp"].command, "custom-agent-binary");
    assert.equal(providers["custom-acp"].executable, "/tmp/custom-agent-binary");
    const registryDefault = providers["custom-acp"].create({ cwd: "/work", args: [], command: providers["custom-acp"].command });
    assert.equal(registryDefault.opts.command, "/tmp/custom-agent-binary");
    const adapter = providers["custom-acp"].create({ cwd: "/work", args: ["--extra"], command: "/tmp/explicit-agent" });
    assert.equal(adapter.id, "custom-acp");
    assert.equal(adapter.name, "Custom ACP");
    assert.equal(adapter.opts.command, "/tmp/explicit-agent");
    assert.deepEqual(adapter.opts.acpArgs, ["agent", "--stdio"]);
    assert.deepEqual(adapter.tuiCommand("/tmp/session-1.jsonl"), ["/tmp/explicit-agent", "--resume", "session-1"]);
    assert.deepEqual(providers["custom-acp"].tuiSession({ label: "session-reference" }), { session: "session-reference" });
  } finally {
    if (oldMyflicker === undefined) delete process.env.MYFLICKER_TEST_COMMAND;
    else process.env.MYFLICKER_TEST_COMMAND = oldMyflicker;
    if (oldPi === undefined) delete process.env.PI_TEST_COMMAND;
    else process.env.PI_TEST_COMMAND = oldPi;
    if (oldAgy === undefined) delete process.env.AGY_TEST_COMMAND;
    else process.env.AGY_TEST_COMMAND = oldAgy;
    if (oldCustom === undefined) delete process.env.CUSTOM_ACP_COMMAND;
    else process.env.CUSTOM_ACP_COMMAND = oldCustom;
  }
});

test("installed host tui-session matches an ACP provider by the effective command basename", async (t) => {
  const appHome = await mkdtemp(path.join(os.tmpdir(), "herdr-installed-provider-"));
  t.after(() => rm(appHome, { recursive: true, force: true }));
  const providerFile = path.join(appHome, "data", "quartz", "providers.json");
  await mkdir(path.dirname(providerFile), { recursive: true });
  await writeFile(providerFile, JSON.stringify({ providers: [
    { id: "custom-acp", label: "Installed Custom ACP", command: "/opt/custom/bin/custom-agent", commandEnv: "HERDR_TEST_CUSTOM_ACP_COMMAND", transport: "acp", acpArgs: ["agent", "--stdio"] },
  ] }));

  const host = new URL("../runtime/herdr-chat/bin/herdr-chat-host.mjs", import.meta.url);
  const callTuiSession = (command, commandEnv) => {
    const terminal = {
      pid: 50,
      argv: ["/bin/zsh"],
      foreground: { pid: 51, argv: [command, "--stdio"] },
    };
    const env = { ...process.env };
    if (commandEnv === undefined) delete env.HERDR_TEST_CUSTOM_ACP_COMMAND;
    else env.HERDR_TEST_CUSTOM_ACP_COMMAND = commandEnv;
    const output = execFileSync(process.execPath, [
      host.pathname,
      "tui-session",
      "--provider", "custom-acp",
      "--app-home", appHome,
      "--terminal", JSON.stringify(terminal),
      "--cwd", "/work",
      "--label", "session-from-terminal",
    ], { encoding: "utf8", env });
    return JSON.parse(output);
  };

  assert.deepEqual(callTuiSession("/opt/custom/bin/custom-agent"), {
    pid: 51,
    group: null,
    session: "session-from-terminal",
  });
  assert.deepEqual(callTuiSession("/custom/bin/alternate-agent", "/custom/bin/alternate-agent"), {
    pid: 51,
    group: null,
    session: "session-from-terminal",
  });
});

test("registry executable replaces only the stale install command, preserving an explicit settings command", async (t) => {
  const appHome = await mkdtemp(path.join(os.tmpdir(), "herdr-provider-precedence-"));
  t.after(() => rm(appHome, { recursive: true, force: true }));
  const providerFile = path.join(appHome, "data", "quartz", "providers.json");
  const installFile = path.join(appHome, "mods", "chat", "config.json");
  const settingsFile = path.join(appHome, "data", "herdr-chat", "settings.json");
  await mkdir(path.dirname(providerFile), { recursive: true });
  await mkdir(path.dirname(installFile), { recursive: true });
  await writeFile(providerFile, JSON.stringify({ providers: [
    { id: "custom-acp", label: "Custom ACP", command: "/registry/custom-agent", transport: "acp", acpArgs: ["agent"] },
  ] }));
  await writeFile(installFile, JSON.stringify({ "custom-acp": "/installed/old-custom-agent" }));

  const load = () => loadProviderFactories({ appHome });
  const automatic = await load();
  const automaticAdapter = automatic["custom-acp"].create({ cwd: "/work", args: [], command: "/installed/old-custom-agent" });
  assert.equal(automaticAdapter.opts.command, "/registry/custom-agent");

  await mkdir(path.dirname(settingsFile), { recursive: true });
  await writeFile(settingsFile, JSON.stringify({ "custom-acp": { command: "/installed/old-custom-agent" } }));
  const configured = await load();
  const sameAsInstallAdapter = configured["custom-acp"].create({ cwd: "/work", args: [], command: "/installed/old-custom-agent" });
  assert.equal(sameAsInstallAdapter.opts.command, "/installed/old-custom-agent");

  await writeFile(settingsFile, JSON.stringify({ "custom-acp": { command: "/settings/custom-agent" } }));
  const explicit = await load();
  const explicitAdapter = explicit["custom-acp"].create({ cwd: "/work", args: [], command: "/settings/custom-agent" });
  assert.equal(explicitAdapter.opts.command, "/settings/custom-agent");
});

test("the vendored host builds its native hooks through the shared provider loader", async () => {
  const mainUrl = new URL("../runtime/herdr-chat/host/main.js", import.meta.url);
  const source = await (await import("node:fs/promises")).readFile(mainUrl, "utf8");
  assert.match(source, /import \{ appHomeFromArgs, loadProviderFactories \} from "\.\/providers-loader\.js";/);
  assert.match(source, /var PROVIDERS = await loadProviderFactories\(/);
  assert.match(source, /pi: \{ create: \(o\) => new PiAdapter\(o\), tuiSession: piTuiSession \}/);
  assert.match(source, /claude: \{ create: \(o\) => new ClaudeAdapter\(o\), tuiSession: claudeTuiSession \}/);
  assert.match(source, /codex: \{ create: \(o\) => new CodexAdapter\(o\), tuiSession: codexTuiSession \}/);
  assert.match(source, /agy: \{ create: \(o\) => new AgyAdapter\(o\), tuiSession: agyTuiSession \}/);
});
