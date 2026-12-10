// Timeline rows → elements: user bubbles, assistant prose and rich blocks,
// thinking, tool cards (bash, read, edit diff, write, search, generic),
// work groups, notices, the turn footer, the hover action row and the live
// activity line (visual-v2.md §2, §3, §5, §6).
//
// `c` is the render context from main.js: theme `t`, `mono`, sets/maps of
// UI state (`expanded`, `full`), the column width `colW`, and the actions
// (toggle, more, copy, copied, enlarge, svgSize, openFile, editResend,
// hover, setHover, svgHover, setSvgHover, groupOpen, modelName, now), and
// traceThumb, debug only: the box each thumbnail is drawn at (the dump's thumbsSeen).

import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { absTime, alpha, baseName, count, duration, fileChip, icon, money, plural, relTime, shortPath, skillsOf, spinner, thumbnail, typedText, unwrapHc, PROVIDER_NAMES, providerIcon } from "./util.js";
import { blocks, copyButton, diffView, outputBox, prose, textDiff } from "./rich.js";
import { cardLive, defaultOpen, groupCards, groupSummary, latestAgentTool } from "./rows.js";
import { SPACE } from "./space.js";
import { QUOTE_HEADER, parseQuotedMessage, quoteChipLabel } from "./delegation.js";
import { commandChips, fileTarget, latestActionLabel, searchChips } from "./tool-format.js";

const MAX_LINES = 400;
const EXPANDED_GROUP_MAX_H = 260;
const TOOL_BODY_MAX_H = 320;

const secsSince = (ts, c) => Math.max(0, Math.floor((c.now - ts) / 1000));

function mono(text, c, color, size = 12) {
  return div().font_family(c.mono).text_size(size).line_height("18px").text_color(color ?? c.t.muted).child(text);
}

const asLines = (text) => (text ?? "").replace(/\n$/, "").split("\n").map((l) => [{ text: l }]);

// ── Reading hierarchy: semantic phase tiles, the left timeline rail and the
// fading edges of a live scroll window (Monocode's phase_tile.rs). ──

const PHASE_ICON = {
  agent: "bot", edit: "pencil", search: "search", bash: "terminal", read: "file-text", thinking: "sparkles", generic: "wrench",
};

const PHASE_COLOR = { agent: "accent", edit: "working", search: "accent", bash: "muted", read: "dim", thinking: "dim", generic: "muted" };

const phaseColor = (type, t) => t[PHASE_COLOR[type] ?? "muted"] ?? t.muted;

// A soft 20 px square standing for a phase's dominant kind. `toggle`: the phase
// folds, so the tile turns into a chevron while it is hovered or open; running
// always wins and shows a small spinner. A pinned phase (agentPhase) has no
// fold control, so it keeps its semantic glyph.
function phaseTile(id, type, c, { open = false, hovered = false, running = false, toggle = false } = {}) {
  const color = phaseColor(type, c.t);
  let glyph;
  if (running) glyph = spinner(11, color);
  else if (toggle && (hovered || open)) glyph = icon(open ? "chevron-down" : "chevron-right", 12).text_color(color);
  else glyph = icon(PHASE_ICON[type] ?? "wrench", 12).text_color(color);
  return div().id(id).flex_none().size(20).rounded(6).flex().items_center().justify_center().bg(alpha(color, 0.14)).child(glyph);
}

// The steps under a phase hang off its tile's centre: a hairline rail, then the
// cards, their rows only a breath apart.
function railBody(el, c) {
  return el.ml(9).pl(14).border_l_1().border_color(alpha(c.t.border, 0.7));
}

// A phase's running summary breathes softly; settled history stays quiet.
function breathe(el, running) {
  return running ? el.loop("opacity", { from: 0.55, to: 1, period: 1400 }) : el;
}

// A background→transparent gradient strip, painted with the real GPUI
// Background.linear_gradient through the render context. Never binds a pointer
// handler, so it cannot eat a click or a wheel.
function fadeBar(c, id, angle) {
  if (!c.fade) return null;
  const bg = c.t.background ?? c.t.surface;
  const el = c.fade(angle, alpha(bg, 1), alpha(bg, 0));
  return el ? el.id(id).absolute().left(0).right(0).h(18) : null;
}

// A fixed-max-height scroll well using the same absolute-offset + wheel
// mechanism as Timeline: reliable inside Timeline's absolute row stack, with
// a right-edge thumb and soft top/bottom edge fades while content remains past
// that edge.
function scrollWell({ id, key, maxH, estH = maxH, state = null, onMeasured = null, onWheel = null, c, content }) {
  const contentH = Number.isFinite(state?.contentH) ? state.contentH : null;
  const scrollable = contentH != null && contentH > maxH + 0.5;
  const maxTop = scrollable ? contentH - maxH : 0;
  const top = scrollable ? Math.max(0, Math.min(maxTop, state?.top ?? 0)) : 0;
  const boxH = contentH != null
    ? Math.min(maxH, Math.max(1, Math.ceil(contentH)))
    : Math.min(maxH, Math.max(28, Math.ceil(estH)));
  const inner = content.id(id).absolute().left(0).right(0).top(-top)
    .when(scrollable, (e) => e.pr(10))
    .when(Boolean(onMeasured), (e) => e.on_size_change((sz, cx) => onMeasured(sz.height, cx)));
  const fadeTop = scrollable && top > 0.5 ? fadeBar(c, `${key}-fade-top`, 180)?.top(0) : null;
  const fadeBottom = scrollable && top < maxTop - 0.5 ? fadeBar(c, `${key}-fade-bottom`, 0)?.bottom(0) : null;
  let thumb = null;
  if (scrollable) {
    const thumbH = Math.max(24, (maxH * maxH) / contentH);
    const thumbY = ((maxH - thumbH) * top) / Math.max(1, maxTop);
    thumb = div().id(`${key}-thumb`).absolute().right(2).top(thumbY).w(4).h(thumbH).rounded(2).bg(alpha(c.t.muted, 0.45));
  }
  return div().id(`${key}-well`).relative().w_full().h(boxH).overflow_hidden()
    .when(Boolean(onWheel), (e) => e.on_scroll_wheel((event, cx) => onWheel(event, cx)))
    .child(inner)
    .children([fadeTop, fadeBottom, thumb].filter(Boolean));
}

// A row of the timeline (rows.js) → its element, before the column wrapper.
// Rows carry no vertical padding of their own: `r.gap` (space.js) is the
// space above each one.
export function row(r, c) {
  return div().pt(r.gap ?? 0).child(rowBody(r, c));
}

function rowBody(r, c) {
  if (r.kind === "group") return group(r, c);
  if (r.kind === "delegation") return delegation(r, c);
  if (r.kind === "footer") return actions(null, r.footer, c);
  if (r.kind === "activity") return activity(c);
  return item(r.item, c, r.footer, r.slot);
}

// `slot`: an answer that ends its turn keeps its actions and footer in a row
// under it (inside the turn gap); otherwise they show over its last line on hover.
export function item(it, c, footer, slot = true) {
  switch (it.kind) {
    case "user": return user(it, c);
    case "assistant": return assistant(it, c, footer, slot);
    case "thinking": return thinking(it, c);
    case "tool": return tool(it, c);
    case "notice": return notice(it, c);
    case "custom": return custom(it, c);
    case "plan": return plan(it, c);
    default: return div().text_color(c.t.dim).child(`(${it.kind})`);
  }
}

// Thumbnails of image files within 320 × 320 and 60 % of the column, never
// enlarged; a click enlarges. `sizes`: each file's pixel size from the host
// (protocol.md v3.7), so the row has its final height in its first frame.
// Without one (an older host), a 16:10 box. A file image() can't show
// (outside the app home) is a named chip.
function images(paths, sizes, owner, c) {
  if (!paths?.length) return null;
  const maxW = Math.min(320, c.colW * 0.6);
  return h_flex().gap(8).flex_wrap().children(paths.map((path, i) => {
    const size = sizes?.[i] ?? null;
    const k = size && Math.min(1, maxW / size.w, 320 / size.h);
    const [w, h] = (size ? [size.w * k, size.h * k] : [maxW, (maxW * 10) / 16]).map((v) => Math.max(1, Math.round(v)));
    return thumbnail(`img-${owner}-${i}`, { path, size }, w, h, c)
      ?? fileChip(`img-${owner}-${i}`, baseName(path), c.t).cursor_pointer().on_click((_e, cx) => c.enlarge(path, size, cx));
  }));
}

// Under a message: when it was, copy, and (user) edit and resend. Fades in
// on hover; the run's footer, when given, stays.
function actions(it, footer, c, { align = "start", text, quote = false } = {}) {
  const t = c.t;
  const on = it && c.hover === it.id;
  const btn = (id, ic, tip, fn) => h_flex().id(id).h(22).w(24).items_center().justify_center().rounded(6).cursor_pointer()
    .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip).on_click(fn).child(icon(ic, 12.5));
  const acts = it ? h_flex().gap(2).items_center().opacity(on ? 1 : 0).transition("opacity", { duration: 120, easing: "ease-out" })
    .child(div().id(`ts-${it.id}`).px(4).text_size(11).text_color(t.dim).tooltip(absTime(it.ts)).child(relTime(it.ts, c.now)))
    .when(on, (e) => e.child(copyButton(`msg:${it.id}`, text ?? it.text ?? "", c, { size: 12.5 }))
      .when(it.kind === "user", (x) => x.child(btn(`edit-${it.id}`, "pencil", "Edit and resend", (_e, cx) => c.editResend(it, cx)))))
    : null;
  // Quote sits outside the hover-faded row: one click hands a Primary Agent reply
  // to the composer as a Quote Chip, without copying its text in.
  const quoteBtn = quote && it?.kind === "assistant" && String(it.text ?? "").trim()
    ? btn(`quote-${it.id}`, "corner-up-right", "Quote this reply in the composer", (_e, cx) => c.quoteReply(it, cx))
    : null;
  let foot = null;
  if (footer) {
    const parts = [];
    if (footer.model) parts.push(c.modelName(footer.model));
    if (footer.ms) parts.push(duration(footer.ms));
    if (footer.output) parts.push(`${count(footer.output)} tok`);
    if (footer.cost != null && c.showCost !== false) parts.push(money(footer.cost));
    const tip = [`in ${count(footer.input)} · out ${count(footer.output)}`, footer.cache ? `cache ${count(footer.cache)}` : null]
      .filter(Boolean).join(" · ");
    foot = div().id(`foot-${it?.id ?? "run"}`).text_size(11).text_color(t.dim).tooltip(tip).child(parts.join(" · "));
  }
  return h_flex().h(SPACE.slot).gap(8).items_center().when(align === "end", (e) => e.justify_end())
    .children(foot ? [foot] : []).children(quoteBtn ? [quoteBtn] : []).children(acts ? [acts] : []);
}

function hoverable(el, it, c) {
  return el.id(`msg-${it.id}`).on_hover((h, cx) => c.setHover(it.id, h, cx));
}

function user(it, c) {
  const t = c.t;
  const env = unwrapHc(it.text);
  const from = it.from ?? env.from;
  const text = env.from ? env.text : it.text;
  if (from) return report(it, from, text, c); // an `hc send` report (external, or queued first)
  // Quote Chips travel inside the text as structured blocks. The timeline shows
  // them as compact, expandable chips: the full quote stays one click away and
  // never floods the conversation.
  const quoted = typeof text === "string" && text.includes(QUOTE_HEADER) ? parseQuotedMessage(text) : null;
  const quotes = quoted?.quotes ?? [];
  const message = quotes.length ? quoted.instruction : text;
  const quoteRow = quotes.length ? v_flex().gap(4).children(quotes.map((q, i) => {
    const key = `quote:${it.id}:${i}`;
    const open = c.expanded.has(key);
    return v_flex().gap(3)
      .child(h_flex().id(`msg-quote-${it.id}-${i}`).flex_none().gap(5).items_center().rounded(6).px(7).py(2)
        .bg(alpha(t.accent, 0.12)).text_color(t.accent).text_size(11).cursor_pointer().hover((s) => s.bg(alpha(t.accent, 0.2)))
        .on_click((_e, cx) => c.toggle(key, cx))
        .child(icon(q.source === "Delegation Run" ? "bot" : "message", 11))
        .child(div().max_w(240).truncate().child(quoteChipLabel(q)))
        .child(icon(open ? "chevron-up" : "chevron-down", 10)))
      .when(open, (e) => e.child(div().pl(6).text_size(12.5).line_height("19px").text_color(t.muted)
        .child(prose(`msg-quote-${it.id}-${i}-text`, q.text || " ", c.openLink))));
  })) : null;
  const tags = [];
  if (from) tags.push(h_flex().gap(4).items_center().child(icon("message", 11)).child(`from ${from}`));
  else if (it.source === "external") tags.push(div().child("from outside"));
  else if (it.source === "extension") tags.push(div().child("from an extension"));
  else if (it.source === "queued") tags.push(div().child("queued"));
  if (it.images) tags.push(h_flex().gap(4).items_center().child(icon("image", 11)).child(plural(it.images, "image")));
  // The actions sit left of the bubble, on its last line: no extra height.
  const b = SPACE.bubble;
  const body = (key) => div().text_size(14).line_height(`${SPACE.lineH}px`).child(prose(`md-${it.id}${key}`, message || " ", c.openLink));
  const skills = skillsOf(it);
  // What the agent got for each skill opened, under the pills.
  const skillBody = skills.flatMap((s, i) => (s.body && c.expanded.has(skillKey(it, i))
    ? [div().pl(12).border_l_1().border_color(t.border).text_size(12.5).line_height("19px").text_color(t.muted).child(prose(`skill-${it.id}-${i}`, s.body, c.openLink))]
    : []));
  // Skills: their pills, then the message: beside them when that is one short line,
  // else under them (as the bubble's own rows: a nested column sizes the text too narrow).
  const pills = () => h_flex().gap(6).flex_wrap().items_center().children(skills.map((s, i) => skillPill(it, s, i, c)));
  let content;
  if (!skills.length) content = message || !quoteRow ? [body("")] : [];
  else if (!message) content = [pills(), ...skillBody];
  // One pill sits beside a short line; several wrap as a row of their own (beside the text, it can't size itself).
  else if (skills.length === 1 && !message.includes("\n") && message.length <= 80) content = [h_flex().gap(8).items_center().child(skillPill(it, skills[0], 0, c)).child(body("-i").flex_1().min_w(0)), ...skillBody];
  else content = [pills(), ...skillBody, body("-s")];
  if (quoteRow) content = [...content, quoteRow];
  return hoverable(h_flex().gap(6).items_end().justify_end(), it, c)
    .child(div().flex_none().pb(2).child(actions(it, null, c, { align: "end", text: typedText(it, message) })))
    .child(v_flex().max_w(Math.round(c.colW * 0.85)).gap(6).px(b.x).py(b.y).rounded(b.r).bg(t.raised)
      .when(tags.length > 0, (e) => e.child(h_flex().gap(8).text_size(11).text_color(t.dim).children(tags)))
      .children(content)
      .children([images(it.imagePaths, it.imageSizes, it.id, c)].filter(Boolean)));
}

// The key in `c.expanded` that opens a message's i-th skill.
const skillKey = (it, i) => `skill:${it.id}:${i}`;

// A skill a message ran: a tinted pill with its name. Its file shows on
// hover; a click shows what the agent got (when the agent says).
function skillPill(it, s, i, c) {
  const t = c.t;
  const key = skillKey(it, i);
  const open = c.expanded.has(key);
  const tip = [s.path ? s.path.replace(/^(\/Users\/[^/]+|[A-Za-z]:[\\/]Users[\\/][^\\/]+)/, "~") : `/${s.command}`, s.body ? (open ? "click to hide it" : "click to read it") : null].filter(Boolean).join(" · ");
  return h_flex().id(`skill-pill-${it.id}-${i}`).flex_none().h(22).px(7).gap(5).items_center().rounded(6)
    .bg(alpha(t.accent, 0.14)).text_color(t.accent).text_size(12).font_medium().tooltip(tip)
    .when(Boolean(s.body), (e) => e.cursor_pointer().hover((x) => x.bg(alpha(t.accent, 0.22))).on_click((_e, cx) => c.toggle(key, cx)))
    .child(icon("book", 12)).child(s.name)
    .when(Boolean(s.body), (e) => e.child(icon(open ? "chevron-up" : "chevron-down", 10)));
}

// A message another agent sent with `hc send` (a subagent's report, `<hc from=…>`):
// left-aligned like the agent's side, a card headed "↩ from t7 review", the body as
// markdown, folded to its first lines when long (a click on the header or "Show all" opens it).
const REPORT_LINES = 10;
function report(it, from, text, c) {
  const t = c.t;
  const lines = (text ?? "").split("\n");
  const long = lines.length > REPORT_LINES + 2 || (text ?? "").length > 1200;
  const open = !long || c.expanded.has(`report:${it.id}`);
  const shown = open ? text : lines.slice(0, REPORT_LINES).join("\n").slice(0, 1000).trimEnd() + "\n\n…";
  // Its actions sit in the header (a click there doesn't fold the card): no row under it.
  const acts = h_flex().id(`report-acts-${it.id}`).flex_none().on_click((_e, cx) => cx.stop_propagation()).child(actions(it, null, c, { text }));
  return hoverable(v_flex(), it, c)
    .child(v_flex().id(`report-${it.id}`).w_full().rounded(10).border_1().border_color(t.border).bg(t.surface).overflow_hidden()
      .child(h_flex().id(`report-head-${it.id}`).h(30).px(10).gap(7).items_center().text_size(12).text_color(t.muted)
        .when(long, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => c.toggle(`report:${it.id}`, cx)))
        .child(icon("corner-up-right", 12).text_color(t.dim))
        .child(div().flex_none().child("from"))
        .child(div().flex_1().min_w(0).truncate().font_medium().text_color(t.foreground).child(from))
        .child(acts)
        .when(long, (e) => e.child(h_flex().flex_none().gap(4).items_center().text_size(11.5).text_color(t.dim)
          .child(open ? "Fold" : plural(lines.length, "line")).child(icon(open ? "chevron-up" : "chevron-down", 11)))))
      .child(div().border_t_1().border_color(c.line).px(12).py(8).text_size(13.5).line_height("20px")
        .child(prose(`rp-${it.id}-${open ? 1 : 0}`, shown || " ", c.openLink)))
      .when(long && !open, (e) => e.child(div().id(`report-more-${it.id}`).px(12).pb(8).text_size(11.5).text_color(t.accent).cursor_pointer()
        .on_click((_e, cx) => c.toggle(`report:${it.id}`, cx)).child("Show all"))));
}

// `slot`: the actions and footer in a row under the answer (it ends its turn:
// the row sits inside the turn gap); else, on hover, over its last line's end.
function assistant(it, c, footer, slot) {
  const t = c.t;
  const over = !slot && !it.streaming && c.hover === it.id;
  return hoverable(v_flex().relative().gap(SPACE.slotGap), it, c)
    .when(Boolean(it.autonomous), (e) => e.child(h_flex().gap(5).items_center().text_size(11).text_color(t.dim).child(icon("rotate", 11)).child("on its own")))
    .when(Boolean(it.text), (e) => e.child(div().text_size(14).line_height(`${SPACE.lineH}px`).child(blocks(it, c))))
    .when(it.stopReason === "aborted", (e) => e.child(div().text_size(11.5).text_color(t.dim).child("Stopped")))
    .when(it.stopReason === "length", (e) => e.child(div().text_size(11.5).text_color(t.blocked).child("Stopped at the length limit")))
    .when(it.stopReason !== "aborted" && (Boolean(it.error) || it.stopReason === "error"), (e) => e.child(h_flex().gap(6).items_center().text_size(12).text_color(t.ansi1)
      .child(icon("alert", 12)).child(it.error ?? "The model returned an error")))
    .when(slot && !it.streaming, (e) => e.child(actions(it, footer, c, { quote: true })))
    .when(over, (e) => e.child(h_flex().absolute().right(0).bottom(0).pl(4).rounded(8).bg(t.background).child(actions(it, null, c, { quote: true }))));
}

// "Thinking… 4s" (pulsing) while it streams; "Thought for 6s" after,
// collapsed, the text in dim italic when opened.
export function thinking(it, c) {
  const t = c.t;
  const open = c.expanded.has(it.id);
  const secs = it.streaming ? secsSince(it.ts, c) : null;
  const label = it.streaming ? "Thinking…" : it.durationMs != null ? `Thought for ${duration(Math.max(1000, it.durationMs)).replace(/\.\d+s$/, "s")}` : "Thought";
  return v_flex().flex_none()
    .child(h_flex().id(`think-${it.id}`).h(28).gap(6).items_center().rounded(6).px(4).cursor_pointer().text_size(12.5).text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.muted)).on_click((_e, cx) => c.toggle(it.id, cx))
      .child(icon(open ? "chevron-down" : "chevron-right", 12))
      .child(it.streaming
        ? div().flex_none().text_color(t.muted).child(label).loop("opacity", { from: 0.35, to: 1, period: 1400 })
        : div().flex_none().child(label))
      .when(secs != null, (e) => e.child(div().flex_none().text_color(t.dim).child(`${secs}s`))))
    .when(open && Boolean(it.text?.trim()), (e) => e.child(div().ml(9).mt(2).mb(6).pl(14).border_l_1().border_color(t.border).text_size(13).line_height("20px")
      .text_color(t.dim).italic().child(prose(`th-${it.id}`, it.text, c.openLink))));
}

const TOOL_ICON = { bash: "terminal", read: "file-text", edit: "pencil", write: "file-plus", search: "search", web: "globe", agent: "bot", generic: "wrench" };

export function statusIcon(status, t, size = 13) {
  if (status === "running" || status === "pending") return spinner(size - 1, t.working);
  if (status === "error") return icon("x", size).text_color(t.ansi1);
  if (status === "declined") return icon("ban", size - 1).text_color(t.blocked);
  return icon("check", size).text_color(t.ansi2);
}

// A settled tool keeps no trophy: only work in flight and failures earn a mark.
function toolStatus(status, t) {
  if (status === "running" || status === "pending") return spinner(11, t.working);
  if (status === "error") return icon("x", 12).text_color(t.ansi1);
  if (status === "declined") return icon("ban", 11).text_color(t.blocked);
  return null;
}

function chip(text, color, t) {
  return div().flex_none().h(18).px(6).rounded(6).flex().items_center().text_size(11).text_color(color).bg(alpha(color, 0.13)).child(text);
}

// A quiet foreground capsule: the one shape search patterns and paths wear.
function softChip(text, c, { leading = null, mono = true } = {}) {
  const t = c.t;
  return h_flex().flex_none().h(22).px(7).gap(5).items_center().rounded(6).bg(alpha(t.foreground, 0.06)).text_size(11)
    .text_color(t.muted).children([leading ? icon(leading, 10).text_color(t.dim) : null,
      div().max_w(220).truncate().when(mono, (e) => e.font_family(c.mono)).child(text)].filter(Boolean));
}

// The line a file tool opens at: read's offset, the edit's first hunk.
export function lineOf(d) {
  if (d.type === "read") return d.offset ?? 1;
  if (d.type === "edit") return d.diffLines?.find((l) => l.new != null && l.kind !== "hunk")?.new ?? Number(/@@ -\d+(?:,\d+)? \+(\d+)/.exec(d.diff ?? "")?.[1] ?? 1);
  return 1;
}

// Where a file tool pointed: a verb, then the path as a light capsule that still
// opens the editor at its line. `it`: a tool item, or a permission dialog's `tool`.
function fileTitle(it, d, c, target, t) {
  const shown = shortPath(d.path, c.cwd);
  const line = lineOf(d);
  const rest = (it.title ?? "").replace(/^\S+\s+/, "").slice(String(d.path).length);
  // When the title already carries a range (":12-40"), the trailing text owns
  // the line suffix: the capsule must not append a second one.
  const carriesRange = /^\s*:/.test(rest);
  return h_flex().flex_1().min_w(0).gap(6).items_center()
    .child(div().flex_none().text_size(12).text_color(t.muted).child(target.verb))
    .child(h_flex().id(`path-${it.id}`).flex_none().min_w(0).h(22).px(7).gap(2).items_center().rounded(6)
      .bg(alpha(t.foreground, 0.06)).text_color(t.foreground).cursor_pointer()
      .hover((s) => s.bg(alpha(t.foreground, 0.12)).text_color(t.accent)).tooltip(`Open ${shown}`)
      .on_click((_e, cx) => { cx.stop_propagation(); c.openFile(d.path, line, cx); })
      .child(div().truncate().font_family(c.mono).text_size(12).child(shown))
      .when(line > 1 && !carriesRange, (e) => e.child(div().font_family(c.mono).text_size(10.5).text_color(t.dim).child(`:${line}`))))
    .when(Boolean(rest) && !/^\s*$/.test(rest), (e) => e.child(div().flex_none().font_family(c.mono).text_size(11.5).text_color(t.dim).child(rest.trim())));
}

// A tool's one-line title, detail-aware: short shell chips, search capsules, a
// file target, or the raw name. `it`: a tool item, or a permission dialog's `tool`.
export function toolTitle(it, d, c) {
  const t = c.t;
  const target = fileTarget(d);
  if (target) return fileTitle(it, d, c, target, t);
  if (d.type === "bash") {
    const { chips, more } = commandChips(d.command ?? it.title ?? "", 3);
    if (chips.length) {
      return h_flex().flex_1().min_w(0).gap(6).items_center().overflow_hidden()
        .children(chips.map((cmd) => softChip(cmd, c)))
        .when(more > 0, (e) => e.child(div().flex_none().text_size(10.5).text_color(t.dim).child(`+${more}`)));
    }
  }
  if (d.type === "search") {
    const { chips, more } = searchChips(d, 2);
    if (chips.length) {
      return h_flex().flex_1().min_w(0).gap(6).items_center().overflow_hidden()
        .children(chips.map((pattern) => softChip(pattern, c, { leading: "search" })))
        .when(more > 0, (e) => e.child(div().flex_none().text_size(10.5).text_color(t.dim).child(`+${more}`)));
    }
  }
  return div().flex_1().min_w(0).truncate().font_family(c.mono).text_size(12).text_color(t.foreground).child(it.title || it.name);
}

export const toolIcon = (d) => TOOL_ICON[d?.type] ?? "wrench";

// A tool, as a compact 24 px semantic row: no frame, no trophy when done. A
// click still opens its body in a light tinted well; running keeps a short tail.
export function tool(it, c) {
  const t = c.t;
  const d = it.detail ?? { type: "generic", tool: it.name };
  if (d.type === "agent") return agentCard(it, d, c);
  const open = c.expanded.has(it.id);
  const failed = it.status === "error";
  const declined = it.status === "declined";
  const running = it.status === "running" || it.status === "pending";
  const target = fileTarget(d);
  const added = target?.added ?? d.added ?? null, removed = target?.removed ?? d.removed ?? null;
  const title = breathe(div().flex_1().min_w(0).child(toolTitle(it, d, c)), running);
  const head = h_flex().id(`tool-${it.id}`).h(24).px(2).gap(6).items_center().rounded(6).cursor_pointer()
    .hover((s) => s.bg(t.hover)).on_click((_e, cx) => c.toggle(it.id, cx))
    .child(icon(TOOL_ICON[d.type] ?? "wrench", 12).text_color(failed ? t.ansi1 : declined ? t.blocked : t.dim))
    .child(title)
    .when(d.type === "edit" && (added != null || removed != null), (e) => e.child(h_flex().flex_none().gap(5).font_family(c.mono).text_size(11)
      .child(div().text_color(t.ansi2).child(`+${added ?? 0}`)).child(div().text_color(t.ansi1).child(`−${removed ?? 0}`))))
    .when(d.type === "bash" && d.exitCode != null && d.exitCode !== 0, (e) => e.child(chip(`exit ${d.exitCode}`, t.ansi1, t)))
    .when(it.durationMs != null && it.durationMs >= 100, (e) => e.child(div().flex_none().text_size(10.5).text_color(t.dim).child(duration(it.durationMs))))
    .children([toolStatus(it.status, t)].filter(Boolean));
  let body = null;
  if (open) body = div().pl(20).pt(2).pr(2).child(toolBody(it, d, c));
  else if (running && it.output) {
    // Running: the output's last lines, so a long command shows life.
    const lines = it.outputLines?.length ? it.outputLines.slice(-4) : asLines(it.output).slice(-4);
    body = div().pl(20).pt(2).pr(2).child(div().rounded(8).bg(t.surface).border_1().border_color(alpha(t.border, 0.5)).px(10).py(6)
      .child(outputBox(`${it.id}-tail`, lines, c, { color: t.dim })));
  }
  return v_flex().flex_none().rounded(6)
    .when(failed || declined, (e) => e.bg(alpha(failed ? t.ansi1 : t.blocked, 0.06)))
    .child(head).children(body ? [body] : [])
    .when(declined, (e) => e.child(div().pl(20).py(2).text_size(11).text_color(t.blocked).child("Declined: not run")))
    .children(it.images?.length ? [div().pl(20).pb(6).child(images(it.images, it.imageSizes, it.id, c))] : []);
}

// A bash command in full, wrapped: "$ <command>" (a tool card's body, a permission card's command).
export function commandLine(command, c) {
  const t = c.t;
  return h_flex().gap(8).font_family(c.mono).text_size(12.5).line_height("19px")
    .child(div().flex_none().text_color(t.dim).child("$")).child(div().flex_1().min_w(0).text_color(t.foreground).child(command ?? ""));
}

function toolBody(it, d, c) {
  const t = c.t;
  const fullText = c.full.get(it.id);
  const out = fullText ?? it.output ?? "";
  const truncated = it.outputTruncated && fullText == null;
  const parts = [];
  if (d.type === "bash") {
    parts.push(commandLine(d.command, c));
  }
  const isDiff = d.type === "edit" && (d.diffLines?.length || d.diff);
  if (d.type === "edit") {
    if (d.diffLines?.length) parts.push(diffView(it.id, d.diffLines, c));
    else if (d.diff) parts.push(textDiff(it.id, d.diff, c));
    else parts.push(mono(d.path ?? "", c));
  }
  if (d.type === "write" && d.bytes != null) parts.push(div().text_size(11.5).text_color(t.dim).child(`${count(d.bytes)} bytes`));
  if (d.type === "generic" || (d.type !== "bash" && d.type !== "edit" && !out)) {
    if (it.args && it.args !== "{}") parts.push(mono(it.args, c, t.dim));
  }
  if (out && !isDiff) {
    if (truncated) parts.push(h_flex().gap(8).text_size(11).text_color(t.dim).child("… earlier output")
      .child(div().id(`more-${it.id}`).text_color(t.accent).cursor_pointer().on_click((_e, cx) => c.more(it.id, cx)).child("Show all")));
    const lines = fullText == null && it.outputLines?.length ? it.outputLines : asLines(out);
    const numbered = d.type === "read" && !/^\s*\d+[\t│|:]/.test(lines[0]?.map?.((s) => s.text).join("") ?? "");
    parts.push(outputBox(it.id, lines, c, { first: numbered ? d.offset ?? 1 : null, cap: MAX_LINES, color: d.type === "read" ? t.foreground : t.muted }));
  }
  if (d.type === "bash" && d.exitCode != null) parts.push(h_flex().child(chip(`exit ${d.exitCode}`, d.exitCode === 0 ? t.dim : t.ansi1, t)));
  if (!parts.length) parts.push(div().text_size(11.5).text_color(t.dim).child(it.status === "running" ? "Running…" : "No output"));
  const estH = Math.min(TOOL_BODY_MAX_H, Math.max(48, parts.length * 44));
  const inner = v_flex().w_full().gap(8).children(parts);
  const well = scrollWell({
    id: `tool-body-${it.id}`,
    key: `tool-body-${it.id}`,
    maxH: TOOL_BODY_MAX_H,
    estH,
    state: c.toolBodyWell?.(it.id) ?? null,
    onMeasured: (h, cx) => c.toolBodyMeasured?.(it.id, h, TOOL_BODY_MAX_H, cx),
    onWheel: (e, cx) => c.toolBodyWheel?.(it.id, e, TOOL_BODY_MAX_H, cx),
    c,
    content: inner,
  });
  return div().w_full().mt(2).rounded(8).bg(t.surface)
    .border_1().border_color(alpha(t.border, 0.5)).px(10).py(8).max_w_full()
    .child(well);
}

// A work group: a semantic phase tile and a summary row; open, its cards hang
// off a hairline rail, only a few px apart. The running group shows its live
// card; a finished one is closed unless it failed.
function group(r, c) {
  if (r.agentPhase) return agentPhase(r, c);
  const t = c.t;
  const s = groupSummary(r.items);
  const open = c.groupOpen(r.id) ?? defaultOpen(r);
  const hovered = Boolean(c.groupHovered?.(r.id));
  const members = groupCards(r, open, c.children);
  const head = h_flex().id(`grp-${r.id}`).h(30).px(4).gap(7).items_center().rounded(8).cursor_pointer()
    .text_size(12.5).text_color(t.muted).hover((x) => x.bg(t.hover).text_color(t.foreground))
    .on_hover((on, cx) => c.setGroupHover?.(r.id, on, cx))
    .on_click((_e, cx) => c.toggle(r.id, cx))
    .child(phaseTile(`phase-tile-${r.id}`, s.dominant, c, { open, hovered, running: s.running, toggle: true }))
    .child(breathe(div().flex_none().max_w_full().truncate().child(s.text), s.running))
    .when(s.ms != null && s.ms >= 1000 && !s.running, (e) => e.child(div().flex_none().text_size(11.5).text_color(t.dim).child(duration(s.ms))))
    .when(s.failed || s.declined, (e) => e.child(statusIcon(s.failed ? "error" : "declined", t, 12)));
  // Opening and closing animate the cards' height (main.js `groupAnim`):
  // an explicit height that changes once, with a native transition.
  const anim = c.groupAnim(r.id);
  const shownMembers = anim?.target === "close" ? r.items : members;
  let inner = null;
  if (shownMembers.length) {
    const cardsList = v_flex().w_full().gap(3).pt(2)
      .children(shownMembers.map((m) => (m.kind === "thinking" ? thinking(m, c) : tool(m, c))));
    if (open || anim?.target === "close") {
      inner = scrollWell({
        id: `grp-cards-${r.id}`,
        key: `grp-${r.id}`,
        maxH: EXPANDED_GROUP_MAX_H,
        estH: shownMembers.length * 28,
        state: open ? c.groupWell?.(r.id) ?? null : null,
        onMeasured: (h, cx) => c.groupWellMeasured?.(r.id, h, EXPANDED_GROUP_MAX_H, cx),
        onWheel: open ? (e, cx) => c.groupWheel?.(r.id, e, EXPANDED_GROUP_MAX_H, cx) : null,
        c,
        content: cardsList,
      });
    } else {
      inner = cardsList.id(`grp-cards-${r.id}`).flex_none()
        .on_size_change((sz, cx) => c.groupMeasured(r.id, sz.height, cx));
    }
  }
  let body = inner ? railBody(div().pt(2).child(inner), c) : null;
  if (body && anim) {
    const h = anim.step === 0 ? (anim.target === "open" ? 0 : anim.h ?? 0) : anim.target === "open" ? anim.h ?? 0 : 0;
    body = div().id(`grp-body-${r.id}`).overflow_hidden().h(h).opacity(anim.target === "close" && anim.step === 1 ? 0 : 1)
      .transition("height", { duration: 160, easing: "ease-out" }).transition("opacity", { duration: 160, easing: "ease-out" }).child(body);
  }
  return v_flex()
    .child(head)
    .children(body ? [body] : []);
}

// Active and failed agent cards stay outside a folded work group. The phase
// stays visible behind a bot tile; a long set of parallel agents scrolls in
// place, its edges fading under the live window.
function agentPhase(r, c) {
  const t = c.t;
  const active = r.items.filter((it) => it.status === "running" || it.status === "pending").length;
  const failed = r.items.some((it) => it.status === "error" || it.status === "declined");
  const label = `${r.items.length} agent${r.items.length === 1 ? "" : "s"}`;
  const running = active > 0;
  const head = h_flex().id(`agent-phase-${r.id}`).h(30).px(4).gap(7).items_center().text_size(12.5).text_color(t.muted)
    .child(phaseTile(`phase-tile-${r.id}`, "agent", c, { running }))
    .child(div().flex_none().font_medium().child("Agents"))
    .child(div().flex_none().child(running ? `· ${active} working` : label))
    .when(failed, (e) => e.child(div().flex_none().text_size(11.5).text_color(t.ansi1).child("Needs attention")));
  const content = v_flex().w_full().gap(3).pt(2)
    .children(r.items.map((it) => tool(it, c)));
  const scroller = scrollWell({
    id: `agent-phase-body-${r.id}`,
    key: `agent-phase-${r.id}`,
    maxH: EXPANDED_GROUP_MAX_H,
    estH: r.items.length * 46,
    state: c.groupWell?.(r.id) ?? null,
    onMeasured: (h, cx) => c.groupWellMeasured?.(r.id, h, EXPANDED_GROUP_MAX_H, cx),
    onWheel: (e, cx) => c.groupWheel?.(r.id, e, EXPANDED_GROUP_MAX_H, cx),
    c,
    content,
  });
  const body = railBody(div().pt(2).child(scroller), c);
  return v_flex().child(head).child(body);
}

const DELEGATION_STATUS = { starting: "Starting", running: "Working", completed: "Completed", stopped: "Stopped", failed: "Failed" };

// A blocked Delegated Session's approval buttons: Allow / Deny as the host
// offered them, sent back over its dialog-answer protocol.
function approvalButton(run, ch, c) {
  const t = c.t;
  const allow = ch.kind === "allow" || ch.kind === "allow_always";
  const deny = ch.kind === "deny";
  return h_flex().id(`delegation-choice-${run.id}-${ch.id}`).flex_none().h(24).px(9).items_center().rounded(6)
    .border_1().border_color(allow ? t.solid : deny ? alpha(t.ansi1, 0.45) : t.input)
    .bg(allow ? t.solid : deny ? alpha(t.ansi1, 0.14) : t.raised)
    .text_color(allow ? t.solid_foreground : deny ? t.ansi1 : t.foreground)
    .text_size(11.5).font_medium().cursor_pointer().hover((s) => s.opacity(0.88))
    .tooltip(ch.description ?? ch.label)
    .on_click((_e, cx) => { cx.stop_propagation(); c.answerDelegation?.(run.sessionId, ch.id, cx); })
    .child(ch.label);
}

function progressText(progress) {
  if (typeof progress === "string") return progress;
  if (!progress || typeof progress !== "object") return "";
  return [...new Set([progress.text, progress.tool, progress.name]
    .filter((x) => typeof x === "string" && x.trim()))].join(" · ");
}

function detailText(value) {
  if (typeof value === "string") return value;
  return value == null ? "" : JSON.stringify(value, null, 2);
}

// A dispatched run keeps a compact timeline card; its final output is folded
// until opened, and Stop always targets this run id alone. A run whose host
// blocks on a permission request highlights and answers Allow / Deny in place;
// any other question, and the full history, opens in the Peek dialog.
export function delegation(r, c) {
  const run = r.run;
  const t = c.t;
  const openKey = `delegation:${run.id}`;
  const open = c.expanded.has(openKey);
  const active = run.status === "starting" || run.status === "running";
  const hasDetail = run.result != null || run.error != null;
  const progress = progressText(run.progress);
  const dialog = run.dialog ?? null;
  const waiting = dialog ? null : run.waiting ?? null;
  const blocked = Boolean(dialog || waiting);
  const status = blocked ? "Needs you" : DELEGATION_STATUS[run.status] ?? run.status ?? "Queued";
  const statusColor = blocked ? t.blocked : run.status === "failed" ? t.ansi1 : active ? t.working : run.status === "stopped" ? t.dim : t.ansi2;
  const label = run.label || PROVIDER_NAMES[run.provider] || run.provider || "Agent";
  const session = c.delegationSession?.(run.sessionId) ?? null;
  const promoted = Boolean(session?.promoted);
  // The live session state wins: a closed session's host is gone, whatever its run recorded.
  const terminal = session ? session.terminal : run.terminal ?? null;
  // A restored or previously closed Delegated Session is cold until a click
  // asks for it: Peek and ↗ Tab relaunch it on its saved native session file.
  const resumable = Boolean(session?.resumable);
  const peekable = Boolean(run.sessionId) && !run.sessionClosed;
  const promotable = peekable && (Boolean(terminal) || resumable) && !promoted;
  // A finished run's result or error that actually has text can be quoted back
  // by hand: the Delegation Run never injects itself (ADR-0002).
  const quotableText = [run.result, run.error].map((value) => detailText(value).trim()).find(Boolean) ?? "";
  const quotable = Boolean(quotableText) && !active;
  const head = h_flex().id(`delegation-${run.id}`).h(34).px(10).gap(8).items_center()
    .when(peekable, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => c.peekDelegation?.(run.sessionId, cx)))
    .child(providerIcon(run.provider, 14))
    .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().text_color(t.foreground).child(label))
    .child(div().flex_none().text_size(11.5).text_color(statusColor).child(status))
    .when(promoted, (e) => e.child(div().id(`delegation-promoted-${run.id}`).flex_none().text_size(10.5).text_color(t.dim).child("in a tab")))
    .when(quotable, (e) => e.child(h_flex().id(`delegation-quote-${run.id}`).flex_none().px(7).h(22).items_center().rounded(6)
      .cursor_pointer().text_size(11.5).text_color(t.accent).hover((s) => s.bg(t.hover)).tooltip("Quote this result back into the composer")
      .child("Quote back").on_click((_e, cx) => { cx.stop_propagation(); c.quoteDelegation(run, cx); })))
    .when(peekable, (e) => e.child(h_flex().id(`delegation-peek-${run.id}`).flex_none().px(7).h(22).items_center().rounded(6)
      .cursor_pointer().text_size(11.5).text_color(t.dim).hover((s) => s.bg(t.hover)).tooltip("Open this Delegated Session's full history in Peek")
      .child("Peek").on_click((_e, cx) => { cx.stop_propagation(); c.peekDelegation?.(run.sessionId, cx); })))
    .when(promotable, (e) => e.child(h_flex().id(`delegation-tab-${run.id}`).flex_none().px(7).h(22).items_center().rounded(6)
      .cursor_pointer().text_size(11.5).text_color(t.dim).hover((s) => s.bg(t.hover)).tooltip("Promote this Delegated Session into its own Chat tab")
      .child("↗ Tab").on_click((_e, cx) => { cx.stop_propagation(); c.promoteDelegation?.(run.sessionId, cx); })))
    .when(peekable && !promoted, (e) => e.child(h_flex().id(`delegation-close-${run.id}`).flex_none().px(7).h(22).items_center().rounded(6)
      .cursor_pointer().text_size(11.5).text_color(t.dim).hover((s) => s.bg(t.hover)).child("Close")
      .on_click((_e, cx) => { cx.stop_propagation(); c.closeDelegation?.(run.sessionId, cx); })))
    .when(active, (e) => e.child(h_flex().id(`delegation-stop-${run.id}`).flex_none().px(7).h(22).items_center().rounded(6)
      .cursor_pointer().text_size(11.5).text_color(t.ansi1).hover((s) => s.bg(t.hover)).child("Stop")
      .on_click((_e, cx) => { cx.stop_propagation(); c.stopDelegation(run.id, cx); })));
  // The host wants a tool run: the question and its choices, in place.
  const approval = dialog ? v_flex().id(`delegation-approval-${run.id}`).px(10).pb(8).gap(6)
    .child(h_flex().gap(5).items_center().text_size(11.5).text_color(t.blocked)
      .child(icon("shield", 11))
      .child(div().min_w(0).flex_1().truncate().child(dialog.title || "Approval needed")))
    .when(Boolean(dialog.message), (e) => e.child(div().text_size(11.5).line_height("17px").text_color(t.muted).max_h(80).overflow_hidden().child(dialog.message)))
    .child(h_flex().gap(6).flex_wrap().children(dialog.choices.map((ch) => approvalButton(run, ch, c)))) : null;
  // Any other question (questions, input, editor, select, confirm) needs the
  // whole Peek dialog: the card only says the session waits.
  const question = waiting ? h_flex().id(`delegation-waiting-${run.id}`).px(10).pb(8).gap(8).items_center().text_size(11.5).text_color(t.blocked)
    .child(icon("help", 11))
    .child(div().min_w(0).flex_1().truncate().child(waiting.title || "The agent asks"))
    .child(h_flex().id(`delegation-peek-waiting-${run.id}`).flex_none().h(24).px(9).items_center().rounded(6)
      .cursor_pointer().border_1().border_color(alpha(t.blocked, 0.45)).bg(t.raised).text_color(t.foreground)
      .hover((s) => s.opacity(0.88)).tooltip("Answer this question in the Peek dialog")
      .on_click((_e, cx) => { cx.stop_propagation(); c.peekDelegation?.(run.sessionId, cx); })
      .child("Answer in Peek")) : null;
  // The dispatched prompt may carry Quote Chips. Show its instruction as the
  // card's summary, and the quotes as compact chips that expand on demand,
  // instead of letting the raw serialized blocks flood the timeline.
  const prompt = String(run.text ?? "");
  const quoted = prompt.includes(QUOTE_HEADER) ? parseQuotedMessage(prompt) : null;
  const summary = (quoted?.quotes?.length ? quoted.instruction : prompt).replace(/\s+/g, " ").trim();
  const quoteChips = quoted?.quotes?.length ? h_flex().px(10).pb(6).gap(5).flex_wrap().children(quoted.quotes.map((quote, i) => {
    const key = `delegation-quote:${run.id}:${i}`;
    const open = c.expanded.has(key);
    return v_flex().gap(2)
      .child(h_flex().id(`delegation-chip-${run.id}-${i}`).flex_none().gap(5).items_center().rounded(6).px(7).py(2)
        .bg(alpha(t.accent, 0.12)).text_color(t.accent).text_size(11).cursor_pointer().hover((s) => s.bg(alpha(t.accent, 0.2)))
        .tooltip(open ? "Hide the quoted text" : "Preview the quoted text")
        .on_click((_e, cx) => c.toggle(key, cx))
        .child(icon(quote.source === "Delegation Run" ? "bot" : "message", 11))
        .child(div().max_w(240).truncate().child(quoteChipLabel(quote)))
        .child(icon(open ? "chevron-up" : "chevron-down", 10)))
      .when(open, (e) => e.child(div().id(`delegation-chip-text-${run.id}-${i}`).pl(6).text_size(12).line_height("18px").text_color(t.muted)
        .child(prose(`delegation-chip-prose-${run.id}-${i}`, quote.text || " ", c.openLink))));
  })) : null;
  const details = [];
  if (open && run.error != null) details.push(h_flex().flex_wrap().gap(6).items_start()
    .child(div().flex_none().text_size(11.5).text_color(t.ansi1).child("Error"))
    .child(div().min_w(0).flex_1().text_size(12.5).line_height("19px").text_color(t.foreground)
      .child(prose(`delegation-error-${run.id}`, detailText(run.error), c.openLink))));
  if (open && run.result != null) details.push(v_flex().gap(4)
    .child(div().text_size(11.5).text_color(t.dim).child("Result"))
    .child(div().text_size(12.5).line_height("19px").text_color(t.foreground)
      .child(prose(`delegation-result-${run.id}`, detailText(run.result), c.openLink))));
  return v_flex().rounded(10).overflow_hidden().border_1()
    .border_color(blocked ? alpha(t.blocked, 0.6) : run.status === "failed" ? alpha(t.ansi1, 0.45) : t.border)
    .bg(blocked ? alpha(t.blocked, 0.08) : t.surface)
    .child(head)
    .when(Boolean(approval), (e) => e.child(approval))
    .when(Boolean(question), (e) => e.child(question))
    .when(Boolean(summary), (e) => e.child(div().px(10).pb(4).min_w(0).truncate().text_size(11.5).text_color(t.muted).child(summary)))
    .when(Boolean(quoteChips), (e) => e.child(quoteChips))
    .when(Boolean(progress), (e) => e.child(h_flex().px(10).pb(7).gap(6).items_center().text_size(11.5).text_color(t.dim)
      .child(active ? spinner(10, statusColor) : div().w(10).flex_none())
      .child(div().min_w(0).truncate().child(progress))))
    .when(hasDetail, (e) => e.child(h_flex().id(`delegation-result-toggle-${run.id}`).px(10).pb(7).gap(5).items_center()
      .cursor_pointer().text_size(11.5).text_color(t.dim).hover((s) => s.text_color(t.foreground))
      .on_click((_e, cx) => c.toggle(openKey, cx))
      .child(icon(open ? "chevron-down" : "chevron-right", 11))
      .child(open ? "Hide result" : run.error != null && run.result == null ? "Show error" : "Show result")))
    .when(open && hasDetail, (e) => e.child(v_flex().border_t_1().border_color(c.line).px(10).py(8).gap(8).children(details)));
}

// While Pi works: what it's doing now, at the bottom of the timeline.
function activity(c) {
  const t = c.t;
  const a = c.activity;
  if (!a) return div();
  return h_flex().h(30).gap(8).items_center().text_size(12.5).text_color(t.muted)
    .child(a.waiting
      ? div().flex_none().w(8).h(8).rounded_full().bg(t.blocked).loop("opacity", { from: 0.35, to: 1, period: 1200 })
      : spinner(12, t.working))
    .child(div().flex_none().child(a.text))
    .when(a.since != null, (e) => e.child(div().flex_none().text_color(t.dim).child(`· ${secsSince(a.since, c)}s`)));
}

function notice(it, c) {
  const t = c.t;
  // A system milestone (context compaction) stands alone: a thin marker and a
  // faint sentence, never folded into the work around it.
  if (it.source === "compaction") {
    return h_flex().id(`notice-${it.id}`).h(24).gap(7).items_center().text_size(11.5).text_color(t.dim)
      .child(icon("circle-half", 11).text_color(alpha(t.accent, 0.8)))
      .child(div().flex_1().min_w(0).truncate().text_color(t.muted)
        .child(it.spans?.length ? spansOrText(it, c, t.muted) : it.text ?? "Context compacted"));
  }
  const color = it.level === "error" ? t.ansi1 : it.level === "warning" ? t.blocked : t.dim;
  return h_flex().gap(8).items_start().text_size(12)
    .child(div().pt(2).child(icon(it.source === "plan" ? "list-checks" : it.level === "info" ? "info" : "alert", 12).text_color(color)))
    .child(div().flex_1().min_w(0).text_color(t.muted).child(it.spans?.length ? spansOrText(it, c, t.muted) : it.text ?? ""));
}

function spansOrText(it, c, base) {
  return h_flex().flex_wrap().children(it.spans.map((s) => div().text_color(s.fg ? c.color(s.fg) ?? base : base).child(s.text ?? "")));
}

function custom(it, c) {
  const t = c.t;
  return v_flex()
    .child(v_flex().gap(4).px(12).py(8).rounded(10).border_1().border_color(t.border)
      .child(div().text_size(11).text_color(t.dim).child(it.customType ?? "message"))
      .child(div().text_size(13.5).child(prose(`cu-${it.id}`, it.text || " ", c.openLink))));
}

function waitingFor(it) {
  let args = it.args;
  if (typeof args === "string") {
    try { args = JSON.parse(args); } catch { args = null; }
  }
  const targets = Array.isArray(args?.receiverThreadIds) ? args.receiverThreadIds
    : Array.isArray(args?.agents) ? args.agents : [];
  return targets.length ? `Waiting on ${targets.length} agent${targets.length === 1 ? "" : "s"}` : "Waiting on agents";
}

// A subagent (ToolDetail "agent"): a light card, no nested frame, its steps
// hanging off the phase rail and only a hairline away from each other. An
// opened card separates the steps it took from the conclusion it reached.
function agentCard(it, d, c) {
  const t = c.t;
  const kids = (c.children?.get(it.id) ?? []).filter((k) => k.kind !== "assistant" || k.text?.trim());
  const open = c.expanded.has(`kids:${it.id}`);
  const active = it.status === "running" || it.status === "pending";
  // Only a settled run whose last reply closes the step stream is a conclusion.
  // A running agent, or an assistant note followed by more tools/thinking, is a
  // step that stays where it happened.
  const tail = kids.at(-1) ?? null;
  const final = !active && tail?.kind === "assistant" && tail.text?.trim() ? tail : null;
  const steps = final ? kids.filter((k) => k !== final) : kids;
  const latest = latestAgentTool(it, c.children);
  const live = open ? [] : cardLive(it, c.children);
  const latestActivity = latest ? latestActionLabel(latest, latest.detail ?? { type: "generic" })
    : live[0]?.kind === "thinking" ? "Thinking…" : live[0]?.kind === "assistant" ? live[0].text ? "Writing…" : "Working…"
      : active && d.agentType === "wait" ? waitingFor(it) : active ? "Working…"
        : final ? final.text.replace(/\s+/g, " ").trim().slice(0, 80)
          : it.status === "error" ? "Failed" : it.status === "declined" ? "Cancelled" : "No tool activity";
  const elapsed = active ? (Number.isFinite(it.ts) ? Math.max(0, c.now - it.ts) : null) : it.durationMs;
  const edge = it.status === "error" ? t.ansi1 : it.status === "declined" ? t.blocked : active ? t.working : t.accent;
  const brief = d.description || it.title || it.name;
  const head = h_flex().id(`agent-${it.id}`).h(40).px(9).gap(7).items_center().cursor_pointer().tooltip(brief)
    .hover((s) => s.bg(t.hover)).on_click((_e, cx) => c.toggle(`kids:${it.id}`, cx))
    .child(div().flex_none().w(2).h(22).rounded_full().bg(edge))
    .child(v_flex().flex_1().min_w(0).gap(2)
      .child(h_flex().gap(6).items_center().min_w(0)
        .child(div().min_w(0).truncate().text_size(12.5).font_medium().text_color(t.foreground).child(brief))
        .when(Boolean(d.agentType), (e) => e.child(chip(d.agentType, t.muted, t))))
      .child(div().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(latestActivity)))
    .child(h_flex().flex_none().gap(4).items_center().text_size(11).text_color(t.dim)
      .child(plural(steps.length, "step")).child(icon(open ? "chevron-down" : "chevron-right", 10)))
    .when(elapsed != null && elapsed >= 100, (e) => e.child(div().flex_none().text_size(10.5).text_color(t.dim).child(duration(elapsed))))
    .child(statusIcon(it.status, t));
  let body = null;
  if (open && (steps.length || final)) {
    const pieces = [];
    if (steps.length) {
      const content = v_flex().w_full().gap(3)
        .children(steps.map((k) => (k.kind === "tool" ? tool(k, c) : k.kind === "thinking" ? thinking(k, c)
          : k.kind === "assistant" ? div().flex_none().text_size(13).line_height("20px").text_color(t.muted).child(blocks(k, c)) : item(k, c))));
      const list = scrollWell({
        id: `agent-steps-${it.id}`,
        key: `agent-steps-${it.id}`,
        maxH: EXPANDED_GROUP_MAX_H,
        estH: steps.length * 28,
        state: c.agentStepsWell?.(it.id) ?? null,
        onMeasured: (h, cx) => c.agentStepsMeasured?.(it.id, h, EXPANDED_GROUP_MAX_H, cx),
        onWheel: (e, cx) => c.agentStepsWheel?.(it.id, e, EXPANDED_GROUP_MAX_H, cx),
        c,
        content,
      });
      pieces.push(railBody(div().pt(2).child(list), c));
    }
    if (final) {
      pieces.push(v_flex().gap(4).pt(6).border_t_1().border_color(alpha(t.border, 0.6))
        .child(h_flex().gap(5).items_center().text_size(10.5).text_color(t.dim)
          .child(icon("corner-up-right", 10)).child("Conclusion"))
        .child(div().text_size(13).line_height("20px").text_color(t.foreground).child(blocks(final, c))));
    }
    body = v_flex().gap(5).px(9).pb(9).children(pieces);
  } else if (live.length) {
    body = v_flex().border_t_1().border_color(alpha(t.border, 0.6)).px(9).py(5).gap(3).children(live.map((k) => liveRow(k, c)));
  }
  return v_flex().flex_none().rounded(8).overflow_hidden().border_1()
    .border_color(alpha(it.status === "error" ? t.ansi1 : t.border, 0.5)).bg(alpha(t.surface, 0.6))
    .child(head).children(body ? [body] : []);
}

// A step at work inside a folded agent card: a tool's semantic label, or a thinking's seconds.
function liveRow(k, c) {
  const t = c.t;
  const row = h_flex().gap(8).items_center().text_size(11.5).text_color(t.dim).child(spinner(11, t.working));
  if (k.kind === "thinking") return row.child(div().flex_none().text_color(t.muted).child("Thinking…")).child(div().flex_none().child(`${secsSince(k.ts, c)}s`));
  return row.child(div().flex_1().min_w(0).truncate().font_family(c.mono).child(latestActionLabel(k, k.detail ?? { type: "generic" })));
}

// A subagent's plan (item kind "plan"), replaced in place as it changes: a
// Tasks bar with a capsule progress, then the steps in their own scroll well.
function plan(it, c) {
  const t = c.t;
  const { done, total } = planProgress(it);
  const complete = total > 0 && done === total;
  return v_flex().rounded(10).border_1().border_color(alpha(t.border, 0.6)).bg(t.surface).overflow_hidden()
    .child(h_flex().px(12).py(9).gap(8).items_center()
      .child(icon("list-checks", 13).text_color(t.accent))
      .child(div().flex_1().text_size(12.5).font_medium().text_color(t.foreground).child("Tasks"))
      .child(h_flex().flex_none().h(20).px(8).items_center().rounded_full()
        .bg(alpha(complete ? t.ansi2 : t.accent, 0.12)).text_size(11).text_color(complete ? t.ansi2 : t.muted).child(`${done}/${total}`)))
    .child(div().border_t_1().border_color(alpha(t.border, 0.6)).max_h(320).overflow_y_scroll().px(12).py(8).child(planSteps(it, t)));
}

// A plan's progress (a subagent's card, or the strip's state.plan): how many
// steps are done, and the step it's on (in progress, else the first pending one).
export function planProgress(plan) {
  const steps = plan.steps ?? [];
  const done = steps.filter((x) => x.status === "completed").length;
  const current = steps.find((x) => x.status === "in_progress") ?? steps.find((x) => x.status === "pending") ?? null;
  return { done, total: steps.length, current: current?.text ?? null };
}

// Whether `next` carries on `prev` (a step's text kept), as the host's markers count it.
export function samePlan(prev, next) {
  return Boolean(prev && next) && next.steps.some((x) => prev.steps.some((y) => y.text === x.text));
}

export function planSteps(p, t) {
  return v_flex().gap(6)
    .when(Boolean(p.explanation), (e) => e.child(div().text_size(12.5).text_color(t.muted).child(p.explanation)))
    .child(v_flex().gap(3).children((p.steps ?? []).map((x) => {
      const st = x.status;
      const mark = st === "completed" ? icon("circle-check", 13).text_color(t.ansi2)
        : st === "in_progress" ? icon("circle-half", 13).text_color(t.accent) : icon("circle", 13).text_color(t.dim);
      return h_flex().gap(8).items_start().text_size(13)
        .child(div().pt(3).child(mark))
        .child(div().flex_1().min_w(0).line_height("20px")
          .text_color(st === "completed" ? t.dim : st === "in_progress" ? t.foreground : t.muted)
          .when(st === "completed", (e) => e.line_through())
          .when(st === "in_progress", (e) => e.font_medium())
          .child(x.text));
    })));
}
