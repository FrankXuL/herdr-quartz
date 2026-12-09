// Usage: what's left on each AI subscription your agents use, in a small block
// beside the tab bar. Click "Usage" for the card; while Magpie or the optional
// Antigravity hook reports, the button shows the live request instead.
// Put it in a row with the tabs block (see RECIPE.md):
//   { "type": "row", "children": [ { tabs block, weight 1 },
//     { "id": "usage", "type": "block", "size": { "px": 78 }, "content": { "mod": "usage-meter", "props": { "block": "usage" } } } ] }
// The block takes the button's width plus the tab bar's 10px right edge: 78px idle,
// up to 274px for a live request. It has no left padding, so the button sits as
// close to the tab bar's last button as those sit to each other (with a tab bar
// that ends without padding beside it; herdbook-tabs does).
import { View } from "gpui-kit";
import { h_flex } from "gpui-base";
import { theme, layout, props, run } from "herdr";
import { UsagePopover } from "./usage.js";

// The tab bar's right edge, after the button.
const PAD = 10;
// The pill springs over 240ms: shrink the block once it has.
const SHRINK_AFTER_MS = 300;

// This copy's block: the one props.block names, else the first showing usage-meter.
function findBlock(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.type === "block" && (id ? node.id === id : node.content?.mod === "usage-meter")) return node;
  for (const child of node.children ?? []) {
    const found = findBlock(child, id);
    if (found) return found;
  }
  return null;
}

export default class UsageMeter extends View {
  init(_props, cx) {
    this.usage = new UsagePopover(cx);
    this.sent = null;
    this.shrink = null;
  }

  close() {
    this.shrink?.cancel();
    this.usage?.dispose();
  }

  // Asks the layout for the width the button needs. Only a block sized in px:
  // one sized by weight was set up to share the row, and stays as it is.
  fit(cx) {
    if ((props()?.placement ?? "top-right") === "sidebar-bottom") return;
    const block = findBlock(layout(), props()?.block);
    const px = block?.size?.px;
    if (!block?.id || typeof px !== "number") return;
    const want = (this.usage.live?.triggerWidth ?? 68) + PAD;
    if (want === this.sent) {
      this.shrink?.cancel();
      this.shrink = null;
      return;
    }
    // Already waiting to shrink to this width: let it.
    if (this.shrink && this.shrinkTo === want) return;
    this.shrink?.cancel();
    this.shrink = null;
    if (want > px || this.sent === null) {
      this.sent = want;
      if (want !== px) run("layout.resize", { id: block.id, px: want });
    } else {
      this.shrinkTo = want;
      this.shrink = cx.timer.after(SHRINK_AFTER_MS, () => {
        this.shrink = null;
        this.sent = want;
        run("layout.resize", { id: block.id, px: want });
      });
    }
  }

  render(cx) {
    const t = theme();
    const placement = props()?.placement ?? "top-right";
    const sidebarBottom = placement === "sidebar-bottom";
    const button = this.usage.render(t, { placement });
    this.fit(cx);
    if (sidebarBottom) {
      return h_flex().size_full().px(5).items_center().bg(t.chrome).child(button);
    }
    return h_flex().size_full().pr(PAD).items_center().justify_end().bg(t.chrome).border_b(1).border_color(t.border)
      .child(button);
  }
}
