import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { absolutePath, fileOpenRequest, localFileUriCandidates } from "../mods/wb-links/request.js";

test("Quartz link requests resolve relative terminal paths against the source cwd", () => {
  assert.equal(absolutePath("src/main.ts", "/work/project"), "/work/project/src/main.ts");
  assert.equal(absolutePath("./src/main.ts", "/work/project"), "/work/project/src/main.ts");
  assert.equal(absolutePath("src\\main.ts", "C:\\work\\project"), "C:\\work\\project\\src\\main.ts");
  assert.equal(absolutePath("/work/project/src/main.ts", "/elsewhere"), "/work/project/src/main.ts");
  assert.equal(absolutePath("a/link/../file", "/work/project"), "/work/project/a/link/../file");
});

test("Quartz path normalization keeps symlink-sensitive parent segments intact", async () => {
  const root = await mkdtemp(join(tmpdir(), "wb-links-path-"));
  try {
    await mkdir(join(root, "a"), { recursive: true });
    await mkdir(join(root, "b", "sub"), { recursive: true });
    await writeFile(join(root, "a", "file"), "a target");
    await writeFile(join(root, "b", "file"), "b target");
    await symlink(join(root, "b", "sub"), join(root, "a", "link"));
    const path = absolutePath("a/link/../file", root);
    assert.equal(await readFile(path, "utf8"), "b target");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Quartz link requests keep native 1-based line and column coordinates", () => {
  assert.deepEqual(fileOpenRequest(
    { kind: "file", raw: "src/main.ts:27:4", path: "src/main.ts", line: 27, column: 4 },
    { space: "space-1", machine: "machine-1", cwd: "/work/project" },
    "click-1",
  ), {
    space: "space-1",
    kind: "file",
    path: "/work/project/src/main.ts",
    on: "machine-1",
    line: 27,
    column: 4,
    at: "click-1",
  });
});

test("Quartz link requests preserve missing-path fallback and file URI coordinate absence", () => {
  assert.equal(fileOpenRequest({ kind: "file", path: null }, { cwd: "/work" }, "click"), null);
  assert.deepEqual(fileOpenRequest(
    { kind: "file", raw: "file:///work/a.ts", path: "/work/a.ts" },
    { space: "space-1", machine: null, cwd: "/elsewhere" },
    "click-2",
  ), {
    space: "space-1",
    kind: "file",
    path: "/work/a.ts",
    on: null,
    at: "click-2",
  });
  assert.equal(fileOpenRequest({ kind: "url", raw: "https://example.com", url: "https://example.com" }, {}, "click"), null);
});

test("local file URI fallback handles line suffixes after checking the exact filename candidate", () => {
  const candidates = localFileUriCandidates("file:///work/name%3A12");
  assert.deepEqual(candidates, [
    { path: "/work/name:12", literalSuffix: true },
    { path: "/work/name", line: 12, literalSuffix: false },
  ]);
  assert.deepEqual(fileOpenRequest(
    { kind: "file", path: null, line: 12 },
    { space: "space-1", machine: null, cwd: "/work" },
    "click-literal",
    { path: candidates[0].path, line: undefined, column: undefined },
  ), {
    space: "space-1",
    kind: "file",
    path: "/work/name:12",
    on: null,
    at: "click-literal",
  });
  assert.deepEqual(localFileUriCandidates("file:///work/name%3A12%3A4"), [
    { path: "/work/name:12:4", literalSuffix: true },
    { path: "/work/name", line: 12, column: 4, literalSuffix: false },
  ]);
  assert.equal(localFileUriCandidates("file:///work/a/link/../file")[0].path, "/work/a/link/../file");
});

test("local file URI fallback reads #Lline anchors and rejects remote or non-file URIs", () => {
  assert.deepEqual(localFileUriCandidates("file:///work/name.ts#L27-L31"), [
    { path: "/work/name.ts", line: 27, literalSuffix: false },
  ]);
  assert.deepEqual(localFileUriCandidates("file://localhost/work/name.ts#L27"), [
    { path: "/work/name.ts", line: 27, literalSuffix: false },
  ]);
  assert.equal(localFileUriCandidates("file://build-host/work/name.ts#L27"), null);
  assert.equal(localFileUriCandidates("https://example.com/work/name.ts#L27"), null);
  assert.equal(localFileUriCandidates("file:///work/name.ts#section"), null);
});
