import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import test from "node:test";

import {
  AGY_EXTENSION_COMMANDS,
  normalizeAgyCommands,
} from "../runtime/herdr-chat/host/agy-skills.js";

test("normalizeAgyCommands classifies skills vs built-in extension commands and deduplicates", () => {
  const commands = normalizeAgyCommands([
    null,
    { name: "   ", description: "blank" },
    { name: "/ask-matt", description: "Ask which skill or flow fits your situation." },
    { name: "compact", description: "Compact conversation" },
    { name: "grill-me", description: "Interview me to align on a plan." },
    { name: "grill-me", description: "A relentless interview to sharpen a plan or design." },
    { name: "grill-with-docs", description: "Sharpen plan and write docs." },
    { name: "tdd", description: "Test-driven development" },
    { name: "goal", description: "Run until finished" },
    { name: "status", description: "" },
  ]);

  assert.equal(AGY_EXTENSION_COMMANDS.has("compact"), true);
  assert.equal(AGY_EXTENSION_COMMANDS.has("status"), true);
  assert.deepEqual(commands, [
    { name: "ask-matt", description: "Ask which skill or flow fits your situation.", source: "skill" },
    { name: "compact", description: "Compact conversation", source: "extension" },
    { name: "grill-me", description: "A relentless interview to sharpen a plan or design.", source: "skill" },
    { name: "grill-with-docs", description: "Sharpen plan and write docs.", source: "skill" },
    { name: "tdd", description: "Test-driven development", source: "skill" },
    { name: "goal", description: "Run until finished", source: "skill" },
    { name: "status", description: "", source: "extension" },
  ]);
});

test("vendored AgyAdapter emits commands on available_commands_update and ChatHost handles it", async () => {
  const source = await readFile(new URL("../runtime/herdr-chat/host/main.js", import.meta.url), "utf8");
  assert.match(source, /import \{ normalizeAgyCommands \} from "\.\/agy-skills\.js";/);
  assert.match(source, /case "commands":\s*this\.agentCommands = Array\.isArray\(ev\.commands\) \? ev\.commands : \[\];\s*this\.set\(\{ commands: this\.menu\(\) \}\);/);

  const start = source.indexOf("var AgyAdapter = class {");
  const end = source.indexOf("\n};", start);
  assert.ok(start >= 0 && end > start);
  const adapterSource = `${source.slice(start, end + 3)}\nAgyAdapter;`;
  const Adapter = vm.runInNewContext(adapterSource, {
    AGY_TOOLS: {},
    AGY_PERMISSION_MODES: [],
    AgyMapper: class { reset() {} },
    str: (value) => typeof value === "string" && value.trim() ? value.trim() : undefined,
    normalizeAgyCommands,
  });

  const adapter = new Adapter({});
  const events = [];
  adapter.host = { emit: (event) => events.push(event) };

  adapter.onNotification("session/update", {
    update: {
      sessionUpdate: "available_commands_update",
      availableCommands: [
        { name: "ask-matt", description: "Route skill" },
        { name: "compact", description: "Compact history" },
      ],
    },
  });

  const commandsEvent = events.find((event) => event.type === "commands");
  assert.ok(commandsEvent, "available_commands_update should emit a commands event");
  assert.deepEqual(commandsEvent.commands, [
    { name: "ask-matt", description: "Route skill", source: "skill" },
    { name: "compact", description: "Compact history", source: "extension" },
  ]);
  assert.deepEqual(await adapter.commands(), commandsEvent.commands);
});
