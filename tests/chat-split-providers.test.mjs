import assert from "node:assert/strict";
import test from "node:test";

import { splitNewChat } from "../mods/new-chat/split-chat.js";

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

test("Registry provider ids pass through to the Chat pane", async () => {
  for (const provider of ["pi", "myflicker", "custom-acp"]) {
    const source = { id: "source", content: { mod: "terminal" } };
    const panes = [{ pane: "source", tab: "tab-1", mod: "terminal", cwd: "/work" }];
    let doc = layoutDoc(source);
    const calls = [];
    await splitNewChat(provider, { pane: "source", tab: "tab-1", space: "space-1", cwd: "/work" }, {
      panes: () => panes,
      spaces: () => [{ id: "space-1", machine: null, folder: "/work", tabs: [{ id: "tab-1" }] }],
      readLayoutDoc: async () => doc,
      hexId: () => "registry-provider",
      run: (name, args) => {
        calls.push([name, args]);
        if (name === "pane.split") {
          const node = chatNode("new-pane", args.props.chat, args.props.cwd);
          doc = layoutDoc(source, [node]);
          panes.push({ pane: "new-pane", tab: "tab-1", mod: "chat" });
        }
      },
      sleep: async () => {},
      rememberLast: async () => {},
    });
    assert.equal(calls[0][1].props.provider, provider);
  }
});
