import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { execFile as nodeExecFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";

import {
  buildHistoryCommand,
  encodeClaudeProject,
  extractAgyWorkspacePaths,
  listSessions,
  parseAgyTurn,
  parseClaudeTurn,
  parseCodexTurn,
  previewSession,
} from "../mods/wb-history/history-cli.mjs";

const execFile = promisify(nodeExecFile);
const uuid = "11111111-2222-3333-4444-555555555555";
const failAgy = async () => ({ code: 1, stdout: "", stderr: "agy unavailable in fixture" });
const claudeProject = (cwd) => cwd.replace(/[^A-Za-z0-9]/g, "-");
const line = (value) => JSON.stringify(value);

function varint(value) {
  const bytes = [];
  let number = BigInt(value);
  while (number > 0x7fn) {
    bytes.push(Number(number & 0x7fn) | 0x80);
    number >>= 7n;
  }
  bytes.push(Number(number));
  return Buffer.from(bytes);
}

function protoBytes(number, value) {
  const payload = Buffer.from(value);
  return Buffer.concat([varint((number << 3) | 2), varint(payload.length), payload]);
}

function protoVarint(number, value) {
  return Buffer.concat([varint(number << 3), varint(value)]);
}

function agyWorkspaceBlob(cwd) {
  return protoBytes(1, protoBytes(1, Buffer.from(pathToFileURL(cwd).href)));
}

async function mkdirFor(file) {
  await mkdir(dirname(file), { recursive: true });
}

test("list indexes Claude sessions for the exact normalized cwd and keeps chat-runtime refs", async () => {
  const home = await mkdtemp(join(tmpdir(), "wb-history-claude-"));
  try {
    const cwd = join(home, "project-name");
    const collisionCwd = join(home, "project_name");
    const normalizedCwd = await realpath(await mkdir(cwd).then(() => cwd));
    const normalizedCollisionCwd = await realpath(await mkdir(collisionCwd).then(() => collisionCwd));
    const project = join(home, ".claude", "projects", claudeProject(normalizedCwd));
    const ref = join(project, `${uuid}.jsonl`);
    const collisionRef = join(project, "22222222-2222-3333-4444-555555555555.jsonl");
    await mkdir(project, { recursive: true });
    await writeFile(ref, [
      line({ type: "user", cwd: normalizedCwd, message: { role: "user", content: "Implement the history picker" } }),
      line({ type: "assistant", cwd: normalizedCwd, message: { id: "answer-1", content: [{ type: "text", text: "I will inspect the session files." }] } }),
      line({ type: "assistant", cwd: normalizedCwd, isSidechain: true, message: { id: "agent-1", content: [{ type: "text", text: "private agent text" }] } }),
      line({ type: "custom-title", customTitle: "History picker" }),
      "",
    ].join("\n"));
    await writeFile(collisionRef, line({ type: "user", cwd: normalizedCollisionCwd, message: { content: "A different encoded-cwd collision" } }));
    await utimes(ref, 1_800_000_000, 1_800_000_000);

    const sessions = await listSessions({ cwd, provider: "claude", home, runCommand: failAgy });
    assert.equal(sessions.length, 1);
    assert.deepEqual(sessions[0], {
      id: uuid,
      provider: "claude",
      cwd: normalizedCwd,
      title: "History picker",
      firstMessage: "Implement the history picker",
      updatedAt: 1_800_000_000_000,
      messageCount: 2,
      sessionRef: ref,
    });

    const preview = await previewSession({ provider: "claude", ref, turns: 8, home });
    assert.deepEqual(preview, {
      provider: "claude",
      ref,
      turns: [
        { role: "user", text: "Implement the history picker" },
        { role: "assistant", text: "I will inspect the session files." },
      ],
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Codex recursively indexes rollouts, applies session_index metadata, and excludes other cwd and agent rows", async () => {
  const home = await mkdtemp(join(tmpdir(), "wb-history-codex-"));
  try {
    const cwd = join(home, "project");
    const otherCwd = join(home, "other");
    await Promise.all([mkdir(cwd), mkdir(otherCwd)]);
    const normalizedCwd = await realpath(cwd);
    const normalizedOtherCwd = await realpath(otherCwd);
    const codexRoot = join(home, ".codex");
    const nested = join(codexRoot, "sessions", "2026", "08", "11");
    const ref = join(nested, `rollout-2026-08-11T12-13-14-${uuid}.jsonl`);
    const otherRef = join(codexRoot, "sessions", "2026", "08", "10", "nested", "rollout-2026-08-10T10-00-00-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jsonl");
    await Promise.all([mkdirFor(ref), mkdirFor(otherRef)]);
    await writeFile(ref, [
      line({ type: "session_meta", payload: { cwd: normalizedCwd } }),
      line({ type: "response_item", turn_id: "turn-1", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>ignore this</environment_context>" }, { type: "input_text", text: "Find the matching Codex session" }] } }),
      line({ type: "event_msg", payload: { type: "user_message", turn_id: "turn-1", text: "Find the matching Codex session" } }),
      line({ type: "response_item", payload: { type: "message", role: "assistant", turn_id: "turn-1", content: [{ type: "output_text", text: "This is the matching session." }] } }),
      line({ type: "response_item", turn_id: "turn-2", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>also ignore this</environment_context>" }, { type: "input_text", text: "Find the matching Codex session" }] } }),
      line({ type: "event_msg", payload: { type: "user_message", turn_id: "turn-2", text: "Find the matching Codex session" } }),
      line({ type: "response_item", payload: { type: "message", role: "assistant", recipient: "agent:reviewer", content: [{ type: "output_text", text: "agent-only text" }] } }),
      "",
    ].join("\n"));
    await writeFile(otherRef, [
      line({ type: "session_meta", payload: { cwd: normalizedOtherCwd } }),
      line({ type: "event_msg", payload: { type: "user_message", text: "Do not include this session" } }),
      "",
    ].join("\n"));
    await writeFile(join(codexRoot, "session_index.jsonl"), [
      line({ id: uuid, updated_at: "2026-08-11T15:20:00.000Z", thread_name: "Indexed Codex title" }),
      line({ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", updated_at: "2026-08-10T11:00:00.000Z" }),
      "",
    ].join("\n"));
    await utimes(ref, Date.parse("2026-08-11T15:30:00.000Z") / 1000, Date.parse("2026-08-11T15:30:00.000Z") / 1000);

    const sessions = await listSessions({ cwd, provider: "codex", home, runCommand: failAgy });
    assert.equal(sessions.length, 1);
    assert.deepEqual(sessions[0], {
      id: uuid,
      provider: "codex",
      cwd: normalizedCwd,
      title: "Indexed Codex title",
      firstMessage: "Find the matching Codex session",
      updatedAt: Date.parse("2026-08-11T15:30:00.000Z"),
      messageCount: 3,
      sessionRef: ref,
    });

    const preview = await previewSession({ provider: "codex", ref, turns: 8, home });
    assert.deepEqual(preview.turns, [
      { role: "user", text: "Find the matching Codex session" },
      { role: "assistant", text: "This is the matching session." },
      { role: "user", text: "Find the matching Codex session" },
    ]);

    const fallbackRef = join(nested, "rollout-2026-08-11T12-20-00-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jsonl");
    await writeFile(fallbackRef, [
      line({ type: "response_item", payload: { type: "message", role: "user", content: [
        { type: "input_text", text: "<environment_context>scoped project metadata</environment_context>" },
        { type: "input_text", text: "<AGENTS.md>repository rules</AGENTS.md>" },
        { type: "input_text", text: "Use the transcript-only fallback" },
      ] } }),
      line({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Fallback transcript loaded." }] } }),
      "",
    ].join("\n"));
    const fallback = await previewSession({ provider: "codex", ref: fallbackRef, turns: 8, home });
    assert.deepEqual(fallback.turns, [
      { role: "user", text: "Use the transcript-only fallback" },
      { role: "assistant", text: "Fallback transcript loaded." },
    ]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Codex strips leading injected prompt wrappers but keeps later examples and ignores template-only users", async () => {
  const home = await mkdtemp(join(tmpdir(), "wb-history-codex-wrappers-"));
  try {
    const cwd = join(home, "project");
    await mkdir(cwd);
    const normalizedCwd = await realpath(cwd);
    const id = "88888888-2222-3333-4444-555555555555";
    const rollout = join(home, ".codex", "sessions", "2026", "12", "09", `rollout-2026-12-09T10-00-00-${id}.jsonl`);
    await mkdirFor(rollout);

    const injected = [
      "# AGENTS.md instructions for /Users/example/project",
      "",
      "<INSTRUCTIONS>",
      "Repository agent rules belong here.",
      "</INSTRUCTIONS>",
      "",
      "<permissions instructions>",
      "Permission metadata belongs here.",
      "</permissions instructions>",
    ].join("\n");
    const wrapped = [
      "<environment_context>cwd metadata</environment_context>",
      "<AGENTS.md>another injected rule block</AGENTS.md>",
      injected,
      "Actual request: please review my transcript.",
    ].join("\n\n");
    const laterSyntax = [
      "Explain these literal examples:",
      "<environment_context>quoted context syntax</environment_context>",
      "<AGENTS.md>quoted agent syntax</AGENTS.md>",
      injected,
    ].join("\n\n");
    const templateOnly = [
      "<environment_context>cwd metadata</environment_context>",
      "<AGENTS.md>another injected rule block</AGENTS.md>",
      injected,
    ].join("\n\n");
    await writeFile(rollout, [
      line({ type: "session_meta", payload: { cwd: normalizedCwd } }),
      line({ type: "event_msg", payload: { type: "user_message", turn_id: "turn-1", text: templateOnly } }),
      line({ type: "event_msg", payload: { type: "user_message", turn_id: "turn-2", text: wrapped } }),
      line({ type: "event_msg", payload: { type: "user_message", turn_id: "turn-3", text: laterSyntax } }),
      line({ type: "response_item", payload: { type: "message", role: "assistant", turn_id: "turn-3", content: [{ type: "output_text", text: "I can explain the examples." }] } }),
      "",
    ].join("\n"));

    const sessions = await listSessions({ cwd, provider: "codex", home, runCommand: failAgy });
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].title, null);
    assert.equal(sessions[0].firstMessage, "Actual request: please review my transcript.");
    assert.equal(sessions[0].messageCount, 3, "template-only records are ignored");

    const preview = await previewSession({ provider: "codex", ref: rollout, turns: 8, home });
    assert.deepEqual(preview.turns, [
      { role: "user", text: "Actual request: please review my transcript." },
      { role: "user", text: laterSyntax },
      { role: "assistant", text: "I can explain the examples." },
    ]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Agy lists two historical cwd-mapped sessions, excludes a foreign workspace, and previews without agent rows", async () => {
  const home = await mkdtemp(join(tmpdir(), "wb-history-agy-"));
  try {
    const cwd = join(home, "project");
    const otherCwd = join(home, "foreign-project");
    await Promise.all([mkdir(cwd), mkdir(otherCwd)]);
    const normalizedCwd = await realpath(cwd);
    const normalizedOtherCwd = await realpath(otherCwd);
    const profile = join(home, ".gemini", "antigravity-cli");
    const olderId = "22222222-2222-3333-4444-555555555555";
    const foreignId = "33333333-2222-3333-4444-555555555555";
    const ref = join(profile, "conversations", `${uuid}.db`);
    const olderRef = join(profile, "conversations", `${olderId}.db`);
    const foreignRef = join(profile, "conversations", `${foreignId}.db`);
    const transcript = join(profile, "brain", uuid, ".system_generated", "logs", "transcript_full.jsonl");
    await Promise.all([mkdirFor(ref), mkdirFor(olderRef), mkdirFor(foreignRef), mkdirFor(transcript), mkdir(join(profile, "cache"), { recursive: true })]);
    await writeFile(join(profile, "cache", "last_conversations.json"), JSON.stringify({ [normalizedCwd]: olderId }));
    await writeFile(join(profile, "history.jsonl"), [
      line({ conversationId: uuid, workspace: normalizedCwd, display: "Initial Agy request", timestamp: 1_800_000_100 }),
      line({ conversationId: uuid, workspace: normalizedCwd, display: "Latest Agy request", timestamp: 1_800_000_300 }),
      line({ conversationId: olderId, workspace: normalizedCwd, display: "Earlier Agy conversation", timestamp: 1_800_000_200 }),
      line({ conversationId: foreignId, workspace: normalizedOtherCwd, display: "Foreign Agy conversation", timestamp: 1_800_000_400 }),
      "",
    ].join("\n"));
    await Promise.all([ref, olderRef, foreignRef].map((file) => writeFile(file, "SQLite format 3\0fixture")));
    await writeFile(transcript, [
      line({ type: "USER_INPUT", content: "<USER_REQUEST>Summarize the local Agy history</USER_REQUEST><USER_SETTINGS_CHANGE>ignore this" }),
      line({ type: "PLANNER_RESPONSE", content: "The cached conversation has a matching workspace." }),
      line({ type: "SYSTEM_MESSAGE", content: "Do not preview agent output", sender: "subagent-1" }),
      "",
    ].join("\n"));

    const sessions = await listSessions({ cwd, provider: "agy", home, runCommand: failAgy });
    assert.deepEqual(sessions.map((session) => session.id), [uuid, olderId]);
    assert.ok(sessions.every((session) => session.provider === "agy" && session.cwd === normalizedCwd));
    assert.equal(sessions[0].firstMessage, "Summarize the local Agy history");
    assert.equal(sessions[0].messageCount, 2);
    assert.equal(sessions[0].sessionRef, ref);
    assert.equal(sessions[0].title, "Latest Agy request");
    assert.equal(sessions[1].title, "Earlier Agy conversation");
    assert.equal(sessions[1].firstMessage, "Earlier Agy conversation");
    assert.equal(sessions[1].messageCount, null, "a DB-backed session remains listed without a local preview transcript");
    assert.equal(sessions.some((session) => session.id === foreignId), false);

    const preview = await previewSession({ provider: "agy", ref, turns: 8, home });
    assert.deepEqual(preview, {
      provider: "agy",
      ref,
      turns: [
        { role: "user", text: "Summarize the local Agy history" },
        { role: "assistant", text: "The cached conversation has a matching workspace." },
      ],
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Agy global CLI metadata enriches only locally cwd-mapped sessions and has a timeout", async () => {
  const home = await mkdtemp(join(tmpdir(), "wb-history-agy-cli-"));
  try {
    const cwd = join(home, "project");
    await mkdir(cwd);
    const normalizedCwd = await realpath(cwd);
    const profile = join(home, ".gemini", "antigravity-cli");
    const ref = join(profile, "conversations", `${uuid}.db`);
    const transcript = join(profile, "brain", uuid, ".system_generated", "logs", "transcript_full.jsonl");
    await Promise.all([mkdirFor(ref), mkdirFor(transcript), mkdir(join(profile, "cache"), { recursive: true })]);
    await writeFile(join(profile, "cache", "last_conversations.json"), JSON.stringify({ [normalizedCwd]: uuid }));
    await writeFile(ref, "SQLite format 3\0fixture");
    await writeFile(transcript, line({ type: "USER_INPUT", content: "<USER_REQUEST>CLI discovered this history</USER_REQUEST>" }));
    let commandArgs;
    let commandOptions;
    const runCommand = async (command, args, options) => {
      assert.equal(command, "agy");
      commandArgs = args;
      commandOptions = options;
      return {
        code: 0,
        stdout: `Saved conversations: 1\nID                                    SIZE     MODIFIED          STATUS  TITLE\n${uuid}  81.3 MB  2026-11-20 14:30  idle    Agy title from CLI\n`,
        stderr: "",
      };
    };

    const sessions = await listSessions({ cwd, provider: "agy", home, runCommand });
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].title, "Agy title from CLI");
    assert.ok(sessions[0].updatedAt >= Date.parse("2026-11-20T14:30:00Z"));
    assert.deepEqual(commandArgs, ["conversations", "list", "--sort", "age", "--limit", "0"]);
    assert.deepEqual(commandOptions, { cwd: normalizedCwd, timeout: 2500 });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Agy SQLite metadata maps conversation databases to exact workspaces across profiles", async (t) => {
  const sqlite = await import("node:sqlite").catch(() => null);
  if (!sqlite?.DatabaseSync) {
    t.skip("node:sqlite is unavailable; local history.jsonl/cache tests cover the fallback");
    return;
  }
  const home = await mkdtemp(join(tmpdir(), "wb-history-agy-db-"));
  try {
    const cwd = join(home, "project");
    const foreignCwd = join(home, "foreign-project");
    await Promise.all([mkdir(cwd), mkdir(foreignCwd)]);
    const normalizedCwd = await realpath(cwd);
    const normalizedForeignCwd = await realpath(foreignCwd);
    const geminiRoot = join(home, ".gemini");
    const selectedProfile = join(geminiRoot, "antigravity-cli");
    const foreignProfile = join(geminiRoot, "antigravity");
    const metadataId = "44444444-2222-3333-4444-555555555555";
    const foreignId = "55555555-2222-3333-4444-555555555555";
    const selectedDb = join(selectedProfile, "conversations", `${metadataId}.db`);
    const foreignDb = join(foreignProfile, "conversations", `${foreignId}.db`);
    await Promise.all([mkdirFor(selectedDb), mkdirFor(foreignDb)]);
    for (const [file, workspace] of [[selectedDb, normalizedCwd], [foreignDb, normalizedForeignCwd]]) {
      const db = new sqlite.DatabaseSync(file);
      db.exec("CREATE TABLE trajectory_metadata_blob (id TEXT, data BLOB)");
      db.prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)").run("main", agyWorkspaceBlob(workspace));
      db.close();
    }

    const paths = extractAgyWorkspacePaths(agyWorkspaceBlob(normalizedCwd));
    assert.deepEqual(paths, [normalizedCwd]);
    const sessions = await listSessions({ cwd, provider: "agy", home, runCommand: failAgy });
    assert.deepEqual(sessions.map((session) => session.id), [metadataId]);
    assert.equal(sessions[0].cwd, normalizedCwd);
    assert.equal(sessions[0].sessionRef, selectedDb);
    assert.equal(sessions[0].messageCount, null, "a workspace-mapped DB remains listable without transcript JSONL");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Agy DB-only preview extracts allowlisted visible turns and falls back to history display", async (t) => {
  const sqlite = await import("node:sqlite").catch(() => null);
  if (!sqlite?.DatabaseSync) {
    t.skip("node:sqlite is unavailable; DB-only preview requires SQLite support");
    return;
  }
  const home = await mkdtemp(join(tmpdir(), "wb-history-agy-db-preview-"));
  try {
    const profile = join(home, ".gemini", "antigravity-cli");
    const id = "66666666-2222-3333-4444-555555555555";
    const fallbackId = "77777777-2222-3333-4444-555555555555";
    const ref = join(profile, "conversations", `${id}.db`);
    const fallbackRef = join(profile, "conversations", `${fallbackId}.db`);
    await Promise.all([mkdirFor(ref), mkdirFor(fallbackRef)]);
    await writeFile(join(profile, "history.jsonl"), [
      line({ conversationId: id, display: "Agy original display fallback" }),
      line({ conversationId: fallbackId, display: "History display fallback" }),
      "",
    ].join("\n"));

    const databaseStep = (type, ...fields) => Buffer.concat([
      protoVarint(1, type),
      protoVarint(4, 3),
      ...fields,
    ]);
    const db = new sqlite.DatabaseSync(ref);
    db.exec("CREATE TABLE steps (idx INTEGER, step_type INTEGER, step_payload BLOB)");
    const insert = db.prepare("INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)");
    insert.run(0, 14, databaseStep(14,
      protoBytes(19, Buffer.concat([
        protoBytes(2, "<USER_REQUEST>Visible database user</USER_REQUEST><USER_SETTINGS_CHANGE>omit settings</USER_SETTINGS_CHANGE>"),
        protoBytes(3, protoBytes(1, "wrong alternate text")),
        protoBytes(12, "tool and internal user metadata"),
      ])),
      protoBytes(20, protoBytes(1, "not a user field")),
    ));
    insert.run(1, 15, databaseStep(15,
      protoBytes(20, Buffer.concat([
        protoBytes(1, "Visible database assistant"),
        protoBytes(3, "private thinking must not appear"),
        protoBytes(7, protoBytes(1, "tool call must not appear")),
        protoBytes(8, "duplicate and unselected field"),
      ])),
    ));
    insert.run(2, 14, databaseStep(14,
      protoBytes(19, protoBytes(3, protoBytes(1, "<USER_REQUEST>Visible alternate user</USER_REQUEST>"))),
    ));
    insert.run(3, 15, databaseStep(15,
      protoBytes(20, Buffer.concat([
        protoBytes(1, "Visible alternate assistant"),
        protoBytes(3, "hidden reasoning"),
        protoBytes(7, protoBytes(1, "hidden tool output")),
      ])),
    ));
    insert.run(4, 101, databaseStep(101,
      protoBytes(20, protoBytes(1, "internal non-chat row")),
    ));
    db.close();

    const fallbackDb = new sqlite.DatabaseSync(fallbackRef);
    fallbackDb.exec("CREATE TABLE steps (idx INTEGER, step_type INTEGER, step_payload BLOB)");
    fallbackDb.prepare("INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)").run(0, 15, databaseStep(15,
      protoBytes(20, Buffer.concat([
        protoBytes(3, "private thinking must not be used as a preview"),
        protoBytes(7, protoBytes(1, "hidden tool output")),
      ])),
    ));
    fallbackDb.close();

    const preview = await previewSession({ provider: "agy", ref, turns: 8, home });
    assert.deepEqual(preview.turns, [
      { role: "user", text: "Visible database user" },
      { role: "assistant", text: "Visible database assistant" },
      { role: "user", text: "Visible alternate user" },
      { role: "assistant", text: "Visible alternate assistant" },
    ]);

    const fallback = await previewSession({ provider: "agy", ref: fallbackRef, turns: 8, home });
    assert.deepEqual(fallback.turns, [
      { role: "user", text: "History display fallback" },
    ]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("pure provider parsers filter agent rows and Claude long-path encoding matches runtime", () => {
  const longCwd = `/project/${"a".repeat(220)}`;
  const expected = `${longCwd.replace(/[^A-Za-z0-9]/g, "-").slice(0, 200)}-${createHash("sha256").update(longCwd).digest("hex").slice(0, 8)}`;
  assert.equal(encodeClaudeProject(longCwd), expected);
  assert.deepEqual(parseClaudeTurn({ type: "user", message: { content: "hello" } }), { role: "user", text: "hello" });
  assert.equal(parseClaudeTurn({ type: "assistant", isSidechain: true, message: { content: [{ type: "text", text: "agent" }] } }), null);
  assert.equal(parseCodexTurn({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>wrapped</environment_context>fallback" }] } }).text, "fallback");
  assert.equal(parseCodexTurn({ type: "event_msg", payload: { type: "user_message", text: "real request" } }).source, "event");
  assert.equal(parseAgyTurn({ type: "SYSTEM_MESSAGE", sender: "subagent", content: "agent result" }), null);
  assert.deepEqual(parseAgyTurn({ type: "USER_INPUT", content: "<USER_REQUEST>actual prompt</USER_REQUEST>" }), { role: "user", text: "actual prompt" });
});

test("list filters and sorts recent sessions, preview truncates turns, and CLI list emits an array", async () => {
  const home = await mkdtemp(join(tmpdir(), "wb-history-cli-"));
  try {
    const cwd = join(home, "project");
    await mkdir(cwd);
    const normalizedCwd = await realpath(cwd);
    const project = join(home, ".claude", "projects", claudeProject(normalizedCwd));
    const ref = join(project, `${uuid}.jsonl`);
    await mkdir(project, { recursive: true });
    await writeFile(ref, [
      line({ type: "user", cwd: normalizedCwd, message: { content: "Return a long preview" } }),
      line({ type: "assistant", cwd: normalizedCwd, message: { id: "long-answer", content: [{ type: "text", text: "x".repeat(1800) }] } }),
      "",
    ].join("\n"));
    await utimes(ref, 1_800_000_010, 1_800_000_010);

    const filtered = await listSessions({ cwd, provider: "claude", limit: 1, query: "LONG PREVIEW", home, runCommand: failAgy });
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].id, uuid);
    const preview = await previewSession({ provider: "claude", ref, turns: 1, home });
    assert.equal(preview.turns.length, 1);
    assert.equal(preview.turns[0].text.length, 1600);
    assert.ok(preview.turns[0].text.endsWith("…"));

    const command = buildHistoryCommand("list", ["--cwd", cwd, "--provider", "claude"], { node: "node", script: "/app/history-cli.mjs" });
    assert.deepEqual(command, { command: "node", args: ["/app/history-cli.mjs", "list", "--cwd", cwd, "--provider", "claude"] });
    const { stdout } = await execFile(process.execPath, [
      new URL("../mods/wb-history/history-cli.mjs", import.meta.url).pathname,
      "list", "--cwd", cwd, "--provider", "claude",
    ], { env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") } });
    assert.ok(Array.isArray(JSON.parse(stdout)));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("listSessions excludes Codex subagent rollouts, Claude agent-*.jsonl, and empty 0-message unnamed sessions", async () => {
  const home = await mkdtemp(join(tmpdir(), "wb-history-filter-unnamed-"));
  try {
    const cwd = join(home, "project");
    await mkdir(cwd);
    const normalizedCwd = await realpath(cwd);

    // Codex sessions: 2 real (1 titled, 1 untitled with firstMessage) + 3 subagents + 1 empty
    const codexSessionsDir = join(home, ".codex", "sessions", "2026", "12", "09");
    await mkdir(codexSessionsDir, { recursive: true });
    const parentId = "aaaaaaaa-1111-4111-8111-111111111111";
    const codexTitledRef = join(codexSessionsDir, `rollout-2026-12-09T10-00-00-${parentId}.jsonl`);
    const codexUntitledRef = join(codexSessionsDir, "rollout-2026-12-09T10-01-00-bbbbbbbb-2222-4222-8222-222222222222.jsonl");
    const codexSubParentRef = join(codexSessionsDir, "rollout-2026-12-09T10-02-00-cccccccc-3333-4333-8333-333333333333.jsonl");
    const codexSubSourceRef = join(codexSessionsDir, "rollout-2026-12-09T10-03-00-dddddddd-4444-4444-8444-444444444444.jsonl");
    const codexSubSessionIdRef = join(codexSessionsDir, "rollout-2026-12-09T10-04-00-eeeeeeee-5555-4555-8555-555555555555.jsonl");
    const codexEmptyRef = join(codexSessionsDir, "rollout-2026-12-09T10-05-00-ffffffff-6666-4666-8666-666666666666.jsonl");

    await Promise.all([
      writeFile(codexTitledRef, [
        line({ type: "session_meta", payload: { id: parentId, cwd: normalizedCwd, title: "Top-level titled Codex" } }),
        line({ type: "event_msg", payload: { type: "user_message", text: "Top-level prompt 1" } }),
        "",
      ].join("\n")),
      writeFile(codexUntitledRef, [
        line({ type: "session_meta", payload: { id: "bbbbbbbb-2222-4222-8222-222222222222", cwd: normalizedCwd } }),
        line({ type: "event_msg", payload: { type: "user_message", text: "Top-level untitled prompt" } }),
        "",
      ].join("\n")),
      writeFile(codexSubParentRef, [
        line({ type: "session_meta", payload: { id: "cccccccc-3333-4333-8333-333333333333", parent_thread_id: parentId, cwd: normalizedCwd } }),
        line({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Subagent assistant work" }] } }),
        "",
      ].join("\n")),
      writeFile(codexSubSourceRef, [
        line({ type: "session_meta", payload: { id: "dddddddd-4444-4444-8444-444444444444", cwd: normalizedCwd, source: { subagent: { thread_spawn: { parent_thread_id: parentId } } } } }),
        line({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Spawned worker output" }] } }),
        "",
      ].join("\n")),
      writeFile(codexSubSessionIdRef, [
        line({ type: "session_meta", payload: { id: "eeeeeeee-5555-4555-8555-555555555555", session_id: parentId, cwd: normalizedCwd } }),
        line({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Another subagent output" }] } }),
        "",
      ].join("\n")),
      writeFile(codexEmptyRef, [
        line({ type: "session_meta", payload: { id: "ffffffff-6666-4666-8666-666666666666", cwd: normalizedCwd } }),
        line({ type: "event_msg", payload: { type: "user_message", text: "<environment_context>only boilerplate</environment_context>" } }),
        "",
      ].join("\n")),
    ]);

    // Claude sessions: 1 real + 1 agent-*.jsonl subagent + 1 empty metadata-only session
    const claudeDir = join(home, ".claude", "projects", claudeProject(normalizedCwd));
    await mkdir(claudeDir, { recursive: true });
    const claudeRealRef = join(claudeDir, `${uuid}.jsonl`);
    const claudeAgentRef = join(claudeDir, "agent-99999999-2222-3333-4444-555555555555.jsonl");
    const claudeEmptyRef = join(claudeDir, "77777777-2222-3333-4444-555555555555.jsonl");

    await Promise.all([
      writeFile(claudeRealRef, [
        line({ type: "user", cwd: normalizedCwd, message: { role: "user", content: "Real Claude prompt" } }),
        "",
      ].join("\n")),
      writeFile(claudeAgentRef, [
        line({ type: "user", cwd: normalizedCwd, message: { role: "user", content: "Subagent Claude prompt" } }),
        line({ type: "assistant", cwd: normalizedCwd, message: { id: "a1", content: [{ type: "text", text: "Subagent Claude reply" }] } }),
        "",
      ].join("\n")),
      writeFile(claudeEmptyRef, [
        line({ type: "user", cwd: normalizedCwd, isMeta: true, message: { role: "user", content: "Meta-only row" } }),
        line({ type: "assistant", cwd: normalizedCwd, isSidechain: true, message: { id: "a2", content: [{ type: "text", text: "Sidechain-only row" }] } }),
        "",
      ].join("\n")),
    ]);

    const sessions = await listSessions({ cwd, home, runCommand: failAgy });
    const ids = sessions.map((session) => session.id).sort();
    assert.deepEqual(ids, [
      uuid,
      parentId,
      "bbbbbbbb-2222-4222-8222-222222222222",
    ].sort());
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
