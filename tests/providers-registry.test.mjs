import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { getProvider, loadProviderRegistry, mergeProviderRegistry, providerStatuses } from "../runtime/providers/registry.mjs";

const provider = (id, extra = {}) => ({
  id,
  label: id,
  icon: "terminal",
  tint: true,
  shortcutLetter: id[0],
  command: id,
  transport: "acp",
  acpArgs: ["acp"],
  history: { driver: "jsonl", rootDir: `.${id}/sessions`, envRoot: `${id.toUpperCase()}_HOME` },
  tuiResumeArgs: ["--resume", "{session}"],
  ...extra,
});

test("merges custom ACP providers by id, keeping builtin positions and appending new ids", () => {
  const builtins = [provider("pi"), provider("claude")];
  const merged = mergeProviderRegistry(builtins, [
    { id: "claude", label: "Claude Custom" },
    { id: "my-acp", label: "My ACP", command: "my-acp-cli", transport: "acp", acpArgs: ["acp"] },
  ]);

  assert.deepEqual(merged.map((item) => item.id), ["pi", "claude", "my-acp"]);
  assert.equal(merged[1].command, "claude", "partial overrides inherit unspecified builtin fields");
  assert.equal(merged[1].label, "Claude Custom");
  assert.equal(merged[2].transport, "acp");
  assert.deepEqual(merged[2].acpArgs, ["acp"]);
  assert.equal(merged[2].icon, undefined, "custom ACP providers need no icon asset");
  assert.equal(merged[2].shortcutLetter, undefined, "custom ACP providers need no launcher shortcut");
  assert.equal(merged[2].history, undefined, "custom ACP providers need no history implementation");
  assert.equal(merged[2].tuiResumeArgs, undefined, "custom ACP providers need no resume template");
  assert.equal(builtins[1].command, "claude", "merging must not mutate builtin data");
});

test("loads the five builtin providers and user providers from appHome", async (t) => {
  const appHome = await mkdtemp(path.join(os.tmpdir(), "quartz-provider-registry-"));
  t.after(() => rm(appHome, { recursive: true, force: true }));
  const config = path.join(appHome, "data", "quartz", "providers.json");
  await mkdir(path.dirname(config), { recursive: true });
  await writeFile(config, JSON.stringify({ providers: [
    { id: "myflicker", command: "myflicker-custom", commandEnv: "CUSTOM_MYFLICKER_BIN" },
    { id: "custom-acp", label: "Custom ACP", command: "custom-agent", transport: "acp", acpArgs: ["acp"] },
  ] }));

  const providers = loadProviderRegistry({ appHome });
  assert.deepEqual(providers.map((item) => item.id), ["pi", "claude", "codex", "agy", "myflicker", "custom-acp"]);
  assert.equal(getProvider("myflicker", { appHome }).command, "myflicker-custom");
  assert.equal(getProvider("myflicker", { appHome }).commandEnv, "CUSTOM_MYFLICKER_BIN");
  assert.equal(getProvider("missing", { appHome }), null);
  assert.equal(providers.find((item) => item.id === "custom-acp").icon, undefined);
  assert.deepEqual(providers.find((item) => item.id === "pi").history, {
    driver: "pi-jsonl",
    rootDir: ".pi/agent/sessions",
    envRoot: "PI_CODING_AGENT_SESSION_DIR",
  });
  assert.deepEqual(providers.find((item) => item.id === "pi").tuiResumeArgs, ["--session", "{ref}"]);
  assert.equal(providers.find((item) => item.id === "agy").transport, "acp");
  assert.equal(providers.find((item) => item.id === "agy").herdrApp, "antigravity");
  assert.equal(providers.find((item) => item.id === "claude").herdrApp, "claude-code");
  assert.deepEqual(providers.find((item) => item.id === "codex").tuiResumeArgs, ["resume", "{id}"]);
  assert.equal(providers.find((item) => item.id === "myflicker").icon, "myflicker");
  assert.equal(providers.find((item) => item.id === "myflicker").tint, false);
  assert.deepEqual(providers.find((item) => item.id === "myflicker").history, {
    driver: "myflicker-jsonl",
    rootDir: ".myflicker/projects",
    envRoot: "TAKUMI_CONFIG_HOME",
    alternateRootDirs: [".codeflicker/projects"],
  });
  assert.deepEqual(providers.find((item) => item.id === "myflicker").tuiResumeArgs, ["-r", "{id}"]);
});

test("rejects malformed custom provider files instead of silently dropping entries", async (t) => {
  const appHome = await mkdtemp(path.join(os.tmpdir(), "quartz-provider-invalid-"));
  t.after(() => rm(appHome, { recursive: true, force: true }));
  const config = path.join(appHome, "data", "quartz", "providers.json");
  await mkdir(path.dirname(config), { recursive: true });
  await writeFile(config, JSON.stringify({ providers: [provider("broken", { command: ["not-a-string"] })] }));

  assert.throws(() => loadProviderRegistry({ appHome }), /providers\[0\].*command/);
});

test("registry CLI reports installed and resolved command paths as JSON", async (t) => {
  const appHome = await mkdtemp(path.join(os.tmpdir(), "quartz-provider-cli-"));
  t.after(() => rm(appHome, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("../runtime/providers/registry.mjs", import.meta.url));
  const nodePath = process.execPath;
  const config = path.join(appHome, "data", "quartz", "providers.json");
  await mkdir(path.dirname(config), { recursive: true });
  const emptyPath = path.join(appHome, "empty-path");
  await mkdir(emptyPath);
  await writeFile(config, JSON.stringify({ providers: [
    { id: "custom-acp", label: "Custom ACP", command: "missing-command", commandEnv: "QUARTZ_TEST_PROVIDER_BIN", transport: "acp", acpArgs: ["acp"] },
  ] }));
  const result = spawnSync(nodePath, [cli, "providers", "--app-home", appHome], {
    encoding: "utf8",
    env: { ...process.env, PATH: emptyPath, QUARTZ_TEST_PROVIDER_BIN: nodePath },
  });

  assert.equal(result.status, 0, result.stderr);
  const providers = JSON.parse(result.stdout);
  const pi = providers.find((item) => item.id === "pi");
  assert.equal(typeof pi.installed, "boolean");
  assert.equal(pi.installed, false, "the test PATH deliberately excludes Pi");
  assert.equal(pi.resolvedCommand, null);
  assert.equal(pi.icon, null, "CLI icon ids are exposed only when the app has the SVG asset");
  const custom = providers.find((item) => item.id === "custom-acp");
  assert.equal(custom.installed, true, "commandEnv should override the executable");
  assert.equal(custom.resolvedCommand, nodePath);
  assert.equal(providers.length, 6);
  assert.deepEqual(
    providers,
    providerStatuses({
      appHome,
      env: { ...process.env, PATH: emptyPath, QUARTZ_TEST_PROVIDER_BIN: nodePath },
    }),
  );
});
