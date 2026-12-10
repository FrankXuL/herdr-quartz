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

  const fixture = `def ensure_runtime(app_home: Path, selected: set[str], repo_root: Path | None = None) -> None:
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
  for (const folder of ["mods", "layouts", "themes", "integrations", "runtime"]) {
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

async function assertSelection(fixture, optionalList) {
  const optional = new Set(optionalList);
  const [state, layout, keys, baseKeys] = await Promise.all([
    json(join(fixture.app, "quartz-integrations.json")),
    json(join(fixture.app, "layouts", "quartz.json")),
    json(join(fixture.app, "keys.json")),
    json(join(fixture.repo, "keys.json")),
  ]);

  assert.deepEqual(state, { integrations: [...optional].sort() });
  const sessions = findNode(layout, "sessions");
  assert.ok(sessions, "Quartz sessions block remains installed");
  assert.equal(sessions.content?.props?.quartzChat, true);
  assert.equal(findNode(findNode(layout, "sidebar"), "view-history")?.content?.mod, "wb-history");
  assert.equal(layout.terminal_menu, "chat-menu");
  const floating = layout.floating ?? [];
  assert.equal(floating.some((entry) => entry.id === "new-chat-commands"), true);
  assert.equal(floating.some((entry) => entry.id === "wb-session-restore"
    && entry.content?.mod === "wb-session-restore"
    && entry.content?.props?.role === "commands"
    && entry.edge === "bottom"
    && entry.align === "center"), true);
  assert.equal(floating.some((entry) => entry.id === "herdr-nvim-sync"), optional.has("nvim"));

  const expectedQuartz = { ...baseKeys["layout:quartz"], ...initialKeys["layout:quartz"] };
  assert.equal(expectedQuartz["cmd-i"], "mod.open:new-chat");
  assert.equal(expectedQuartz["cmd-shift-h"], "wb-tools.history");
  if (optional.has("nvim")) {
    expectedQuartz["cmd-e"] = "mod.open:herdr-nvim";
    expectedQuartz["cmd-o"] = "herdr-nvim.pick";
  }
  assert.deepEqual(keys["layout:quartz"], expectedQuartz);
  assert.deepEqual(keys.global, initialKeys.global);
  assert.deepEqual(keys["layout:other"], initialKeys["layout:other"]);
  assert.deepEqual(Object.keys(keys).sort(), ["global", "layout:other", "layout:quartz", "mod:chat", "mod:ide-editor"]);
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

test("a fresh install enables built-in Chat, places usage-meter bottom-left, and preserves custom key scopes", async () => {
  const fixture = await scratchInstall();
  try {
    assertInstalled(runInstaller(fixture));
    await assertSelection(fixture, []);
    for (const mod of ["wb-history", "wb-session-restore"]) {
      assert.deepEqual(
        await json(join(fixture.app, "mods", mod, "mod.json")),
        await json(join(fixture.repo, "mods", mod, "mod.json")),
        `${mod} is installed as a Quartz-owned mod`,
      );
    }
    assert.equal(await readFile(join(fixture.app, "mods", "wb-history", "history-cli.mjs"), "utf8"),
      await readFile(join(fixture.repo, "mods", "wb-history", "history-cli.mjs"), "utf8"));
    assert.equal(await readFile(join(fixture.app, "mods", "wb-history", "main.js"), "utf8"),
      await readFile(join(fixture.repo, "mods", "wb-history", "main.js"), "utf8"));
    assert.equal(await readFile(join(fixture.app, "mods", "wb-session-restore", "state-cli.mjs"), "utf8"),
      await readFile(join(fixture.repo, "mods", "wb-session-restore", "state-cli.mjs"), "utf8"));
    const toolsSource = await readFile(join(fixture.app, "mods", "wb-tools", "main.js"), "utf8");
    assert.match(toolsSource, /child: "view-history", label: "历史"/);
    assert.match(toolsSource, /c === "history"\) showTool\("view-history"\)/);
    assert.deepEqual(
      await json(join(fixture.app, "mods", "usage-meter", "mod.json")),
      await json(join(fixture.repo, "mods", "usage-meter", "mod.json")),
    );
    assert.equal(
      await readFile(join(fixture.app, "mods", "usage-meter", "LICENSE"), "utf8"),
      await readFile(join(fixture.repo, "mods", "usage-meter", "LICENSE"), "utf8"),
    );
    const layout = await json(join(fixture.app, "layouts", "quartz.json"));
    assert.equal(findNode(layout, "context"), null);
    assert.deepEqual(findNode(findNode(layout, "projects"), "usage")?.content, {
      mod: "usage-meter",
      props: { block: "usage", placement: "sidebar-bottom" },
    });
    const tabsRow = findNode(layout, "tabs-row");
    assert.equal(findNode(tabsRow, "tabs")?.content?.mod, "wb-tabs");
    assert.equal(findNode(tabsRow, "usage"), null);
    assert.deepEqual(await runtimeCalls(fixture), [["chat"]]);
  } finally {
    await dispose(fixture);
  }
});

test("reinstall refreshes Quartz-owned usage-meter while preserving separately installed shared ide-* mods", async () => {
  const fixture = await scratchInstall();
  try {
    const existingShared = join(fixture.app, "mods", "ide-editor");
    await mkdir(existingShared, { recursive: true });
    await writeFile(join(existingShared, "mod.json"), '{"title":"local editor copy"}\n');
    await writeFile(join(existingShared, "local-config.json"), '{"keep":true}\n');

    const existingUsage = join(fixture.app, "mods", "usage-meter");
    await mkdir(existingUsage, { recursive: true });
    await writeFile(join(existingUsage, "mod.json"), '{"title":"stale usage copy"}\n');

    assertInstalled(runInstaller(fixture));
    assert.equal(await readFile(join(existingShared, "mod.json"), "utf8"), '{"title":"local editor copy"}\n');
    assert.equal(await readFile(join(existingShared, "local-config.json"), "utf8"), '{"keep":true}\n');
    assert.deepEqual(
      await json(join(existingUsage, "mod.json")),
      await json(join(fixture.repo, "mods", "usage-meter", "mod.json")),
    );
  } finally {
    await dispose(fixture);
  }
});

test("legacy Chat selection keeps Chat built-in without optional Nvim across plain reinstalls", async () => {
  const fixture = await scratchInstall();
  try {
    assertInstalled(runInstaller(fixture, ["--integrations", "chat"]));
    await assertSelection(fixture, []);
    assertInstalled(runInstaller(fixture));
    await assertSelection(fixture, []);
    assert.deepEqual(await runtimeCalls(fixture), [["chat"], ["chat"]]);
  } finally {
    await dispose(fixture);
  }
});

test("Nvim selection composes Nvim alongside built-in Chat and survives a plain reinstall", async () => {
  const fixture = await scratchInstall();
  try {
    assertInstalled(runInstaller(fixture, ["--integrations", "nvim"]));
    await assertSelection(fixture, ["nvim"]);
    assertInstalled(runInstaller(fixture));
    await assertSelection(fixture, ["nvim"]);
    assert.deepEqual(await runtimeCalls(fixture), [["chat", "nvim"], ["chat", "nvim"]]);
  } finally {
    await dispose(fixture);
  }
});

test("both enables Nvim alongside built-in Chat and none turns Nvim off without losing custom keys", async () => {
  const fixture = await scratchInstall();
  try {
    assertInstalled(runInstaller(fixture, ["--integrations", "both"]));
    await assertSelection(fixture, ["nvim"]);
    assertInstalled(runInstaller(fixture));
    await assertSelection(fixture, ["nvim"]);
    assertInstalled(runInstaller(fixture, ["--integrations", "none"]));
    await assertSelection(fixture, []);
    assertInstalled(runInstaller(fixture));
    await assertSelection(fixture, []);
    assert.deepEqual(await runtimeCalls(fixture), [["chat", "nvim"], ["chat", "nvim"], ["chat"], ["chat"]]);
  } finally {
    await dispose(fixture);
  }
});

test("a runtime failure does not replace the last successful choice or its config", async () => {
  const fixture = await scratchInstall();
  try {
    assertInstalled(runInstaller(fixture, ["--integrations", "none"]));
    await assertSelection(fixture, []);
    const [beforeLayout, beforeKeys] = await Promise.all([
      json(join(fixture.app, "layouts", "quartz.json")),
      json(join(fixture.app, "keys.json")),
    ]);

    const failed = runInstaller(fixture, ["--integrations", "both"], {
      QUARTZ_TEST_RUNTIME_FAIL: "chat,nvim",
    });
    assert.notEqual(failed.status, 0, "the fixture should fail the requested runtime update");
    assert.match(failed.stderr, /fixture runtime failure/);
    await assertSelection(fixture, []);
    assert.deepEqual(await json(join(fixture.app, "layouts", "quartz.json")), beforeLayout);
    assert.deepEqual(await json(join(fixture.app, "keys.json")), beforeKeys);
    assert.equal((await readdir(fixture.app)).some((name) => name.startsWith(".quartz-install.")), false);

    assertInstalled(runInstaller(fixture));
    await assertSelection(fixture, []);
    assert.deepEqual(await runtimeCalls(fixture), [["chat"], ["chat", "nvim"], ["chat"]]);
  } finally {
    await dispose(fixture);
  }
});
