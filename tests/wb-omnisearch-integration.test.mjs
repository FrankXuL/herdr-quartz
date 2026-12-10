import assert from "node:assert/strict";
import test from "node:test";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const cliPath = fileURLToPath(new URL("../mods/wb-search/omnisearch-cli.mjs", import.meta.url));
const jsonl = (...rows) => `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;

function runCli(args, { home, appHome, env = {} }) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...process.env, HOME: home, HERDR_APP_HOME: appHome, ...env },
    maxBuffer: 1024 * 1024,
  });
}

async function claudeFixture(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wb-omnisearch-home-"));
  const appHome = await mkdtemp(path.join(os.tmpdir(), "wb-omnisearch-app-"));
  t.after(async () => Promise.all([
    rm(home, { recursive: true, force: true }),
    rm(appHome, { recursive: true, force: true }),
  ]));

  const cwd = path.join(home, "project");
  await mkdir(cwd);
  const normalizedCwd = await realpath(cwd);
  const sessionRef = path.join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"), "session-one.jsonl");
  await mkdir(path.dirname(sessionRef), { recursive: true });
  await writeFile(sessionRef, jsonl(
    { type: "user", cwd, message: { content: "Investigate the quartz index refresh" } },
    { type: "assistant", message: { content: [{ type: "text", text: "The unique transcript needle is violet lantern." }] } },
    { type: "custom-title", customTitle: "Quartz index refresh" },
  ));

  return { home, appHome, cwd, normalizedCwd, sessionRef };
}

async function liveFixture(t) {
  const fixture = await claudeFixture(t);
  const chatId = "chat-one";
  const sessionRef = path.join(fixture.home, ".codex", "sessions", "rollout-live-one.jsonl");
  const chats = path.join(fixture.appHome, "data", "herdr-chat", "chats");
  const bin = path.join(fixture.home, "bin");
  await mkdir(chats, { recursive: true });
  await mkdir(bin);
  await writeFile(path.join(chats, `${chatId}.json`), JSON.stringify({
    provider: "codex",
    sessionFile: sessionRef,
    terminal: "keep-live",
  }));
  await writeFile(path.join(bin, "hc"), `#!/bin/sh
case "$1" in
  connect)
    cat >/dev/null
    printf '%s\\n' '{"jsonrpc":"2.0","id":2,"result":{"value":{"spaces":[{"id":"space-one","folder":"/project","tabs":[{"id":"tab-one","name":"Chat tab","root":{"id":"chat-pane","type":"block","children":[],"content":{"mod":"chat","props":{"chat":"chat-one"}}}}]}]}}}'
    ;;
  ls)
    printf '%s\\n' '{"hidden_finished":[],"terminals":[{"address":"keep-live","agent":"codex","cwd":"/project","state":"live","turn":1,"where":"local"},{"address":"excluded-live","agent":"claude","cwd":"/project","state":"live","turn":2,"where":"local"}]}'
    ;;
  get)
    if [ "$2" = "keep-live" ]; then
      printf '%s\\n' '{"address":"keep-live","argv":["node","/app/host.mjs","serve","--chat","chat-one","--provider","codex","--session","${sessionRef}"],"cols":100,"created_ms":10,"cwd":"/project","foreground":{"argv":["codex"],"cwd":"/project","name":"codex","pid":200},"identity":"local","labels":{"herdr-chat.chat":"chat-one","herdr-chat.role":"host"},"name":null,"pid":100,"screen":"recent screen","state":"live","status":"working","status_ms":20,"title":"Live match","turn":1}'
    else
      printf '%s\\n' '{"address":"excluded-live","argv":[],"cols":100,"created_ms":10,"cwd":"/project","foreground":{"argv":[],"cwd":"/project","name":"claude","pid":200},"identity":"local","labels":{},"name":null,"pid":100,"screen":"recent screen","state":"live","status":"working","status_ms":20,"title":"Excluded live","turn":2}'
    fi
    ;;
  read)
    printf '%s\\n' '{"complete":true,"how":"screen","text":"The live output contains violet lantern."}'
    ;;
  *) exit 2 ;;
esac
`);
  await chmod(path.join(bin, "hc"), 0o755);
  await writeFile(path.join(bin, "herdr-app"), `#!/bin/sh
printf '%s\\n' '{"spaces":[{"id":"space-one","name":"Project","active":true,"tabs":[{"id":"tab-one","name":"Terminal","active":true,"terminals":[{"terminal":"keep-live","pane":0,"status":"running","app":"codex","name":"Codex","sub_agents":[]}]}]}]}'
`);
  await chmod(path.join(bin, "herdr-app"), 0o755);
  return { ...fixture, bin, liveSessionRef: sessionRef };
}

test("sessions subcommand filters indexed transcripts and prints a JSON array", async (t) => {
  const fixture = await claudeFixture(t);
  const result = runCli([
    "sessions", "--cwd", fixture.cwd, "--provider", "claude", "--query", "violet lantern", "--limit", "1",
  ], fixture);

  assert.equal(result.status, 0, result.stderr);
  const sessions = JSON.parse(result.stdout);
  assert.ok(Array.isArray(sessions));
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].provider, "claude");
  assert.equal(sessions[0].sessionId, "session-one");
  assert.equal(sessions[0].cwd, fixture.normalizedCwd);
  assert.equal(sessions[0].title, "Quartz index refresh");
});

test("preview subcommand prints the matching session turns as a JSON array", async (t) => {
  const fixture = await claudeFixture(t);
  const result = runCli(["preview", "--provider", "claude", "--ref", fixture.sessionRef], fixture);

  assert.equal(result.status, 0, result.stderr);
  const turns = JSON.parse(result.stdout);
  assert.ok(Array.isArray(turns));
  assert.ok(turns.some((turn) => turn.text?.includes("violet lantern")));
});

test("live subcommand searches live output while excluding the requested address", async (t) => {
  const fixture = await liveFixture(t);

  const result = runCli(["live", "--query", "violet lantern", "--exclude", "excluded-live"], {
    ...fixture,
    env: { PATH: `${fixture.bin}${path.delimiter}${process.env.PATH ?? ""}` },
  });

  assert.equal(result.status, 0, result.stderr);
  const sessions = JSON.parse(result.stdout);
  assert.ok(Array.isArray(sessions));
  const matching = sessions.find((session) => session.addr === "keep-live");
  assert.ok(matching);
  assert.equal(matching.spaceId, "space-one");
  assert.equal(matching.tabId, "tab-one");
  assert.equal(matching.pane, "chat-pane");
  assert.ok(sessions.every((session) => session.addr !== "excluded-live"));
});

test("live exact lookup resolves the requested provider and session ref", async (t) => {
  const fixture = await liveFixture(t);
  const result = runCli([
    "live", "--provider", "codex", "--session-id", "stale-id", "--ref", fixture.liveSessionRef,
  ], {
    ...fixture,
    env: { PATH: `${fixture.bin}${path.delimiter}${process.env.PATH ?? ""}` },
  });

  assert.equal(result.status, 0, result.stderr);
  const sessions = JSON.parse(result.stdout);
  assert.ok(Array.isArray(sessions));
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].addr, "keep-live");
  assert.equal(sessions[0].spaceId, "space-one");
  assert.equal(sessions[0].tabId, "tab-one");
  assert.equal(sessions[0].pane, "chat-pane");
});

test("Quartz layout binds Omni Search without changing other shortcuts", async () => {
  const keys = JSON.parse(await readFile(new URL("../keys.json", import.meta.url), "utf8"));

  assert.equal(keys["layout:quartz"]["ctrl-shift-f"], "wb-titlebar.search-live");
  assert.equal(keys["layout:quartz"]["cmd-shift-f"], "wb-titlebar.search-content");
  assert.deepEqual(Object.fromEntries(Object.entries(keys).filter(([key]) => key.startsWith("mod:"))), {
    "mod:ide-editor": { "cmd-f": "ide-editor.find" },
    "mod:chat": { "cmd-f": "chat.find" },
  });
});

test("Quartz installs search through the wb-search package with its CLI payload", async () => {
  const installer = await readFile(new URL("../scripts/install-quartz.sh", import.meta.url), "utf8");
  const newModules = /^NEW="([^"]+)"/m.exec(installer)?.[1]?.split(/\s+/) ?? [];

  assert.ok(newModules.includes("wb-search"));
  assert.ok(!newModules.includes("wb-omnisearch"));

  for (const file of ["mod.json", "main.js", "common.js", "score.js", "sessions.js", "indexer.mjs", "live.mjs", "omnisearch-cli.mjs"]) {
    const contents = await readFile(new URL(`../mods/wb-search/${file}`, import.meta.url), "utf8");
    assert.ok(contents.length > 0, `wb-search package includes ${file}`);
  }
});
