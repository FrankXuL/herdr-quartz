import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { indexSessions, previewSession, searchSessions } from "../mods/wb-search/indexer.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const jsonl = (...rows) => `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;

function varint(value) {
  const bytes = [];
  let number = BigInt(value);
  while (number > 0x7fn) {
    bytes.push(Number(number & 0x7fn) | 0x80);
    number >>= 7n;
  }
  return Buffer.from([...bytes, Number(number)]);
}

function protoBytes(number, value) {
  const payload = Buffer.from(value);
  return Buffer.concat([varint((number << 3) | 2), varint(payload.length), payload]);
}

async function markUnread(file, mtimeMs) {
  await utimes(file, new Date(0), new Date(mtimeMs));
}

function codexRollout({ id, cwd, text, parentThreadId }) {
  return jsonl(
    { type: "session_meta", payload: { id, cwd, ...(parentThreadId ? { parent_thread_id: parentThreadId } : {}) } },
    { type: "event_msg", payload: { type: "user_message", text } },
  );
}

test("search indexes a Claude transcript across its title, first message, and body", async (t) => {
  assert.ok(await realpath(repoRoot));
  const home = await mkdtemp(path.join(os.tmpdir(), "wb-omnisearch-home-"));
  const appHome = await mkdtemp(path.join(os.tmpdir(), "wb-omnisearch-app-"));
  t.after(async () => Promise.all([
    rm(home, { recursive: true, force: true }),
    rm(appHome, { recursive: true, force: true }),
  ]));

  const cwd = path.join(home, "project");
  await mkdir(cwd);
  const sessionRef = path.join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"), "session-one.jsonl");
  await mkdir(path.dirname(sessionRef), { recursive: true });
  await writeFile(sessionRef, jsonl(
    { type: "user", cwd, message: { content: "Investigate the quartz index refresh" } },
    { type: "assistant", message: { content: [{ type: "text", text: "The unique transcript needle is violet lantern." }] } },
    { type: "custom-title", customTitle: "Quartz index refresh" },
  ));

  const results = await searchSessions({
    appHome,
    home,
    env: {},
    query: "violet lantern",
    provider: "claude",
  });

  assert.equal(results.length, 1);
  assert.equal(results[0].provider, "claude");
  assert.equal(results[0].sessionId, "session-one");
  assert.equal(results[0].sessionRef, sessionRef);
  assert.equal(results[0].cwd, await realpath(cwd));
  assert.equal(results[0].title, "Quartz index refresh");
  assert.match(results[0].snippet, /<mark>violet<\/mark>/i);
  assert.match(results[0].snippet, /<mark>lantern<\/mark>/i);
  assert.deepEqual(await previewSession({ appHome, home, env: {}, provider: "claude", ref: sessionRef }), [
    { role: "user", text: "Investigate the quartz index refresh" },
    { role: "assistant", text: "The unique transcript needle is violet lantern." },
  ]);
});

test("unchanged files are skipped, edits replace indexed text, and deleted sessions disappear", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wb-omnisearch-refresh-home-"));
  const appHome = await mkdtemp(path.join(os.tmpdir(), "wb-omnisearch-refresh-app-"));
  t.after(async () => Promise.all([
    rm(home, { recursive: true, force: true }),
    rm(appHome, { recursive: true, force: true }),
  ]));

  const cwd = path.join(home, "project");
  await mkdir(cwd);
  const sessionRef = path.join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"), "session-two.jsonl");
  await mkdir(path.dirname(sessionRef), { recursive: true });
  const env = {};
  await writeFile(sessionRef, jsonl(
    { type: "user", cwd, message: { content: "Keep the amber compass" } },
  ));

  assert.deepEqual(await indexSessions({ appHome, home, env }), { indexed: 1, updated: 0, skipped: 0, removed: 0 });
  assert.deepEqual(await indexSessions({ appHome, home, env }), { indexed: 0, updated: 0, skipped: 1, removed: 0 });

  await writeFile(sessionRef, jsonl(
    { type: "user", cwd, message: { content: "Replace this with cobalt mountain" } },
  ));
  assert.equal((await searchSessions({ appHome, home, env, query: "amber compass" })).length, 0);
  assert.equal((await searchSessions({ appHome, home, env, query: "cobalt mountain" })).length, 1);

  await rm(sessionRef);
  assert.deepEqual(await indexSessions({ appHome, home, env }), { indexed: 0, updated: 0, skipped: 0, removed: 1 });
  assert.equal((await searchSessions({ appHome, home, env, query: "cobalt mountain" })).length, 0);
});

test("concurrent refresh requests serialize without racing SQLite session inserts", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wb-omnisearch-concurrent-home-"));
  const appHome = await mkdtemp(path.join(os.tmpdir(), "wb-omnisearch-concurrent-app-"));
  t.after(async () => Promise.all([
    rm(home, { recursive: true, force: true }),
    rm(appHome, { recursive: true, force: true }),
  ]));

  const cwd = path.join(home, "project");
  await mkdir(cwd);
  const sessionRef = path.join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"), "concurrent.jsonl");
  await mkdir(path.dirname(sessionRef), { recursive: true });
  await writeFile(sessionRef, jsonl({ type: "user", cwd, message: { content: "serialize inserts" } }));
  const options = { appHome, home, env: {} };

  const [first, second] = await Promise.all([indexSessions(options), indexSessions(options)]);
  assert.equal(first.indexed + second.indexed, 1);
  assert.equal(first.skipped + second.skipped, 1);
  assert.equal((await searchSessions({ ...options, query: "serialize inserts" })).length, 1);
});

test("search indexes all built-in transcript providers and custom providers with supported drivers", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wb-omnisearch-providers-home-"));
  const appHome = await mkdtemp(path.join(os.tmpdir(), "wb-omnisearch-providers-app-"));
  t.after(async () => Promise.all([
    rm(home, { recursive: true, force: true }),
    rm(appHome, { recursive: true, force: true }),
  ]));

  const cwd = path.join(home, "shared-project");
  await mkdir(cwd);
  const env = { EXTRA_SESSION_DIR: path.join(home, "custom-sessions") };
  const uuid = "11111111-2222-3333-4444-555555555555";
  const projectSlug = cwd.replace(/^\/+|\/+$/g, "").replace(/[^a-zA-Z0-9]/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "").toLowerCase();
  const files = {
    claude: path.join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"), "claude.jsonl"),
    codex: path.join(home, ".codex", "sessions", "2026", "12", "10", `rollout-${uuid}.jsonl`),
    agy: path.join(home, ".gemini", "conversations", "aaaaaaaaaaaaaaaaaaaa.db"),
    agyDbOnly: path.join(home, ".gemini", "conversations", "bbbbbbbbbbbbbbbbbbbb.db"),
    pi: path.join(home, ".pi", "agent", "sessions", `--${projectSlug}--`, "pi.jsonl"),
    myflicker: path.join(home, ".myflicker", "projects", projectSlug, "myflicker.jsonl"),
    custom: path.join(env.EXTRA_SESSION_DIR, "--custom-project--", "custom.jsonl"),
  };
  await Promise.all(Object.values(files).map((file) => mkdir(path.dirname(file), { recursive: true })));

  const title = "Searchable fixture title";
  await writeFile(files.claude, jsonl(
    { type: "user", cwd, message: { content: "claude user text" } },
    { type: "assistant", message: { content: [{ type: "text", text: "marble claude marker" }] } },
    { type: "custom-title", customTitle: title },
  ));
  await writeFile(files.codex, jsonl(
    { type: "session_meta", payload: { id: uuid, cwd } },
    { type: "event_msg", payload: { type: "user_message", text: "codex user text" } },
    { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "marble codex marker" }] } },
  ));
  const codexIndexFile = path.join(home, ".codex", "session_index.jsonl");
  await writeFile(codexIndexFile, jsonl({ id: uuid, title }));
  await writeFile(files.pi, jsonl(
    { type: "session", id: "pi-session", cwd, name: title },
    { type: "message", message: { role: "user", content: "pi user text" } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "marble pi marker" }] } },
  ));
  await writeFile(files.myflicker, jsonl(
    { type: "message", role: "user", cwd, text: "myflicker user text" },
    { type: "message", role: "assistant", text: "marble myflicker marker" },
  ));
  const alternateMyflicker = path.join(home, ".codeflicker", "projects", projectSlug, "myflicker.jsonl");
  await mkdir(path.dirname(alternateMyflicker), { recursive: true });
  await writeFile(alternateMyflicker, jsonl({ type: "message", role: "assistant", cwd, text: "alternate duplicate content" }));
  const lockedMyflicker = path.join(path.dirname(files.myflicker), "locked.jsonl");
  await writeFile(lockedMyflicker, jsonl({ type: "message", role: "assistant", text: "lock-derived cwd remains searchable" }));
  await writeFile(path.join(path.dirname(lockedMyflicker), "locked.lock"), JSON.stringify({ cwd, body: "lock metadata secret" }));
  const agyTranscript = path.join(path.dirname(files.agy), "..", "brain", "aaaaaaaaaaaaaaaaaaaa", ".system_generated", "logs", "transcript_full.jsonl");
  await mkdir(path.dirname(agyTranscript), { recursive: true });
  await writeFile(agyTranscript, jsonl(
    { type: "USER_INPUT", cwd, content: "agy user text" },
    { type: "PLANNER_RESPONSE", content: "marble agy marker" },
  ));
  const sqlite = await import("node:sqlite");
  const agyDatabase = new sqlite.DatabaseSync(files.agy);
  agyDatabase.exec("CREATE TABLE steps (idx INTEGER, step_type INTEGER, step_payload BLOB)");
  agyDatabase.close();
  const dbOnly = new sqlite.DatabaseSync(files.agyDbOnly);
  dbOnly.exec("CREATE TABLE steps (idx INTEGER, step_type INTEGER, step_payload BLOB)");
  dbOnly.exec("CREATE TABLE trajectory_metadata_blob (data BLOB)");
  dbOnly.prepare("INSERT INTO steps VALUES (?, ?, ?)").run(0, 14, protoBytes(19, protoBytes(2, "db-only agy request")));
  dbOnly.prepare("INSERT INTO steps VALUES (?, ?, ?)").run(1, 15, protoBytes(20, protoBytes(1, "db-only cobalt needle")));
  dbOnly.prepare("INSERT INTO trajectory_metadata_blob VALUES (?)").run(protoBytes(1, protoBytes(1, pathToFileURL(cwd).href)));
  dbOnly.close();
  await writeFile(files.custom, jsonl(
    { type: "session", id: "custom-session", cwd, name: title },
    { type: "message", message: { role: "user", content: "custom user text" } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "marble custom marker" }] } },
  ));

  const registryFile = path.join(appHome, "data", "quartz", "providers.json");
  await mkdir(path.dirname(registryFile), { recursive: true });
  await writeFile(registryFile, JSON.stringify({ providers: [{
    id: "custom",
    label: "Custom",
    command: "custom-agent",
    transport: "acp",
    history: { driver: "pi-jsonl", rootDir: ".custom/sessions", envRoot: "EXTRA_SESSION_DIR" },
  }] }));

  const results = await searchSessions({ appHome, home, env, query: "marble", cwd });
  assert.deepEqual(new Set(results.map((result) => result.provider)), new Set(["claude", "codex", "agy", "pi", "myflicker", "custom"]));
  assert.equal(results.length, 6);
  assert.equal((await searchSessions({ appHome, home, env, query: "fixture title", cwd, provider: "codex" }))[0].title, title);
  await writeFile(codexIndexFile, jsonl({ id: uuid, title: "Renamed Codex session" }));
  assert.equal((await searchSessions({ appHome, home, env, query: "fixture title", cwd, provider: "codex" })).length, 0);
  assert.equal((await searchSessions({ appHome, home, env, query: "renamed codex", cwd, provider: "codex" }))[0].title, "Renamed Codex session");
  assert.equal((await searchSessions({ appHome, home, env, query: "marble", cwd, provider: "agy" })).length, 1);
  assert.equal((await searchSessions({ appHome, home, env, query: "cobalt needle", cwd, provider: "agy" })).length, 1);
  assert.equal((await searchSessions({ appHome, home, env, query: "lock derived searchable", cwd, provider: "myflicker" })).length, 1);
  assert.equal((await searchSessions({ appHome, home, env, query: "alternate duplicate", cwd, provider: "myflicker" })).length, 0);
  assert.equal((await searchSessions({ appHome, home, env, query: "metadata secret", cwd, provider: "myflicker" })).length, 0);
  assert.equal((await searchSessions({ appHome, home, env, query: "marble", cwd: path.join(home, "missing") })).length, 0);
  assert.deepEqual(await previewSession({ appHome, home, env, provider: "agy", ref: files.agy }), [
    { role: "user", text: "agy user text" },
    { role: "assistant", text: "marble agy marker" },
  ]);
  assert.deepEqual(await previewSession({ appHome, home, env, provider: "agy", ref: files.agyDbOnly }), [
    { role: "user", text: "db-only agy request" },
    { role: "assistant", text: "db-only cobalt needle" },
  ]);
});

test("search matches and highlights title, first message, full body, and cwd with multi-word AND queries", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wb-omnisearch-fields-home-"));
  const appHome = await mkdtemp(path.join(os.tmpdir(), "wb-omnisearch-fields-app-"));
  t.after(async () => Promise.all([
    rm(home, { recursive: true, force: true }),
    rm(appHome, { recursive: true, force: true }),
  ]));

  const cwd = path.join(home, "cwdmarker-project");
  await mkdir(cwd);
  const sessionRef = path.join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"), "fields.jsonl");
  await mkdir(path.dirname(sessionRef), { recursive: true });
  await writeFile(sessionRef, jsonl(
    { type: "user", cwd, message: { content: "firstmarker user request" } },
    { type: "assistant", message: { content: [{ type: "text", text: `bodymarker ${"longtail ".repeat(400)}full transcript content` }] } },
    { type: "custom-title", customTitle: "titlemarker search result" },
  ));
  const options = { appHome, home, env: {}, cwd };

  for (const [query, expected] of [
    ["titlemarker", "titlemarker"],
    ["firstmarker", "firstmarker"],
    ["bodymarker longtail", "bodymarker"],
    ["cwdmarker", "cwdmarker"],
  ]) {
    const results = await searchSessions({ ...options, query, provider: "claude" });
    assert.equal(results.length, 1, `query ${query} should find the session`);
    assert.match(results[0].snippet, new RegExp(`<mark>${expected}</mark>`, "i"));
  }
  assert.equal((await searchSessions({ ...options, query: "bodymarker absentword" })).length, 0);
  assert.equal((await searchSessions({ ...options, query: "full transcript content" })).length, 1, "search includes content beyond the preview text cap");
  assert.equal((await searchSessions({ ...options, query: "bodymarker", provider: "pi" })).length, 0);
  assert.equal((await searchSessions({ ...options, query: "bodymarker", limit: 1 })).length, 1);
});

test("LIKE fallback searches and highlights when sessions_fts is not an FTS5 virtual table", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wb-omnisearch-like-home-"));
  const appHome = await mkdtemp(path.join(os.tmpdir(), "wb-omnisearch-like-app-"));
  t.after(async () => Promise.all([
    rm(home, { recursive: true, force: true }),
    rm(appHome, { recursive: true, force: true }),
  ]));

  const databaseDir = path.join(appHome, "data", "quartz");
  await mkdir(databaseDir, { recursive: true });
  const sqlite = await import("node:sqlite");
  const database = new sqlite.DatabaseSync(path.join(databaseDir, "omnisearch.db"));
  database.exec("CREATE TABLE sessions_fts (title TEXT, first_message TEXT, body TEXT, cwd TEXT)");
  database.close();

  const cwd = path.join(home, "project");
  await mkdir(cwd);
  const sessionRef = path.join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"), "fallback.jsonl");
  await mkdir(path.dirname(sessionRef), { recursive: true });
  await writeFile(sessionRef, jsonl(
    { type: "user", cwd, message: { content: "LIKE amber comet" } },
    { type: "assistant", message: { content: [{ type: "text", text: "the fallback path finds hidden needles" }] } },
  ));

  const results = await searchSessions({ appHome, home, env: {}, query: "LIKE comet" });
  assert.equal(results.length, 1);
  assert.match(results[0].snippet, /<mark>LIKE<\/mark>/i);
  assert.match(results[0].snippet, /<mark>comet<\/mark>/i);
});

test("AGY indexing notices committed WAL changes even when the database file itself is unchanged", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wb-omnisearch-agy-wal-home-"));
  const appHome = await mkdtemp(path.join(os.tmpdir(), "wb-omnisearch-agy-wal-app-"));
  t.after(async () => Promise.all([
    rm(home, { recursive: true, force: true }),
    rm(appHome, { recursive: true, force: true }),
  ]));

  const cwd = path.join(home, "project");
  await mkdir(cwd);
  const sessionRef = path.join(home, ".gemini", "conversations", "cccccccccccccccccccc.db");
  await mkdir(path.dirname(sessionRef), { recursive: true });
  const sqlite = await import("node:sqlite");
  const source = new sqlite.DatabaseSync(sessionRef);
  source.exec("PRAGMA journal_mode = WAL; CREATE TABLE steps (idx INTEGER, step_type INTEGER, step_payload BLOB); CREATE TABLE trajectory_metadata_blob (data BLOB)");
  source.prepare("INSERT INTO steps VALUES (?, ?, ?)").run(0, 14, protoBytes(19, protoBytes(2, "initial wal marker")));
  source.prepare("INSERT INTO trajectory_metadata_blob VALUES (?)").run(protoBytes(1, protoBytes(1, pathToFileURL(cwd).href)));
  t.after(() => source.close());

  assert.equal((await searchSessions({ appHome, home, env: {}, query: "initial wal marker", provider: "agy" })).length, 1);
  const databaseBefore = await stat(sessionRef);
  source.prepare("INSERT INTO steps VALUES (?, ?, ?)").run(1, 15, protoBytes(20, protoBytes(1, `new wal transaction phrase ${"extra content ".repeat(500)}`)));
  const databaseAfter = await stat(sessionRef);
  assert.equal(databaseAfter.size, databaseBefore.size);
  assert.equal(databaseAfter.mtimeMs, databaseBefore.mtimeMs);
  assert.equal((await searchSessions({ appHome, home, env: {}, query: "new wal transaction phrase", provider: "agy" })).length, 1);
});

test("search finds Chinese substrings when FTS5 tokenization cannot split the body naturally", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wb-omnisearch-cjk-home-"));
  const appHome = await mkdtemp(path.join(os.tmpdir(), "wb-omnisearch-cjk-app-"));
  t.after(async () => Promise.all([
    rm(home, { recursive: true, force: true }),
    rm(appHome, { recursive: true, force: true }),
  ]));

  const cwd = path.join(home, "project");
  await mkdir(cwd);
  const sessionRef = path.join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"), "chinese.jsonl");
  await mkdir(path.dirname(sessionRef), { recursive: true });
  await writeFile(sessionRef, jsonl(
    { type: "user", cwd, message: { content: "请检查数据库连接超时" } },
  ));

  const results = await searchSessions({ appHome, home, env: {}, query: "数据库 超时", cwd, provider: "claude" });
  assert.equal(results.length, 1);
  assert.match(results[0].snippet, /<mark>数据库<\/mark>/);
  assert.match(results[0].snippet, /<mark>超时<\/mark>/);
});

test("skipped Codex subagents are cached, hidden, and re-evaluated after edits or deletion", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wb-omnisearch-subagent-home-"));
  const appHome = await mkdtemp(path.join(os.tmpdir(), "wb-omnisearch-subagent-app-"));
  t.after(async () => Promise.all([
    rm(home, { recursive: true, force: true }),
    rm(appHome, { recursive: true, force: true }),
  ]));

  const cwd = path.join(home, "project");
  await mkdir(cwd);
  const id = "11111111-2222-3333-4444-555555555555";
  const sessionRef = path.join(home, ".codex", "sessions", "2026", "12", "10", `rollout-${id}.jsonl`);
  await mkdir(path.dirname(sessionRef), { recursive: true });
  const fixedMtime = new Date("2001-01-01T00:00:00Z");
  const options = { appHome, home, env: {} };
  await writeFile(sessionRef, codexRollout({ id, cwd, text: "hidden subagent phrase" , parentThreadId: "parent-thread" }));
  await utimes(sessionRef, fixedMtime, fixedMtime);
  await indexSessions(options);

  await markUnread(sessionRef, fixedMtime.getTime());
  await indexSessions(options);
  assert.equal((await stat(sessionRef)).atimeMs, 0, "a cached skipped rollout must not be read again");
  assert.deepEqual(await searchSessions({ ...options, query: "hidden subagent phrase" }), []);

  await writeFile(sessionRef, codexRollout({ id, cwd, text: "promoted subagent phrase" }));
  await utimes(sessionRef, fixedMtime, new Date("2001-01-02T00:00:00Z"));
  assert.equal((await searchSessions({ ...options, query: "promoted subagent phrase" })).length, 1);

  const skippedAgain = codexRollout({ id, cwd, text: "hidden after skip phrase", parentThreadId: "parent-thread" });
  await writeFile(sessionRef, skippedAgain);
  await utimes(sessionRef, fixedMtime, new Date("2001-01-03T00:00:00Z"));
  assert.deepEqual(await searchSessions({ ...options, query: "promoted subagent phrase" }), []);
  assert.deepEqual(await searchSessions({ ...options, query: "hidden after skip phrase" }), []);
  const skippedStat = await stat(sessionRef);

  await rm(sessionRef);
  await indexSessions(options);
  const reintroduced = codexRollout({ id, cwd, text: "recreated visible phrase" });
  const padded = `${reintroduced.slice(0, -1).padEnd(skippedStat.size - 1, " ")}\n`;
  assert.equal(Buffer.byteLength(padded), skippedStat.size);
  await writeFile(sessionRef, padded);
  await utimes(sessionRef, fixedMtime, new Date(skippedStat.mtimeMs));
  assert.equal((await searchSessions({ ...options, query: "recreated visible phrase" })).length, 1,
    "deleting the skipped record must clear its cache so a same-size, same-mtime replacement is indexed");
});

test("Codex sidecar title and update time changes update metadata without rereading rollout bodies", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wb-omnisearch-codex-sidecar-home-"));
  const appHome = await mkdtemp(path.join(os.tmpdir(), "wb-omnisearch-codex-sidecar-app-"));
  t.after(async () => Promise.all([
    rm(home, { recursive: true, force: true }),
    rm(appHome, { recursive: true, force: true }),
  ]));

  const cwd = path.join(home, "project");
  await mkdir(cwd);
  const firstId = "11111111-2222-3333-4444-555555555555";
  const secondId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const codexRoot = path.join(home, ".codex");
  const firstRollout = path.join(codexRoot, "sessions", "2026", "12", "10", `rollout-${firstId}.jsonl`);
  const secondRollout = path.join(codexRoot, "sessions", "2026", "12", "10", `rollout-${secondId}.jsonl`);
  const indexFile = path.join(codexRoot, "session_index.jsonl");
  await Promise.all([firstRollout, secondRollout].map((file) => mkdir(path.dirname(file), { recursive: true })));
  await writeFile(firstRollout, codexRollout({ id: firstId, cwd, text: "codex body marker one" }));
  await writeFile(secondRollout, codexRollout({ id: secondId, cwd, text: "codex body marker two" }));
  const oldMtime = new Date("2000-01-01T00:00:00Z");
  await Promise.all([firstRollout, secondRollout].map((file) => utimes(file, oldMtime, oldMtime)));
  const indexRows = (firstTitle, firstUpdatedAt) => jsonl(
    { id: firstId, title: firstTitle, updated_at: firstUpdatedAt },
    { id: secondId, title: "Shared Secondonly", updated_at: "2022-01-01T00:00:00.000Z" },
  );
  await writeFile(indexFile, indexRows("Shared Firstonly", "2021-01-01T00:00:00.000Z"));
  const options = { appHome, home, env: {}, provider: "codex" };

  assert.deepEqual((await searchSessions({ ...options, query: "shared" })).map((row) => row.sessionId), [secondId, firstId]);
  assert.equal((await searchSessions({ ...options, query: "firstonly" }))[0].title, "Shared Firstonly");

  await markUnread(firstRollout, oldMtime.getTime());
  await writeFile(indexFile, indexRows("Shared Newonly", "2023-01-01T00:00:00.000Z"));
  const renamed = await searchSessions({ ...options, query: "shared" });
  assert.deepEqual(renamed.map((row) => row.sessionId), [firstId, secondId], "sidecar updated_at must affect result ordering");
  assert.equal(renamed[0].title, "Shared Newonly");
  assert.deepEqual(await searchSessions({ ...options, query: "firstonly" }), []);
  assert.equal((await searchSessions({ ...options, query: "newonly" }))[0].sessionId, firstId);
  assert.equal((await stat(firstRollout)).atimeMs, 0, "sidecar-only changes must not reread the rollout body");

  await markUnread(firstRollout, oldMtime.getTime());
  await writeFile(indexFile, jsonl({ id: secondId, title: "Shared Secondonly", updated_at: "2022-01-01T00:00:00.000Z" }));
  const afterTitleRemoval = await searchSessions({ ...options, query: "codex body marker" });
  assert.deepEqual(afterTitleRemoval.map((row) => row.sessionId), [secondId, firstId],
    "removing sidecar metadata must clear its title and restore the rollout timestamp");
  assert.deepEqual(await searchSessions({ ...options, query: "newonly" }), []);
  assert.equal((await stat(firstRollout)).atimeMs, 0, "deleting sidecar metadata must not reread the rollout body");
});

test("legacy SQLite records sync Codex sidecar changes through the LIKE fallback", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wb-omnisearch-legacy-home-"));
  const appHome = await mkdtemp(path.join(os.tmpdir(), "wb-omnisearch-legacy-app-"));
  t.after(async () => Promise.all([
    rm(home, { recursive: true, force: true }),
    rm(appHome, { recursive: true, force: true }),
  ]));

  const cwd = path.join(home, "project");
  await mkdir(cwd);
  const id = "12345678-1234-5678-9abc-def012345678";
  const codexRoot = path.join(home, ".codex");
  const sessionRef = path.join(codexRoot, "sessions", "2026", "12", "10", `rollout-${id}.jsonl`);
  const indexFile = path.join(codexRoot, "session_index.jsonl");
  await mkdir(path.dirname(sessionRef), { recursive: true });
  await writeFile(sessionRef, codexRollout({ id, cwd, text: "actual source body text" }));
  const oldMtime = new Date("2000-01-01T00:00:00Z");
  await utimes(sessionRef, oldMtime, oldMtime);
  const sourceStat = await stat(sessionRef);
  await writeFile(indexFile, jsonl({ id, title: "Sidecar Newtitle", updated_at: "2025-01-01T00:00:00.000Z" }));
  const indexStat = await stat(indexFile);

  const sqlite = await import("node:sqlite");
  const databaseDir = path.join(appHome, "data", "quartz");
  await mkdir(databaseDir, { recursive: true });
  const database = new sqlite.DatabaseSync(path.join(databaseDir, "omnisearch.db"));
  database.exec(`
    CREATE TABLE sessions (
      key TEXT PRIMARY KEY, provider TEXT NOT NULL, session_id TEXT NOT NULL, session_ref TEXT NOT NULL,
      cwd TEXT, title TEXT, first_message TEXT, updated_at INTEGER NOT NULL, mtime_ms REAL NOT NULL, size_bytes INTEGER NOT NULL
    );
    CREATE TABLE sessions_fts (title TEXT, first_message TEXT, body TEXT, cwd TEXT);
  `);
  database.prepare(`INSERT INTO sessions
    (key, provider, session_id, session_ref, cwd, title, first_message, updated_at, mtime_ms, size_bytes)
    VALUES (?, 'codex', ?, ?, ?, 'Sidecar Oldtitle', 'legacy first marker', 1609459200000, ?, ?)`)
    .run(`codex|${sessionRef}`, id, sessionRef, await realpath(cwd), Math.max(sourceStat.mtimeMs, indexStat.mtimeMs), sourceStat.size + indexStat.size);
  database.prepare("INSERT INTO sessions_fts (rowid, title, first_message, body, cwd) VALUES (1, ?, ?, ?, ?)")
    .run("Sidecar Oldtitle", "legacy first marker", "legacy stored body marker", await realpath(cwd));
  database.close();
  const options = { appHome, home, env: {}, provider: "codex" };

  await markUnread(sessionRef, oldMtime.getTime());
  assert.equal((await searchSessions({ ...options, query: "newtitle" }))[0].title, "Sidecar Newtitle");
  assert.deepEqual(await searchSessions({ ...options, query: "oldtitle" }), []);
  assert.equal((await searchSessions({ ...options, query: "actual source body" })).length, 1,
    "a legacy row must be reparsed once to migrate its mixed rollout and sidecar signature");
  assert.equal((await searchSessions({ ...options, query: "legacy stored body" })).length, 0);
  assert.notEqual((await stat(sessionRef)).atimeMs, 0, "legacy signature migration reads the rollout once");

  await markUnread(sessionRef, oldMtime.getTime());
  await writeFile(indexFile, "");
  assert.deepEqual(await searchSessions({ ...options, query: "newtitle" }), []);
  assert.equal((await searchSessions({ ...options, query: "actual source body" })).length, 1);
  assert.equal((await stat(sessionRef)).atimeMs, 0, "title removal from a legacy database must not reread the rollout");
});

test("Codex sidecar titles override rollout labels and empty sessions follow title additions and removals", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wb-omnisearch-codex-title-source-home-"));
  const appHome = await mkdtemp(path.join(os.tmpdir(), "wb-omnisearch-codex-title-source-app-"));
  t.after(async () => Promise.all([
    rm(home, { recursive: true, force: true }),
    rm(appHome, { recursive: true, force: true }),
  ]));

  const cwd = path.join(home, "project");
  await mkdir(cwd);
  const namedId = "11111111-2222-3333-4444-555555555555";
  const emptyId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const codexRoot = path.join(home, ".codex");
  const namedRollout = path.join(codexRoot, "sessions", "2026", "12", "10", `rollout-${namedId}.jsonl`);
  const emptyRollout = path.join(codexRoot, "sessions", "2026", "12", "10", `rollout-${emptyId}.jsonl`);
  const indexFile = path.join(codexRoot, "session_index.jsonl");
  await mkdir(path.dirname(namedRollout), { recursive: true });
  await writeFile(namedRollout, jsonl(
    { type: "session_meta", payload: { id: namedId, cwd, name: "Inline Rollout Label" } },
    { type: "event_msg", payload: { type: "user_message", text: "body content for title source" } },
  ));
  await writeFile(emptyRollout, jsonl({ type: "session_meta", payload: { id: emptyId, cwd } }));
  const oldMtime = new Date("2000-01-01T00:00:00Z");
  await Promise.all([namedRollout, emptyRollout].map((file) => utimes(file, oldMtime, oldMtime)));
  const sidecar = (namedTitle, emptyTitle) => jsonl(
    { id: namedId, title: namedTitle, updated_at: "2023-01-01T00:00:00.000Z" },
    { id: emptyId, ...(emptyTitle == null ? {} : { title: emptyTitle }), updated_at: "2023-01-01T00:00:00.000Z" },
  );
  await writeFile(indexFile, sidecar("Global First Label", "Empty Temporary Label"));
  const options = { appHome, home, env: {}, provider: "codex" };

  const firstTitle = await searchSessions({ ...options, query: "global first" });
  assert.equal(firstTitle.length, 1, "the global sidecar title should override the rollout label");
  assert.equal(firstTitle[0].title, "Global First Label");
  await Promise.all([namedRollout, emptyRollout].map((file) => markUnread(file, oldMtime.getTime())));
  await writeFile(indexFile, sidecar("Global Renamed Label", null));
  const renamedTitle = await searchSessions({ ...options, query: "global renamed" });
  assert.equal(renamedTitle.length, 1);
  assert.equal(renamedTitle[0].title, "Global Renamed Label");
  assert.deepEqual(await searchSessions({ ...options, query: "empty temporary" }), []);
  assert.equal((await stat(namedRollout)).atimeMs, 0);
  assert.equal((await stat(emptyRollout)).atimeMs, 0);

  const sqlite = await import("node:sqlite");
  const database = new sqlite.DatabaseSync(path.join(appHome, "data", "quartz", "omnisearch.db"));
  const emptyKey = `codex|${emptyRollout}`;
  const emptyRow = database.prepare("SELECT rowid, is_skipped FROM sessions WHERE key = ?").get(emptyKey);
  assert.equal(emptyRow.is_skipped, 1, "removing the only title should cache the now-empty session as skipped");
  assert.equal(database.prepare("SELECT count(*) AS count FROM sessions_fts WHERE rowid = ?").get(emptyRow.rowid).count, 0);
  database.close();

  await markUnread(emptyRollout, oldMtime.getTime());
  await writeFile(indexFile, sidecar("Global Renamed Label", "Empty Restored Label"));
  const restoredTitle = await searchSessions({ ...options, query: "empty restored" });
  assert.equal(restoredTitle.length, 1);
  assert.equal(restoredTitle[0].title, "Empty Restored Label");
  assert.equal((await stat(emptyRollout)).atimeMs, 0, "adding a title to a cached empty session must not reread the rollout");
});

test("archive indexer strips injected context blocks, heals polluted cached rows, and returns updatedAt", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wb-omnisearch-sanitize-home-"));
  const appHome = await mkdtemp(path.join(os.tmpdir(), "wb-omnisearch-sanitize-app-"));
  t.after(async () => Promise.all([
    rm(home, { recursive: true, force: true }),
    rm(appHome, { recursive: true, force: true }),
  ]));

  const cwd = path.join(home, "repo");
  await mkdir(cwd);
  const claudeDir = path.join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
  const piDir = path.join(home, ".pi", "agent", "sessions", "--sanitized--");
  await Promise.all([mkdir(claudeDir, { recursive: true }), mkdir(piDir, { recursive: true })]);
  const claudeFile = path.join(claudeDir, "claude-reminder.jsonl");
  const piFile = path.join(piDir, "pi-clean.jsonl");
  await writeFile(claudeFile, jsonl(
    { type: "user", cwd, message: { role: "user", content: "<system-reminder>\nSecret hook\n</system-reminder>\n\nHow do I optimize SQLite?" } },
    { type: "assistant", message: { id: "a1", role: "assistant", content: "Use WAL mode." } },
  ));
  await writeFile(piFile, jsonl(
    { type: "session", id: "pi-clean", cwd, name: "Clean session" },
    { type: "message", message: { role: "user", content: "Clean user prompt" } },
  ));
  const oldMtime = new Date("2020-01-01T00:00:00Z");
  await Promise.all([claudeFile, piFile].map((file) => utimes(file, oldMtime, oldMtime)));

  const initial = await searchSessions({ appHome, home, env: {}, query: "" });
  const claudeRow = initial.find((row) => row.sessionRef === claudeFile);
  assert.equal(typeof claudeRow.updatedAt, "number");
  assert.equal(claudeRow.title, null);
  assert.equal(claudeRow.snippet, "How do I optimize SQLite?");
  assert.doesNotMatch(claudeRow.snippet, /<system-reminder>/i);
  assert.deepEqual(await searchSessions({ appHome, home, env: {}, query: "Secret hook" }), []);

  // Simulate an older DB row already poisoned with <system-reminder>, while piFile stays clean.
  const sqlite = await import("node:sqlite");
  const database = new sqlite.DatabaseSync(path.join(appHome, "data", "quartz", "omnisearch.db"));
  database.prepare("UPDATE sessions SET title = ?, first_message = ? WHERE session_ref = ?")
    .run("<system-reminder>poisoned</system-reminder>", "<system-reminder>poisoned</system-reminder>", claudeFile);
  database.close();
  await Promise.all([claudeFile, piFile].map((file) => markUnread(file, oldMtime.getTime())));

  const healed = await searchSessions({ appHome, home, env: {}, query: "optimize SQLite" });
  assert.equal(healed.length, 1);
  assert.doesNotMatch(healed[0].title ?? "", /system-reminder/i);
  assert.doesNotMatch(healed[0].snippet, /system-reminder/i);
  assert.equal((await stat(piFile)).atimeMs, 0, "clean cached sessions are not reread during poisoned-row healing");
});
