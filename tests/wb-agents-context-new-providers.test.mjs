import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { contextTerminals, supportedProviderForTerminal } from "../mods/wb-agents/context.js";
import { collectTuiReadings, readTranscriptIncrementally } from "../mods/wb-agents/context-tui.mjs";
import { myflickerProjectSlug } from "../runtime/providers/history-paths.mjs";

const summary = (reading) => reading && ({ tokens: reading.tokens, model: reading.model, contextWindow: reading.contextWindow });

test("Pi assistant message usage includes cache tokens and only resolves a known model window", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-context-pi-"));
  try {
    const file = join(root, "session.jsonl");
    const row = (model, usage) => JSON.stringify({
      type: "message",
      message: { role: "assistant", model, usage },
    });
    await writeFile(file, `${row("vendor/known-model", { input: 41_000, cacheRead: 12_000, cacheWrite: 3_000, output: 900, totalTokens: 56_900 })}\n`);

    assert.deepEqual(summary(await readTranscriptIncrementally(file, "pi", {}, {
      modelCatalog: { models: [{ id: "vendor/known-model", context_window: 200_000 }] },
    })), { tokens: 56_000, model: "vendor/known-model", contextWindow: 200_000 });

    await writeFile(file, `${row("vendor/unlisted-model", { input: 250_000, output: 10 })}\n`);
    assert.deepEqual(summary(await readTranscriptIncrementally(file, "pi", {})), {
      tokens: 250_000,
      model: "vendor/unlisted-model",
      contextWindow: null,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("MyFlicker assistant transcript usage merges with an explicit turn metadata window", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-context-myflicker-"));
  try {
    const file = join(root, "session.jsonl");
    await writeFile(file, [
      JSON.stringify({
        type: "message",
        role: "assistant",
        model: "private-model-name",
        turnId: "turn-fixture",
        usage: { input_tokens: 70_000, cache_read_input_tokens: 20_000, cache_creation_input_tokens: 5_000, output_tokens: 1_000 },
      }),
      JSON.stringify({ type: "turn-metadata", turnId: "turn-fixture", window: 256_000 }),
      "",
    ].join("\n"));

    const reading = await readTranscriptIncrementally(file, "myflicker", {});
    assert.deepEqual(summary(reading), { tokens: 95_000, model: "private-model-name", contextWindow: 256_000 });
    assert.equal(reading.contextWindowExplicit, true);

    await writeFile(file, `${JSON.stringify({
      type: "message",
      role: "assistant",
      model: "unlisted-model",
      usage: { input_tokens: 250_000, output_tokens: 500 },
    })}\n${JSON.stringify({
      type: "turn-metadata",
      metadata: { "credit:creditUsed": "ignored", "credit:cacheHitPercent": 80 },
    })}\n`);
    assert.deepEqual(summary(await readTranscriptIncrementally(file, "myflicker", {})), {
      tokens: 250_000,
      model: "unlisted-model",
      contextWindow: null,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi and MyFlicker terminals are recognized from command data when Herdr omits provider labels", () => {
  assert.equal(supportedProviderForTerminal({
    foreground: { argv: ["/opt/homebrew/bin/pi", "--session", "/tmp/session.jsonl"] },
  }), "pi");
  assert.equal(supportedProviderForTerminal({
    foreground: { command: "/opt/homebrew/bin/myflicker -r session-id" },
  }), "myflicker");
  assert.equal(supportedProviderForTerminal({ program: { command: "/opt/homebrew/bin/pi" } }), "pi");

  assert.deepEqual(contextTerminals([
    { address: "pi-terminal", state: "live", foreground: { argv: ["pi"] } },
    { address: "myflicker-terminal", state: "live", foreground: { argv: ["myflicker"] } },
    { address: "remote/pi-terminal", state: "live", foreground: { argv: ["pi"] } },
  ]).map((terminal) => terminal.address), ["pi-terminal", "myflicker-terminal"]);
});

test("the live poll follows Pi --session and MyFlicker -r to the exact same-cwd session", async () => {
  const home = await mkdtemp(join(tmpdir(), "agents-context-live-providers-"));
  try {
    const cwd = join(home, "workspace");
    await mkdir(cwd);
    const piRoot = join(home, ".pi", "agent", "sessions", `--${cwd.replace(/[^a-zA-Z0-9]/g, "-")}--`);
    const myflickerRoot = join(home, ".myflicker", "projects", myflickerProjectSlug(cwd));
    const myflickerAlternateRoot = join(home, ".codeflicker", "projects", myflickerProjectSlug(cwd));
    await Promise.all([
      mkdir(piRoot, { recursive: true }),
      mkdir(myflickerRoot, { recursive: true }),
      mkdir(myflickerAlternateRoot, { recursive: true }),
    ]);

    const piTarget = join(piRoot, "pi-target.jsonl");
    const piOther = join(piRoot, "pi-other.jsonl");
    await writeFile(piTarget, `${JSON.stringify({ type: "message", message: { role: "assistant", model: "pi-model", usage: { input: 25_000, contextWindow: 100_000 } } })}\n`);
    await writeFile(piOther, `${JSON.stringify({ type: "message", message: { role: "assistant", model: "pi-model", usage: { input: 90_000, contextWindow: 100_000 } } })}\n`);

    const myflickerTarget = join(myflickerAlternateRoot, "myflicker-target.jsonl");
    const myflickerDuplicate = join(myflickerRoot, "myflicker-target.jsonl");
    const myflickerOther = join(myflickerRoot, "myflicker-other.jsonl");
    const myflickerSession = (input) => [
      JSON.stringify({ type: "message", role: "assistant", turnId: "turn-1", model: "myflicker-model", usage: { input_tokens: input } }),
      JSON.stringify({ type: "turn-metadata", turnId: "turn-1", window: 100_000 }),
      "",
    ].join("\n");
    await Promise.all([
      writeFile(myflickerTarget, myflickerSession(40_000)),
      writeFile(myflickerDuplicate, myflickerSession(85_000)),
      writeFile(myflickerOther, myflickerSession(85_000)),
    ]);

    let myflickerCommand = "myflicker -r myflicker-target";
    const terminals = [
      { address: "pi-live", state: "live", agent: "pi", cwd, foreground: { argv: ["pi", "--session", piTarget] } },
      { address: "myflicker-live", state: "live", agent: "myflicker", cwd, foreground: { command: myflickerCommand } },
    ];
    const runCommand = async (command, args) => {
      if (command === "hc" && args[0] === "ls") return { code: 0, stdout: JSON.stringify({ terminals }) };
      if (command === "hc" && args[0] === "get" && args[1] === "pi-live") {
        return { code: 0, stdout: JSON.stringify({ cwd, foreground: { cwd, argv: ["pi", "--session", piTarget] } }) };
      }
      if (command === "hc" && args[0] === "get" && args[1] === "myflicker-live") {
        return { code: 0, stdout: JSON.stringify({ pid: 22_002, cwd, foreground: { pid: 22_002, cwd, command: myflickerCommand } }) };
      }
      if (command === "lsof") return { code: 0, stdout: `n${myflickerTarget}\n` };
      return { code: 1, stdout: "", stderr: "unexpected command" };
    };

    const result = await collectTuiReadings({ home, statePath: join(home, "cache", "state.json"), env: {}, runCommand });
    assert.deepEqual(result.readings, {
      "pi-live": { pct: 25, used: 25_000, window: 100_000 },
      "myflicker-live": { pct: 40, used: 40_000, window: 100_000 },
    });

    myflickerCommand = `myflicker -r "${myflickerTarget}"`;
    const absoluteResume = await collectTuiReadings({ home, statePath: join(home, "cache", "absolute.json"), env: {}, runCommand });
    assert.equal(absoluteResume.readings["myflicker-live"].used, 40_000, "absolute MyFlicker resume references are read directly");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a new Pi TUI uses its unique same-cwd session and the live models.json window", async () => {
  const home = await mkdtemp(join(tmpdir(), "agents-context-pi-new-session-"));
  try {
    const cwd = join(home, "workspace");
    const piConfig = join(home, "pi-config");
    const sessionRoot = join(piConfig, "sessions");
    const sessions = join(sessionRoot, `--${cwd.replace(/[^a-zA-Z0-9]/g, "-")}--`);
    await mkdir(cwd);
    await mkdir(sessions, { recursive: true });
    await mkdir(piConfig, { recursive: true });
    const transcript = join(sessions, "pi-current.jsonl");
    const session = (id, model = "vendor/known-model") => [
      JSON.stringify({ type: "session", id, cwd }),
      JSON.stringify({ type: "message", message: { role: "assistant", model, usage: { input: 45_000, cacheRead: 5_000 } } }),
      "",
    ].join("\n");
    await writeFile(transcript, session("pi-current"));
    await writeFile(join(piConfig, "models.json"), JSON.stringify({
      providers: { vendor: { models: [{ id: "known-model", contextWindow: 200_000 }] } },
    }));
    const terminals = [{ address: "pi-new", state: "live", cwd, foreground: { argv: ["pi"] } }];
    const runCommand = async (command, args) => {
      if (command === "hc" && args[0] === "ls") return { code: 0, stdout: JSON.stringify({ terminals }) };
      if (command === "hc" && args[0] === "get") return { code: 0, stdout: JSON.stringify({ pid: 23_001, cwd, foreground: { pid: 23_001, cwd, argv: ["pi"] } }) };
      if (command === "lsof") return { code: 1, stdout: "", stderr: "session not open" };
      return { code: 1, stdout: "", stderr: "unexpected command" };
    };

    const env = { PI_CODING_AGENT_SESSION_DIR: sessionRoot };
    const result = await collectTuiReadings({ home, statePath: join(home, "cache", "one.json"), env, runCommand });
    assert.deepEqual(result.readings, { "pi-new": { pct: 25, used: 50_000, window: 200_000 } });

    await writeFile(join(sessions, "pi-old.jsonl"), session("pi-old"));
    const ambiguousSessions = await collectTuiReadings({ home, statePath: join(home, "cache", "two-sessions.json"), env, runCommand });
    assert.deepEqual(ambiguousSessions.readings, {}, "two sessions for the same cwd do not guess which one is current");

    await rm(join(sessions, "pi-old.jsonl"));
    terminals.push({ address: "pi-new-2", state: "live", cwd, foreground: { argv: ["pi"] } });
    const ambiguousTerminals = await collectTuiReadings({ home, statePath: join(home, "cache", "two-terminals.json"), env, runCommand });
    assert.deepEqual(ambiguousTerminals.readings, {}, "two live Pi TUI terminals in the same cwd cannot claim one session");
    const skippedAmbiguity = await collectTuiReadings({
      home,
      skip: ["pi-new-2"],
      statePath: join(home, "cache", "skipped-terminal.json"),
      env,
      runCommand,
    });
    assert.deepEqual(skippedAmbiguity.readings, {}, "a skipped same-cwd Pi TUI still makes cwd-only matching ambiguous");

    terminals.splice(1);
    await writeFile(transcript, session("pi-unknown", "vendor/unlisted-model"));
    const unknownWindow = await collectTuiReadings({ home, statePath: join(home, "cache", "unknown-window.json"), env, runCommand });
    assert.deepEqual(unknownWindow.readings, {}, "an unknown context window does not produce a percentage");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a new MyFlicker TUI follows its process lock across both configured history roots", async () => {
  const home = await mkdtemp(join(tmpdir(), "agents-context-myflicker-lock-"));
  try {
    const cwd = join(home, "workspace");
    await mkdir(cwd);
    const configHome = join(home, "config");
    const projectDir = join(configHome, "projects", myflickerProjectSlug(cwd));
    await mkdir(projectDir, { recursive: true });
    const pid = 23_002;
    const transcript = join(projectDir, "active-session.jsonl");
    const other = join(projectDir, "other-session.jsonl");
    const session = (input) => [
      JSON.stringify({ type: "message", role: "assistant", turnId: "turn-1", model: "myflicker-model", usage: { input_tokens: input } }),
      JSON.stringify({ type: "turn-metadata", turnId: "turn-1", window: 100_000 }),
      "",
    ].join("\n");
    await Promise.all([
      writeFile(transcript, session(35_000)),
      writeFile(other, session(90_000)),
      writeFile(`${transcript}.lock`, JSON.stringify({ processId: pid, cwd })),
      writeFile(`${other}.lock`, JSON.stringify({ processId: pid + 1, cwd })),
    ]);
    const terminals = [{ address: "myflicker-new", state: "live", cwd, foreground: { command: "myflicker" } }];
    const runCommand = async (command, args) => {
      if (command === "hc" && args[0] === "ls") return { code: 0, stdout: JSON.stringify({ terminals }) };
      if (command === "hc" && args[0] === "get") return { code: 0, stdout: JSON.stringify({ pid, cwd, foreground: { pid, cwd, command: "myflicker" } }) };
      if (command === "lsof") return { code: 1, stdout: "", stderr: "session not open" };
      return { code: 1, stdout: "", stderr: "unexpected command" };
    };

    const result = await collectTuiReadings({ home, statePath: join(home, "cache", "state.json"), env: { TAKUMI_CONFIG_HOME: configHome }, runCommand });
    assert.deepEqual(result.readings, { "myflicker-new": { pct: 35, used: 35_000, window: 100_000 } });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("terminal detection recognizes builtins and cached Registry aliases without guessing arbitrary commands", () => {
  const unregistered = [
    ["nvim", ["nvim", "README.md"]],
    ["python", ["python", "-m", "pi"]],
    ["node", ["node", "/opt/pi/index.js"]],
    ["git", ["git", "-C", "/repo"]],
    ["ssh", ["ssh", "myflicker"]],
  ].map(([name, argv]) => ({ address: name, state: "live", foreground: { argv } }));
  const cached = [{
    id: "custom-agent",
    herdrApp: "custom-herdr-app",
    command: "custom-agent-cli",
    resolvedCommand: "/opt/custom/bin/custom-agent-runtime",
  }];

  for (const terminal of unregistered) {
    assert.equal(supportedProviderForTerminal(terminal), null, terminal.address);
    assert.equal(supportedProviderForTerminal(terminal, cached), null, terminal.address);
  }
  const spacePathProvider = [{ id: "space-path-agent", command: "/Applications/Agent Tools/foo" }];
  assert.equal(supportedProviderForTerminal({ foreground: { argv: ["/Applications/Agent Tools/foo"] } }, spacePathProvider), "space-path-agent");
  assert.equal(supportedProviderForTerminal({ foreground: { argv: ["/Applications/Agent Else/bar"] } }, spacePathProvider), null);
  assert.equal(supportedProviderForTerminal({ agent: "constructor" }), null, "object prototype names are not builtins");
  assert.equal(supportedProviderForTerminal({ foreground: { argv: ["constructor"] } }), null, "prototype names are not builtin commands");

  const registered = [
    { address: "pi", state: "live", foreground: { argv: ["/opt/homebrew/bin/pi", "--session", "/tmp/session.jsonl"] } },
    { address: "myflicker", state: "live", foreground: { command: "myflicker -r session-id" } },
    { address: "custom-id", state: "live", agent: "custom-agent" },
    { address: "custom-app", state: "live", status: { app: "custom-herdr-app" } },
    { address: "custom-command", state: "live", foreground: { command: "/opt/custom/bin/custom-agent-cli --stdio" } },
    { address: "custom-resolved", state: "live", foreground: { argv: ["/opt/custom/bin/custom-agent-runtime", "--stdio"] } },
  ];

  assert.deepEqual(registered.map((terminal) => supportedProviderForTerminal(terminal, cached)), [
    "pi", "myflicker", "custom-agent", "custom-agent", "custom-agent", "custom-agent",
  ]);
  assert.equal(supportedProviderForTerminal({ agent: "custom-agent-cli" }, cached), "custom-agent");
  assert.equal(supportedProviderForTerminal({ agent: "explicit-id" }, [
    { id: "command-owner", command: "explicit-id" },
    { id: "explicit-id", command: "different-command" },
  ]), "explicit-id", "an explicit provider id takes priority over another record's command");
  assert.deepEqual(contextTerminals([...unregistered, ...registered], cached).map((terminal) => terminal.address), [
    "pi", "myflicker", "custom-id", "custom-app", "custom-command", "custom-resolved",
  ]);
  assert.equal(supportedProviderForTerminal({ status: { app: "claude-code" } }), "claude", "legacy Herdr app aliases remain supported");
  assert.equal(supportedProviderForTerminal({ agent: "agy" }), "antigravity", "legacy agent aliases remain supported");
});

test("the Node context-tui normal entry resolves registered custom providers through the Registry", async () => {
  const home = await mkdtemp(join(tmpdir(), "agents-context-registered-provider-"));
  try {
    const cwd = join(home, "workspace");
    const sessionDir = join(home, ".pi", "agent", "sessions", `--${cwd.replace(/[^a-zA-Z0-9]/g, "-")}--`);
    const appProviderDir = join(home, "data", "quartz");
    await Promise.all([
      mkdir(cwd),
      mkdir(sessionDir, { recursive: true }),
      mkdir(appProviderDir, { recursive: true }),
    ]);
    await writeFile(join(appProviderDir, "providers.json"), JSON.stringify({ providers: [{
      id: "custom-pi",
      label: "Custom Pi",
      command: "custom-pi-cli",
      transport: "acp",
      acpArgs: ["acp"],
      history: { driver: "pi-jsonl", rootDir: ".pi/agent/sessions", envRoot: "" },
    }] }));
    const transcript = join(sessionDir, "custom-session.jsonl");
    await writeFile(transcript, [
      JSON.stringify({ type: "session", id: "custom-session", cwd }),
      JSON.stringify({ type: "message", message: { role: "assistant", model: "custom-model", usage: { input: 30_000, contextWindow: 100_000 } } }),
      "",
    ].join("\n"));

    const terminals = [
      { address: "custom-live", state: "live", cwd, foreground: { argv: ["custom-pi-cli", "--stdio"] } },
      { address: "editor-live", state: "live", cwd, foreground: { argv: ["nvim", "README.md"] } },
    ];
    const calls = [];
    const runCommand = async (command, args) => {
      calls.push([command, args]);
      if (command === "hc" && args[0] === "ls") return { code: 0, stdout: JSON.stringify({ terminals }) };
      if (command === "hc" && args[0] === "get" && args[1] === "custom-live") {
        return { code: 0, stdout: JSON.stringify({ pid: 24_001, cwd, foreground: { pid: 24_001, cwd, argv: ["custom-pi-cli", "--session", transcript] } }) };
      }
      return { code: 1, stdout: "", stderr: "unexpected command" };
    };
    const result = await collectTuiReadings({
      home,
      env: { HERDR_APP_HOME: home },
      statePath: join(home, "cache", "state.json"),
      runCommand,
    });

    assert.deepEqual(result.readings, { "custom-live": { pct: 30, used: 30_000, window: 100_000 } });
    assert.ok(calls.some(([command, args]) => command === "hc" && args[0] === "get" && args[1] === "custom-live"));
    assert.ok(!calls.some(([command, args]) => command === "hc" && args[0] === "get" && args[1] === "editor-live"));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
