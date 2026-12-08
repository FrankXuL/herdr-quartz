import assert from "node:assert/strict";
import test from "node:test";
import {
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const initialKeys = {
  global: { "cmd-i": "user.global.chat", "cmd-e": "user.global.nvim" },
  "layout:other": { "cmd-i": "other.open" },
  "layout:quartz": { "cmd-shift-m": "user.quartz.mark" },
};

async function json(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

async function writeJson(path, value) {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

async function replaceOnlyRuntimeFunction(helperPath) {
  const source = await readFile(helperPath, "utf8");
  const start = source.indexOf("def ensure_runtime(");
  const end = source.indexOf("\n\n__all__ =", start);
  assert.ok(start >= 0 && end > start, "quartz_runtime.py must expose ensure_runtime before __all__");

  const fixture = `def ensure_runtime(app_home: Path, selected: set[str]) -> None:
    calls_path = Path(app_home) / ".quartz-runtime-test-calls.json"
    calls = json.loads(calls_path.read_text(encoding="utf-8")) if calls_path.exists() else []
    calls.append(sorted(selected))
    calls_path.write_text(json.dumps(calls) + chr(10), encoding="utf-8")
    failure = os.environ.get("QUARTZ_TEST_RUNTIME_FAIL")
    if failure and ",".join(sorted(selected)) == failure:
        raise RuntimeProvisionError("fixture runtime failure")
`;

  await writeFile(helperPath, `${source.slice(0, start)}${fixture}${source.slice(end)}`);
}

async function scratchInstall() {
  const root = await mkdtemp(join(tmpdir(), "quartz-install-integrations-"));
  const repo = join(root, "repo");
  const home = join(root, "home");
  const app = join(home, "herdr-app");
  const bin = join(root, "bin");
  const layouts = join(app, "layouts");

  await mkdir(repo, { recursive: true });
  for (const folder of ["mods", "layouts", "themes", "integrations"]) {
    await cp(join(projectRoot, folder), join(repo, folder), { recursive: true });
  }
  await copyFile(join(projectRoot, "keys.json"), join(repo, "keys.json"));
  await mkdir(join(repo, "scripts"), { recursive: true });
  for (const script of ["install-quartz.sh", "configure-quartz.py", "quartz_runtime.py"]) {
    await copyFile(join(projectRoot, "scripts", script), join(repo, "scripts", script));
  }
  await replaceOnlyRuntimeFunction(join(repo, "scripts", "quartz_runtime.py"));

  await mkdir(join(app, "mods"), { recursive: true });
  await mkdir(layouts, { recursive: true });
  await mkdir(join(app, "themes"), { recursive: true });
  await writeJson(join(app, "keys-store.json"), initialKeys);
  await writeFile(join(layouts, "quartz-store.json"), '{"id":"previous-layout"}\n');
  await symlink("keys-store.json", join(app, "keys.json"));
  await symlink("quartz-store.json", join(layouts, "quartz.json"));

  await mkdir(bin, { recursive: true });
  const herdrApp = join(bin, "herdr-app");
  await writeFile(herdrApp, [
    "#!/bin/sh",
    "set -eu",
    '[ "${1:-}" = "check" ] || exit 64',
    '[ -f "$2/mod.json" ] || exit 65',
    "exit 0",
    "",
  ].join("\n"));
  await chmod(herdrApp, 0o755);

  return {
    root,
    repo,
    home,
    app,
    bin,
    layoutTarget: join(layouts, "quartz-store.json"),
    keyTarget: join(app, "keys-store.json"),
  };
}

function runInstaller(fixture, args = [], extraEnv = {}) {
  return spawnSync("/bin/sh", [join(fixture.repo, "scripts", "install-quartz.sh"), ...args], {
    cwd: fixture.repo,
    encoding: "utf8",
    timeout: 120_000,
    env: {
      ...process.env,
      PATH: [fixture.bin, process.env.PATH ?? ""].join(delimiter),
      HOME: fixture.home,
      HERDR_APP_HOME: fixture.app,
      QUARTZ_RUNTIME_CACHE: "",
      QUARTZ_RUNTIME_OFFLINE: "1",
      QUARTZ_TEST_RUNTIME_FAIL: "",
      ...extraEnv,
    },
  });
}

function assertInstalled(result) {
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, `installer failed\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
}

async function assertConfigLinks(fixture) {
  assert.equal((await lstat(join(fixture.app, "keys.json"))).isSymbolicLink(), true);
  assert.equal(await readlink(join(fixture.app, "keys.json")), "keys-store.json");
  assert.equal((await lstat(join(fixture.app, "layouts", "quartz.json"))).isSymbolicLink(), true);
  assert.equal(await readlink(join(fixture.app, "layouts", "quartz.json")), "quartz-store.json");
}

async function assertSelection(fixture, selectedList) {
  const selected = new Set(selectedList);
  const [state, layout, keys, baseKeys] = await Promise.all([
    json(join(fixture.app, "quartz-integrations.json")),
    json(join(fixture.app, "layouts", "quartz.json")),
    json(join(fixture.app, "keys.json")),
    json(join(fixture.repo, "keys.json")),
  ]);

  assert.deepEqual(state, { integrations: [...selected].sort() });
  const sessions = findNode(layout, "sessions");
  assert.ok(sessions, "Quartz sessions block remains installed");
  assert.equal(sessions.content?.props?.quartzChat, selected.has("chat") ? true : undefined);
  assert.equal(layout.terminal_menu, selected.has("chat") ? "chat-menu" : undefined);
  const floating = layout.floating ?? [];
  assert.equal(floating.some((entry) => entry.id === "new-chat-commands"), selected.has("chat"));
  assert.equal(floating.some((entry) => entry.id === "herdr-nvim-sync"), selected.has("nvim"));

  const expectedQuartz = { ...baseKeys["layout:quartz"], ...initialKeys["layout:quartz"] };
  if (selected.has("chat")) expectedQuartz["cmd-i"] = "mod.open:new-chat";
  if (selected.has("nvim")) {
    expectedQuartz["cmd-e"] = "mod.open:herdr-nvim";
    expectedQuartz["cmd-o"] = "herdr-nvim.pick";
  }
  assert.deepEqual(keys["layout:quartz"], expectedQuartz);
  assert.deepEqual(keys.global, initialKeys.global);
  assert.deepEqual(keys["layout:other"], initialKeys["layout:other"]);
  assert.deepEqual(Object.keys(keys).sort(), ["global", "layout:other", "layout:quartz"]);
  await assertConfigLinks(fixture);
}

async function runtimeCalls(fixture) {
  try {
    return await json(join(fixture.app, ".quartz-runtime-test-calls.json"));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function dispose(fixture) {
  await rm(fixture.root, { recursive: true, force: true });
}

test("a fresh install defaults to none and preserves custom key scopes", async () => {
  const fixture = await scratchInstall();
  try {
    assertInstalled(runInstaller(fixture));
    await assertSelection(fixture, []);
    assert.deepEqual(await runtimeCalls(fixture), []);
  } finally {
    await dispose(fixture);
  }
});

test("Chat selection composes the Chat surface and survives a plain reinstall", async () => {
  const fixture = await scratchInstall();
  try {
    assertInstalled(runInstaller(fixture, ["--integrations", "chat"]));
    await assertSelection(fixture, ["chat"]);
    assertInstalled(runInstaller(fixture));
    await assertSelection(fixture, ["chat"]);
    assert.deepEqual(await runtimeCalls(fixture), [["chat"], ["chat"]]);
  } finally {
    await dispose(fixture);
  }
});

test("Nvim selection composes only Nvim and survives a plain reinstall", async () => {
  const fixture = await scratchInstall();
  try {
    assertInstalled(runInstaller(fixture, ["--integrations", "nvim"]));
    await assertSelection(fixture, ["nvim"]);
    assertInstalled(runInstaller(fixture));
    await assertSelection(fixture, ["nvim"]);
    assert.deepEqual(await runtimeCalls(fixture), [["nvim"], ["nvim"]]);
  } finally {
    await dispose(fixture);
  }
});

test("both persists across reinstall and can be turned off without losing custom keys", async () => {
  const fixture = await scratchInstall();
  try {
    assertInstalled(runInstaller(fixture, ["--integrations", "both"]));
    await assertSelection(fixture, ["chat", "nvim"]);
    assertInstalled(runInstaller(fixture));
    await assertSelection(fixture, ["chat", "nvim"]);
    assertInstalled(runInstaller(fixture, ["--integrations", "none"]));
    await assertSelection(fixture, []);
    assertInstalled(runInstaller(fixture));
    await assertSelection(fixture, []);
    assert.deepEqual(await runtimeCalls(fixture), [["chat", "nvim"], ["chat", "nvim"]]);
  } finally {
    await dispose(fixture);
  }
});

test("a runtime failure does not replace the last successful choice or its config", async () => {
  const fixture = await scratchInstall();
  try {
    assertInstalled(runInstaller(fixture, ["--integrations", "chat"]));
    await assertSelection(fixture, ["chat"]);
    const [beforeLayout, beforeKeys] = await Promise.all([
      json(join(fixture.app, "layouts", "quartz.json")),
      json(join(fixture.app, "keys.json")),
    ]);

    const failed = runInstaller(fixture, ["--integrations", "both"], {
      QUARTZ_TEST_RUNTIME_FAIL: "chat,nvim",
    });
    assert.notEqual(failed.status, 0, "the fixture should fail the requested runtime update");
    assert.match(failed.stderr, /fixture runtime failure/);
    await assertSelection(fixture, ["chat"]);
    assert.deepEqual(await json(join(fixture.app, "layouts", "quartz.json")), beforeLayout);
    assert.deepEqual(await json(join(fixture.app, "keys.json")), beforeKeys);
    assert.equal((await readdir(fixture.app)).some((name) => name.startsWith(".quartz-install.")), false);

    assertInstalled(runInstaller(fixture));
    await assertSelection(fixture, ["chat"]);
    assert.deepEqual(await runtimeCalls(fixture), [["chat"], ["chat", "nvim"], ["chat"]]);
  } finally {
    await dispose(fixture);
  }
});
