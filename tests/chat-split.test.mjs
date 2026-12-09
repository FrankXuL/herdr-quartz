import assert from "node:assert/strict";
import test from "node:test";

import { captureSplitOrigin, splitNewChat } from "../mods/new-chat/split-chat.js";

function chatNode(id, chat, cwd, children = []) {
  return { id, content: { mod: "chat", props: { chat, cwd } }, children };
}

function layoutDoc(source, extra = []) {
  return {
    spaces: [{
      id: "space-1",
      tabs: [{ id: "tab-1", root: { id: "root", children: [source, ...extra] } }],
    }],
  };
}

test("captured origin records the selected pane and its folder before focus moves", () => {
  const origin = captureSplitOrigin({
    focused: () => ({ pane: "source", tab: "tab-1", space: "space-1", cwd: "/work/project" }),
    panes: () => [
      { pane: "source", tab: "tab-1", cwd: "/work/project" },
      { pane: "other", tab: "tab-1", cwd: "/work/other" },
    ],
    spaces: () => [{ id: "space-1", machine: null, tabs: [{ id: "tab-1" }] }],
  });

  assert.deepEqual(origin, {
    pane: "source", tab: "tab-1", space: "space-1", cwd: "/work/project", machine: null,
  });
});

test("splits a distinct chat to the right of the captured Chat pane with that pane's exact folder", async () => {
  const sourceNode = chatNode("source", "source-chat", "/workspace/from-source");
  const unrelated = chatNode("unrelated", "other-chat", "/workspace/wrong");
  const panes = [
    { pane: "source", tab: "tab-1", mod: "chat" },
    { pane: "unrelated", tab: "tab-1", mod: "chat" },
  ];
  const spaces = [{ id: "space-1", machine: null, folder: "/workspace/space", tabs: [{ id: "tab-1" }] }];
  const calls = [];
  let generated = 0;
  let doc = layoutDoc(sourceNode, [unrelated]);
  const result = await splitNewChat("claude", {
    pane: "source", tab: "tab-1", space: "space-1", cwd: "/workspace/captured",
  }, {
    panes: () => panes,
    spaces: () => spaces,
    readLayoutDoc: async () => doc,
    hexId: () => `new-id-${++generated}`,
    run: (name, args) => {
      calls.push([name, args]);
      if (name === "pane.split") {
        const node = chatNode("new-pane", args.props.chat, args.props.cwd);
        doc = layoutDoc(sourceNode, [unrelated, node]);
        panes.push({ pane: "new-pane", tab: "tab-1", mod: "chat" });
      }
    },
    sleep: async () => assert.fail("the new pane was immediately available"),
    rememberLast: async (provider) => calls.push(["remember", provider]),
  });

  assert.equal(generated, 1);
  assert.deepEqual(result, { chat: "c-new-id-1", pane: "new-pane" });
  assert.deepEqual(calls, [
    ["pane.split", {
      direction: "right", pane: "source", mod: "chat",
      props: { chat: "c-new-id-1", provider: "claude", cwd: "/workspace/from-source" },
    }],
    ["pane.focus", { pane: "new-pane" }],
    ["remember", "claude"],
  ]);
  assert.notEqual(result.chat, "source-chat", "the new pane receives its own chat id");
});

test("terminal split uses the captured source pane and folder, not current focus", async () => {
  const panes = [
    { pane: "source", tab: "tab-1", mod: "terminal", cwd: "/captured/source" },
    { pane: "new-focus", tab: "tab-1", mod: "terminal", cwd: "/later/focus" },
  ];
  const calls = [];
  const sourceNode = { id: "source", content: { mod: "terminal" } };
  let doc = layoutDoc(sourceNode);
  await splitNewChat("codex", {
    pane: "source", tab: "tab-1", space: "space-1", cwd: "/captured/source",
  }, {
    panes: () => panes,
    spaces: () => [{ id: "space-1", machine: null, folder: "/space/fallback", tabs: [{ id: "tab-1" }] }],
    readLayoutDoc: async () => doc,
    hexId: () => "split-1",
    run: (name, args) => {
      calls.push([name, args]);
      if (name === "pane.split") {
        panes.push({ pane: "new-pane", tab: "tab-1", mod: "chat" });
        doc = layoutDoc(sourceNode, [chatNode("new-pane", args.props.chat, args.props.cwd)]);
      }
    },
    sleep: async () => {},
    rememberLast: async () => {},
  });

  assert.deepEqual(calls[0], ["pane.split", {
    direction: "right", pane: "source", mod: "chat",
    props: { chat: "c-split-1", provider: "codex", cwd: "/captured/source" },
  }]);
});

test("missing, moved, and remote origins fail before splitting", async () => {
  const calls = [];
  const baseApi = {
    panes: () => [{ pane: "source", tab: "tab-1", mod: "terminal", cwd: "/work" }],
    spaces: () => [{ id: "space-1", machine: null, tabs: [{ id: "tab-1" }] }],
    run: (...args) => calls.push(args),
    hexId: () => "unused",
    sleep: async () => {},
    rememberLast: async () => {},
  };

  await assert.rejects(
    splitNewChat("pi", null, baseApi),
    /Focus a pane/,
  );
  await assert.rejects(
    splitNewChat("pi", { pane: "closed", tab: "tab-1", space: "space-1" }, baseApi),
    /source pane closed/,
  );
  await assert.rejects(
    splitNewChat("pi", { pane: "source", tab: "tab-1", space: "space-1", cwd: "/work" }, {
      ...baseApi,
      spaces: () => [{ id: "space-1", machine: "build-server", tabs: [{ id: "tab-1" }] }],
    }),
    /chats run on this computer only/,
  );
  assert.deepEqual(calls, []);
});

test("split reports if the created pane disappears before it can be found", async () => {
  const source = { pane: "source", tab: "tab-1", mod: "terminal", cwd: "/work" };
  let polls = 0;
  const calls = [];

  await assert.rejects(
    splitNewChat("agy", { pane: "source", tab: "tab-1", space: "space-1", cwd: "/work" }, {
      panes: () => [source],
      spaces: () => [{ id: "space-1", machine: null, tabs: [{ id: "tab-1" }] }],
      readLayoutDoc: async () => { polls++; return layoutDoc({ id: "source", content: { mod: "terminal" } }); },
      hexId: () => "not-visible",
      run: (...args) => calls.push(args),
      sleep: async () => {},
      rememberLast: async () => assert.fail("a missing pane must not be remembered"),
    }),
    /new chat pane did not appear/,
  );
  assert.equal(polls, 50);
  assert.equal(calls[0][0], "pane.split");
});
