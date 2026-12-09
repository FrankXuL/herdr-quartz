import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  absoluteChatPath,
  openChatMarkdownLink,
  quartzOpenRequest,
  resolveChatFileLink,
} from "../mods/chat/file-links.js";
import { readFile as readTextFile } from "node:fs/promises";

function click(url, context = { cwd: "/workspace/project", home: "/Users/ana" }) {
  const calls = [];
  openChatMarkdownLink(url, context, {
    openFile: (...args) => calls.push(["file", ...args]),
    openUrl: (href) => calls.push(["url", href]),
  });
  return calls;
}

test("Chat Markdown hrefs open relative and absolute files at their line", () => {
  assert.deepEqual(click("./src/main.ts#L24"), [
    ["file", "/workspace/project/./src/main.ts", 24, null],
  ]);
  assert.deepEqual(click("/opt/shared/types.ts:41:6"), [
    ["file", "/opt/shared/types.ts", 41, 6],
  ]);
  assert.deepEqual(click("../notes/plan.md#L12-L14"), [
    ["file", "/workspace/project/../notes/plan.md", 12, null],
  ]);
});

test("file URIs decode encoded spaces and Unicode and preserve line and column", () => {
  assert.deepEqual(click("file:///tmp/Dir%20with%20space/%E6%96%87%E4%BB%B6.ts:9:3"), [
    ["file", "/tmp/Dir with space/文件.ts", 9, 3],
  ]);
  assert.deepEqual(click("file://localhost/var/outside/readme.md#L7"), [
    ["file", "/var/outside/readme.md", 7, null],
  ]);
  assert.equal(resolveChatFileLink("<../My File.ts:8:3>", "/workspace/project").path,
    "/workspace/project/../My File.ts");
});

test("Chat file cards use the existing ide.open event shape and originating space", () => {
  assert.deepEqual(quartzOpenRequest("src/file.ts", 17, 5, {
    space: { id: "space-2", machine: "devbox" },
    cwd: "/workspace/project",
    home: "/Users/ana",
    at: "click-1",
  }), {
    space: "space-2", kind: "file", path: "/workspace/project/src/file.ts", on: "devbox",
    line: 17, column: 5, at: "click-1",
  });
  assert.deepEqual(quartzOpenRequest("/outside/file.ts", 17, null, {
    space: { id: "space-2", machine: null }, cwd: null, at: "click-2",
  }), {
    space: "space-2", kind: "file", path: "/outside/file.ts", on: null, line: 17, at: "click-2",
  });
  assert.equal(quartzOpenRequest("relative.ts", 1, null, { space: { id: "space-2" }, cwd: null }), null);
});

test("Chat Markdown click reaches the actual wb-tabs ide-editor tab consumer", async () => {
  const values = new Map();
  const space = { id: "space-2", machine: "devbox", folder: "/workspace/project", active: false, tabs: [] };
  const commands = [], openedTabs = [];
  const shared = (key) => values.get(key);
  const setShared = (key, value) => values.set(key, value);
  const run = (name, args) => {
    commands.push([name, args]);
    if (name === "space.select") space.active = true;
  };
  let tabNumber = 0;
  const wbSource = await readTextFile(new URL("../mods/wb-tabs/main.js", import.meta.url), "utf8");
  const comment = wbSource.indexOf("// Opens what ide.open asks for");
  const methodStart = wbSource.indexOf("  files(cx) {", comment);
  const methodEnd = wbSource.indexOf("\n  // What the shown tab's file is", methodStart);
  assert.ok(comment >= 0 && methodStart > comment && methodEnd > methodStart);
  const makeFiles = new Function(
    "shared", "spaces", "setShared", "activeSpace", "run", "SHORTCUTS",
    "FILETABS", "DIRTY", "OPEN", "GOTO", "pageLabel", "notify",
    `return ({ ${wbSource.slice(methodStart, methodEnd)} }).files;`,
  );
  const files = makeFiles(
    shared, () => [space], setShared, () => space, run, [],
    "ide.filetabs", "ide.dirty", "ide.open", "ide.goto", () => "changes", () => {},
  );
  const cx = { spawn: (fn) => openedTabs.push(fn), notify: () => {} };
  const ownerCalls = [];
  openChatMarkdownLink("../shared/src/main.ts#L41", { cwd: "/workspace/project", home: null }, {
    openFile: (path, line, column) => {
      ownerCalls.push([path, line, column]);
      values.set("ide.open", quartzOpenRequest(path, line, column, {
        space, cwd: "/workspace/project", at: "chat-click-1",
      }));
    },
    openUrl: (url) => assert.fail(`file link unexpectedly opened as URL: ${url}`),
  });

  const instance = {
    lastOpen: null,
    opening: false,
    syncActive() {},
    async doIt(name, args) { openedTabs.push([name, args]); tabNumber++; return { tab: `editor-${tabNumber}` }; },
  };
  await files.call(instance, cx);
  await openedTabs.shift()(cx);

  assert.deepEqual(ownerCalls, [["/workspace/project/../shared/src/main.ts", 41, null]]);
  const creation = openedTabs.find((entry) => Array.isArray(entry) && entry[0] === "tab.new");
  assert.ok(creation);
  assert.equal(creation[1].mod, "ide-editor");
  assert.equal(creation[1].space, "space-2");
  assert.equal(creation[1].props.path, "/workspace/project/../shared/src/main.ts");
  assert.equal(creation[1].props.on, "devbox");
  assert.equal(creation[1].props.line, 41);
  assert.equal(creation[1].props.column, null);
  assert.ok(commands.some(([name, args]) => name === "tab.select" && args.id === "editor-1"));
});

test("web links, anchors, and unsupported schemes keep native URL opening", () => {
  assert.deepEqual(click("https://example.com/docs#section"), [["url", "https://example.com/docs#section"]]);
  assert.deepEqual(click("#section"), [["url", "#section"]]);
  assert.deepEqual(click("mailto:team@example.com"), [["url", "mailto:team@example.com"]]);
  assert.deepEqual(click("file://server/share/file.ts"), [["url", "file://server/share/file.ts"]]);
  assert.deepEqual(click("./file.ts", { cwd: null }), [["url", "./file.ts"]]);
});

test("relative paths keep symlink-sensitive dot-dot traversal for the filesystem", async () => {
  const root = await mkdtemp(join(tmpdir(), "quartz-chat-link-"));
  try {
    await mkdir(join(root, "a"));
    await mkdir(join(root, "b", "sub"), { recursive: true });
    await writeFile(join(root, "a", "target.txt"), "lexically collapsed target");
    await writeFile(join(root, "b", "target.txt"), "filesystem target");
    await symlink(join(root, "b", "sub"), join(root, "a", "link"), "dir");

    const target = absoluteChatPath("a/link/../target.txt", root);
    assert.equal(target, `${root}/a/link/../target.txt`);
    assert.equal(await readFile(target, "utf8"), "filesystem target");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("vendored Chat source wires markdown and card clicks to the Quartz router", async () => {
  const source = await readFile(new URL("../mods/chat/main.js", import.meta.url), "utf8");
  const rich = await readFile(new URL("../mods/chat/rich.js", import.meta.url), "utf8");
  const cards = await readFile(new URL("../mods/chat/cards.js", import.meta.url), "utf8");
  assert.match(source, /quartzOpenRequest\(path, line, column/);
  assert.match(source, /shared\("layout"\) !== "quartz"\) return cx\.open_url\(url\)/);
  assert.match(source, /setShared\("ide\.open", request\)/);
  assert.match(rich, /on_link_click\(\(url, cx\) => openLink\(url, cx\)\)/);
  assert.match(cards, /c\.openLink\)/);
  assert.match(source, /openInExternalEditor\(/);
});
