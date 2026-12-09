import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

const readJson = async (path) => JSON.parse(await readFile(new URL(path, import.meta.url), "utf8"));

test("Nvim shortcuts are Quartz-scoped and leave Quartz Explorer on Cmd+Shift+E", async () => {
  const [featureKeys, baseKeys] = await Promise.all([
    readJson("../integrations/nvim/keys.json"),
    readJson("../keys.json"),
  ]);

  assert.deepEqual(featureKeys, {
    "layout:quartz": {
      "cmd-e": "mod.open:herdr-nvim",
      "cmd-o": "herdr-nvim.pick",
    },
  });
  assert.equal(featureKeys["layout:quartz"]["cmd-shift-e"], undefined);
  assert.equal(baseKeys["layout:quartz"]["cmd-e"], undefined);
  assert.equal(baseKeys["layout:quartz"]["cmd-o"], undefined);
  assert.equal(baseKeys["layout:quartz"]["cmd-shift-e"], "wb-tools.files");
});

test("base Quartz uses its own file link handler and has no herdr-nvim Files slot", async () => {
  const layout = await readJson("../layouts/quartz.json");
  const hasNvimSlot = (node) => node?.content?.mod === "herdr-nvim"
    || (node?.children ?? []).some(hasNvimSlot);

  assert.deepEqual(layout.link_handlers, ["wb-links"]);
  assert.equal(hasNvimSlot(layout), false);
});
