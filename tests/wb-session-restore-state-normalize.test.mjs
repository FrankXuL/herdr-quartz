import assert from "node:assert/strict";
import test from "node:test";
import { normalizeSnapshot, restoreCommand } from "../mods/wb-session-restore/state.js";

const providerCases = [
  {
    agent: "claude",
    sessionFile: "/sessions/claude-ref.jsonl",
    refId: "claude-ref",
    explicitId: "claude-explicit-id",
    expectedArgs: (id) => ["claude", "--resume", id],
  },
  {
    agent: "codex",
    sessionFile: "/codex/rollout-01234567-89ab-cdef-0123-456789abcdef.jsonl",
    refId: "01234567-89ab-cdef-0123-456789abcdef",
    explicitId: "codex-explicit-id",
    expectedArgs: (id) => ["codex", "resume", id],
  },
  {
    agent: "agy",
    sessionFile: "/agy/conversation-ref.db",
    refId: "conversation-ref",
    explicitId: "agy-explicit-id",
    expectedArgs: (id) => ["agy", "--conversation", id],
  },
];

function paneFor(fields) {
  const snapshot = normalizeSnapshot({
    v: 1,
    savedAt: 1,
    activeSpaceId: "space",
    spaces: [{
      id: "space",
      folder: "/repo",
      tabs: [{ id: "tab", panes: [{ key: "agent-pane", kind: "agent", cwd: "/repo", ...fields }] }],
    }],
  });
  return snapshot.spaces[0].tabs[0].panes[0];
}

test("agent panes retain a session reference, derive missing IDs, and resume from ref-only input", () => {
  for (const { agent, sessionFile, refId, expectedArgs } of providerCases) {
    const pane = paneFor({ agent, sessionFile });
    assert.equal(pane.sessionFile, sessionFile);
    assert.equal(pane.sessionId, refId);
    assert.deepEqual(restoreCommand(pane).args.argv, expectedArgs(refId));
  }
});

test("an explicit agent session ID takes precedence when a session reference is also present", () => {
  for (const { agent, sessionFile, explicitId, expectedArgs } of providerCases) {
    const pane = paneFor({ agent, sessionFile, sessionId: explicitId });
    assert.equal(pane.sessionFile, sessionFile);
    assert.equal(pane.sessionId, explicitId);
    assert.deepEqual(restoreCommand(pane).args.argv, expectedArgs(explicitId));
  }
});

test("Pi agents and legacy provider terminals keep using the session file when both values exist", () => {
  const sessionFile = "/pi/sessions/current-session.jsonl";
  const explicitId = "metadata-id";
  const piAgent = paneFor({ agent: "pi", sessionFile, sessionId: explicitId });
  assert.deepEqual(restoreCommand(piAgent).args.argv, ["pi", "--session", sessionFile]);

  const terminal = {
    kind: "terminal",
    key: "legacy-terminal",
    provider: "pi",
    cwd: "/repo",
    sessionFile,
    sessionId: explicitId,
  };
  assert.deepEqual(restoreCommand(terminal).args.argv, ["pi", "--session", sessionFile]);
});
