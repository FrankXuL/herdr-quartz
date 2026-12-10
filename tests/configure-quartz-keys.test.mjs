import assert from "node:assert/strict";
import test from "node:test";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const configure = join(projectRoot, "scripts", "configure-quartz.py");

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

async function writeJson(path, value) {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

async function scratchConfig(initialKeys) {
  const root = await mkdtemp(join(tmpdir(), "quartz-key-config-"));
  const repo = join(root, "repo");
  const app = join(root, "app");
  const stage = join(root, "stage");
  await mkdir(join(repo, "scripts"), { recursive: true });
  await mkdir(join(repo, "layouts"), { recursive: true });
  await mkdir(join(app, "layouts"), { recursive: true });
  await copyFile(join(projectRoot, "keys.json"), join(repo, "keys.json"));
  await copyFile(join(projectRoot, "layouts", "quartz.json"), join(repo, "layouts", "quartz.json"));
  await copyFile(configure, join(repo, "scripts", "configure-quartz.py"));
  await writeFile(join(repo, "scripts", "quartz_runtime.py"), [
    "def ensure_runtime(app_home, selected, repo_root=None):",
    "    return None",
    "",
  ].join("\n"));
  await writeJson(join(app, "keys.json"), initialKeys);
  return { root, repo, app, stage };
}

function runConfigure(command, args) {
  const result = spawnSync("python3", [configure, command, ...args], {
    cwd: projectRoot,
    encoding: "utf8",
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, `configure failed\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  return result;
}

async function installKeys(fixture) {
  runConfigure("prepare", [fixture.repo, fixture.app, "none", fixture.stage]);
  runConfigure("commit", [fixture.app, fixture.stage]);
  return readJson(join(fixture.app, "keys.json"));
}

async function dispose(fixture) {
  await rm(fixture.root, { recursive: true, force: true });
}

test("a fresh install adds Quartz find routes and leaves terminal and global bindings intact", async () => {
  const initialKeys = {
    global: { "cmd-f": "app.palette", "cmd-q": "app.quit" },
    terminal: { "cmd-f": "terminal.search", "cmd-c": "terminal.copy" },
  };
  const fixture = await scratchConfig(initialKeys);
  try {
    const first = await installKeys(fixture);
    assert.equal(first["layout:quartz"]["cmd-f"], "wb-titlebar.noop");
    assert.deepEqual(first["mod:ide-editor"], { "cmd-f": "ide-editor.find" });
    assert.deepEqual(first["mod:chat"], { "cmd-f": "chat.find" });
    assert.deepEqual(first.global, initialKeys.global);
    assert.deepEqual(first.terminal, initialKeys.terminal);

    const second = await installKeys(fixture);
    assert.deepEqual(second, first, "reinstalling leaves the merged key configuration unchanged");
  } finally {
    await dispose(fixture);
  }
});

test("a legacy install preserves custom cmd-f bindings and supplements missing defaults", async () => {
  const initialKeys = {
    global: { "cmd-f": "user.global.find", "cmd-q": "app.quit" },
    terminal: { "cmd-f": "terminal.search", "cmd-c": "terminal.copy" },
    "layout:other": { "cmd-f": "user.other.find" },
    "layout:quartz": {
      "cmd-f": "terminal.search",
      "cmd-p": "user.quartz.files",
      "cmd-shift-m": "user.quartz.mark",
    },
    "mod:ide-editor": { "cmd-f": "terminal.search", "cmd-s": "user.editor.save" },
    "mod:chat": { "cmd-f": "terminal.search", "cmd-k": "user.chat.action" },
    "mod:other": { "cmd-f": "user.mod.find" },
  };
  const fixture = await scratchConfig(initialKeys);
  try {
    const first = await installKeys(fixture);
    assert.equal(first["layout:quartz"]["cmd-f"], "terminal.search");
    assert.equal(first["layout:quartz"]["cmd-p"], "user.quartz.files");
    assert.equal(first["layout:quartz"]["cmd-shift-m"], "user.quartz.mark");
    assert.deepEqual(first["mod:ide-editor"], {
      "cmd-f": "terminal.search",
      "cmd-s": "user.editor.save",
    });
    assert.deepEqual(first["mod:chat"], {
      "cmd-f": "terminal.search",
      "cmd-k": "user.chat.action",
    });
    assert.deepEqual(first.global, initialKeys.global);
    assert.deepEqual(first.terminal, initialKeys.terminal);
    assert.deepEqual(first["layout:other"], initialKeys["layout:other"]);
    assert.deepEqual(first["mod:other"], initialKeys["mod:other"]);

    const second = await installKeys(fixture);
    assert.deepEqual(second, first, "reinstalling a legacy configuration is idempotent");
  } finally {
    await dispose(fixture);
  }
});

test("installing the new search key migrates the old Omni Search default", async () => {
  const initialKeys = {
    "layout:quartz": {
      "ctrl-shift-f": "mod.open:wb-omnisearch",
      "cmd-shift-f": "wb-titlebar.search-content",
      "cmd-p": "user.quartz.files",
    },
  };
  const fixture = await scratchConfig(initialKeys);
  try {
    const keys = await installKeys(fixture);

    assert.equal(keys["layout:quartz"]["ctrl-shift-f"], "wb-titlebar.search-live");
    assert.equal(keys["layout:quartz"]["cmd-shift-f"], "wb-titlebar.search-content");
    assert.equal(keys["layout:quartz"]["cmd-p"], "user.quartz.files");
  } finally {
    await dispose(fixture);
  }
});

test("installing the new search key preserves a user override on the old chord", async () => {
  const initialKeys = {
    "layout:quartz": {
      "ctrl-shift-f": "user.search.command",
    },
  };
  const fixture = await scratchConfig(initialKeys);
  try {
    const keys = await installKeys(fixture);

    assert.equal(keys["layout:quartz"]["ctrl-shift-f"], "user.search.command");
  } finally {
    await dispose(fixture);
  }
});

test("the repository baseline owns mod find bindings and all of its mod chords are synchronized", async () => {
  const baseline = await readJson(join(projectRoot, "keys.json"));
  assert.deepEqual(baseline["mod:ide-editor"], { "cmd-f": "ide-editor.find" });
  assert.deepEqual(baseline["mod:chat"], { "cmd-f": "chat.find" });

  const initialKeys = {
    global: { "cmd-q": "app.quit" },
    terminal: { "cmd-f": "terminal.search", "cmd-c": "terminal.copy" },
    "mod:ide-editor": {
      "cmd-f": "terminal.search",
      "cmd-shift-g": "user.editor.outline",
      "cmd-s": "user.editor.save",
    },
    "mod:chat": { "cmd-f": "terminal.search", "cmd-k": "user.chat.action" },
  };
  const fixture = await scratchConfig(initialKeys);
  try {
    const fixtureBaseline = await readJson(join(fixture.repo, "keys.json"));
    fixtureBaseline["mod:ide-editor"]["cmd-shift-g"] = "ide-editor.outline";
    await writeJson(join(fixture.repo, "keys.json"), fixtureBaseline);

    const keys = await installKeys(fixture);
    assert.deepEqual(keys["mod:ide-editor"], {
      "cmd-f": "terminal.search",
      "cmd-shift-g": "user.editor.outline",
      "cmd-s": "user.editor.save",
    });
    assert.deepEqual(keys["mod:chat"], {
      "cmd-f": "terminal.search",
      "cmd-k": "user.chat.action",
    });
    assert.deepEqual(keys.global, initialKeys.global);
    assert.deepEqual(keys.terminal, initialKeys.terminal);
  } finally {
    await dispose(fixture);
  }
});

test("non-object user mod scopes stay intact while Quartz defaults are installed", async () => {
  const initialKeys = {
    global: { "cmd-q": "app.quit" },
    "mod:ide-editor": "user controls this scope",
    "mod:chat": ["user-controlled"],
  };
  const fixture = await scratchConfig(initialKeys);
  try {
    const keys = await installKeys(fixture);
    assert.equal(keys["mod:ide-editor"], "user controls this scope");
    assert.deepEqual(keys["mod:chat"], ["user-controlled"]);
    assert.deepEqual(keys.global, initialKeys.global);
    assert.equal(keys["layout:quartz"]["cmd-f"], "wb-titlebar.noop");
  } finally {
    await dispose(fixture);
  }
});

test("a previously selected integration's old cmd-f overlay is replaced by the current Quartz default", async () => {
  const fixture = await scratchConfig({
    "layout:quartz": { "cmd-f": "terminal.search" },
  });
  try {
    await mkdir(join(fixture.repo, "integrations", "nvim"), { recursive: true });
    await writeJson(join(fixture.repo, "integrations", "nvim", "keys.json"), {
      "layout:quartz": { "cmd-f": "terminal.search" },
    });
    await writeJson(join(fixture.app, "quartz-integrations.json"), { integrations: ["nvim"] });

    const keys = await installKeys(fixture);
    assert.equal(keys["layout:quartz"]["cmd-f"], "wb-titlebar.noop");
    assert.deepEqual(await readJson(join(fixture.app, "quartz-integrations.json")), { integrations: [] });
  } finally {
    await dispose(fixture);
  }
});
