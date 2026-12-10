// The composer: a growing Textarea, its key bindings, the slash and @target/@file
// menus, image chips and prompt history. The view owns what Enter, Esc and
// the menus do (main.js `actions`); this keeps the text state and the keys.
//
// Keys (spike d): the Textarea takes Up/Down/Enter before any on_key_down,
// but bindings in a context of ours *around* it ("HerdrChatMenu > Input") win,
// so the wrapper's key_context says which keys we want right now:
//   HerdrChatMenu     a menu is open: ↑ ↓ Enter Tab Esc drive it
//   HerdrChatEmpty    nothing typed (or a recalled prompt): ↑ ↓ walk history
//   HerdrChatComposer text typed: Enter sends (steers while working), Alt+Enter
//                  queues a follow-up, Shift+Enter is a newline
//   HerdrChatAsk      a permission card is open and nothing is typed: 1–9
//                  choose, ↑ ↓ move, Enter answers, Esc denies
//   HerdrChatQuestions the same for a questions card, and Space ticks
// Esc is ours in all of them.

import { div } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea } from "gpui-base";
import { alpha, baseName, fileChip, icon, thumbnail } from "./util.js";
import { normalizeQuoteChip, quoteChipLabel } from "./delegation.js";
import { follow } from "./menus.js";
import { keyHint } from "./shortcuts.js";
import { PLATFORM } from "./platform.js";

const CONTEXTS = ["HerdrChatMenu", "HerdrChatEmpty", "HerdrChatComposer", "HerdrChatAsk", "HerdrChatQuestions"];
const CARDS = ["HerdrChatAsk", "HerdrChatQuestions"];
const DIGITS = ["1", "2", "3", "4", "5", "6", "7", "8", "9"];
export const ACTIONS = ["herdrchat_enter", "herdrchat_up", "herdrchat_down", "herdrchat_tab", "herdrchat_escape", "herdrchat_space", ...DIGITS.map((d) => `herdrchat_digit_${d}`)];

// The composer's bindings in the app's keymap (keymap.js says when).
export function bindComposerKeys(cx) {
  const b = [];
  for (const ctx of CONTEXTS) {
    // Sending (Enter steers, Alt+Enter queues a follow-up) is the `steer` and `followUp` shortcuts
    // (shortcuts.js), so the person can rebind them; in a menu and on an approval card Enter stays ours.
    if (ctx === "HerdrChatMenu" || CARDS.includes(ctx)) b.push({ keystroke: "enter", action: "herdrchat_enter", context: `${ctx} > Input` });
    b.push({ keystroke: "escape", action: "herdrchat_escape", context: ctx });
    // An Input's own Esc (a picker's filter field) would win over the context around it.
    b.push({ keystroke: "escape", action: "herdrchat_escape", context: `${ctx} > Input` });
  }
  for (const ctx of CARDS) for (const d of DIGITS) b.push({ keystroke: d, action: `herdrchat_digit_${d}`, context: `${ctx} > Input` });
  // Handled by the composer (pasteKey) and the picker's search field (menus.js), the two fields in these contexts.
  for (const ctx of CONTEXTS) for (const k of PLATFORM.pasteChords) b.push({ keystroke: k, action: "herdrchat_paste", context: `${ctx} > Input` });
  b.push({ keystroke: "space", action: "herdrchat_space", context: "HerdrChatQuestions > Input" });
  for (const ctx of ["HerdrChatMenu", "HerdrChatEmpty", ...CARDS]) {
    b.push({ keystroke: "up", action: "herdrchat_up", context: `${ctx} > Input` });
    b.push({ keystroke: "down", action: "herdrchat_down", context: `${ctx} > Input` });
  }
  b.push({ keystroke: "tab", action: "herdrchat_tab", context: "HerdrChatMenu" });
  // The dialog card: Enter submits an input; Esc cancels (an editor keeps Enter).
  b.push({ keystroke: "enter", action: "herdrchat_dialog_enter", context: "HerdrChatDialog > Input" });
  b.push({ keystroke: "escape", action: "herdrchat_dialog_escape", context: "HerdrChatDialog" });
  b.push({ keystroke: "escape", action: "herdrchat_dialog_escape", context: "HerdrChatEditor" });
  b.push({ keystroke: PLATFORM.submitChord, action: "herdrchat_dialog_enter", context: "HerdrChatEditor > Input" });
  cx.bind_keys(b);
}

// Fuzzy-ish rank: prefix > word start > substring > subsequence.
export function rank(name, q) {
  if (!q) return 1;
  const n = name.toLowerCase();
  q = q.toLowerCase();
  if (n.startsWith(q)) return 4 - n.length / 1000;
  if (n.split(/[-:_/ ]/).some((w) => w.startsWith(q))) return 3 - n.length / 1000;
  if (n.includes(q)) return 2 - n.length / 1000;
  let i = 0;
  for (const ch of n) if (ch === q[i]) i++;
  return i === q.length ? 1 - n.length / 1000 : 0;
}

// A skill in the text is a pill (an inline token): its text is the command
// (`/skill:diagnose`), so the value reads as typed; the pill shows its name.
export const skillToken = (s) => ({ id: `skill:${s.command}`, text: `/${s.command}`, label: s.name });

// A leading @target routes the message to a Delegated Session: a new one for a
// provider, or an existing Chat-scoped Delegated Session (`@codex #1`). Its text
// keeps the target stable in a recovered draft; the rendered pill makes that
// routing visible.
function providerDisplayName(provider, label) {
  const display = typeof label === "string" ? label.replace(/^(?:New task|Failed new task|Saved draft) · /, "") : "";
  return display || provider.replace(/[-_]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function normalizeTarget(target, label = null) {
  if (typeof target === "string") return { kind: "provider", provider: target, label };
  if (!target) return null;
  const provider = target.provider ?? "";
  if (target.kind === "session" || target.sessionId) {
    const sessionId = target.sessionId ?? target.id;
    if (!sessionId) return null;
    const sessionLabel = target.label ?? provider;
    return { kind: "session", sessionId, provider, label: sessionLabel };
  }
  if (!provider) return null;
  return { kind: "provider", provider, label: target.label ?? null };
}

function delegationText(target) {
  return target.kind === "session" ? `@${target.label}` : `@${target.provider}`;
}

export function delegationToken(target, label = null) {
  const t = normalizeTarget(target, label);
  if (!t) return null;
  if (t.kind === "session") {
    return { id: `delegation:session:${t.sessionId}`, text: delegationText(t), label: t.label, kind: "session", provider: t.provider };
  }
  return { id: `delegation:${t.provider}`, text: delegationText(t), label: providerDisplayName(t.provider, t.label), kind: "provider", provider: t.provider };
}

// An image chip's thumbnail: a fixed box, so the composer keeps its height while the image loads.
const THUMB = { w: 64, h: 48 };

export class Composer {
  // `skills()`: the chat's skill commands, [{command, name}] (main.js).
  // `onRemoveChip(chip)`: an image chip's ✕.
  constructor(cx, { onChange, onPasteOther, onRemoveChip, placeholder, skills }) {
    this.ta = TextareaState.new({ placeholder: placeholder ?? "Message…" });
    this.ta.set_auto_grow(1, 10);
    this.skills = skills ?? (() => []);
    this.onRemoveChip = onRemoveChip;
    this.value = "";
    this.cursor = 0; // where the last edit ended: the state has no getter for it
    this.chips = []; // {path, size, label, pending}: `size` as the host reads it (protocol.md v3.7), else null
    this.quotes = []; // Quote Chips: {id, source, label, text} handed over explicitly
    this.quotePreview = new Set(); // Quote Chip ids whose quoted text is expanded in the tray
    this.menu = null; // {kind: "slash"|"mentions"|"files", query, items, sel, start}
    this.history = null; // {list, i, text}
    this.recoveries = []; // failed/new drafts kept separate when the composer already contains another draft
    this.nextRecovery = 0;
    this.pendingDrafts = new Map(); // attachment chips remain owned while a dispatch is in flight
    this.focused = false;
    this.ta.on("change", (_e, cx) => {
      const before = this.value;
      this.value = this.ta.value();
      this.cursor = editEnd(before, this.value);
      if (this.history && this.value !== this.history.text) this.history = null;
      this.invalidateMovedDelegation();
      this.pillTyped(before);
      onChange?.(cx);
    });
    this.ta.on("focus", (_e, cx) => { this.focused = true; cx.notify(); });
    this.ta.on("blur", (_e, cx) => { this.focused = false; cx.notify(); });
    this.onPasteOther = onPasteOther;
    this.ta.on("paste_other", (_e, cx) => this.onPasteOther?.(cx));
  }

  // One of PLATFORM.pasteChords: the clipboard's text where the cursor is, as Ctrl+V puts it (the
  // field's change event follows), else what a paste of no text does (an image).
  pasteKey(cx) {
    const text = cx.read_from_clipboard();
    if (text) this.ta.replace(text);
    else this.onPasteOther?.(cx);
  }

  focus() {
    this.ta.focus();
  }

  // The text, with its skill commands as pills. Routing is restored only by
  // callers that explicitly carry the target into the new value.
  set(text, target = {}) {
    const tokens = this.skillSpans(text);
    const token = delegationToken(target);
    const targetText = token?.text ?? null;
    if (token && text.startsWith(targetText) && (text.length === targetText.length || /\s/.test(text[targetText.length] ?? ""))) {
      tokens.push({ range: { start: 0, end: targetText.length }, token });
      tokens.sort((a, b) => a.range.start - b.range.start);
    }
    this.ta.set_value(tokens.length ? { text, tokens } : text);
    this.value = text;
    this.cursor = text.length;
    this.ta.set_selected_range({ start: text.length, end: text.length });
  }

  // Where `/command` of a known skill stands as a word in `text`.
  skillSpans(text) {
    const out = [];
    for (const s of this.skills()) {
      const word = `/${s.command}`;
      const re = new RegExp(`(^|\\s)${escapeRe(word)}(?=\\s|$)`, "g");
      for (const m of text.matchAll(re)) out.push({ range: { start: m.index + m[1].length, end: m.index + m[1].length + word.length }, token: skillToken(s) });
    }
    return out.sort((a, b) => a.range.start - b.range.start);
  }

  tokens() {
    return this.ta.tokens?.() ?? [];
  }

  delegationPill() {
    return this.tokens().find((t) => t.range.start === 0 && t.token.id.startsWith("delegation:")) ?? null;
  }

  delegationTarget() {
    const pill = this.delegationPill();
    if (!pill) return null;
    const id = pill.token.id.slice("delegation:".length);
    const provider = pill.token.provider;
    if (id.startsWith("session:")) {
      return { kind: "session", sessionId: id.slice("session:".length), provider, label: pill.token.label ?? provider };
    }
    return { kind: "provider", provider: provider ?? id, label: pill.token.label ?? id };
  }

  // When text is inserted before a routed prefix, keep its visible @provider
  // text but discard the route token. That makes the edit an ordinary prompt.
  invalidateMovedDelegation() {
    const token = this.tokens().find((entry) => entry.token.id.startsWith("delegation:")
      && (entry.range.start !== 0 || this.value.slice(entry.range.start, entry.range.end) !== entry.token.text));
    if (token) this.keepDelegationText(token);
  }

  keepDelegationText(entry) {
    const cursor = this.cursor;
    const visible = this.value.slice(entry.range.start, entry.range.end);
    this.ta.set_selected_range(entry.range);
    this.ta.replace(visible);
    this.value = this.ta.value();
    this.cursor = cursor;
    this.ta.set_selected_range({ start: cursor, end: cursor });
  }

  // A child chat cannot route a target. Drop its token while keeping @provider
  // in the prompt as ordinary visible text.
  demoteDelegation() {
    const target = this.tokens().find((entry) => entry.token.id.startsWith("delegation:"));
    if (!target) return false;
    this.keepDelegationText(target);
    this.menu = null;
    return true;
  }

  // A draft snapshot keeps the raw text, target, images, and the sendable text
  // apart so a rejected delegation can be restored without losing its route.
  draft() {
    const target = this.delegationTarget();
    return {
      ...(target ?? {}),
      text: this.value,
      message: this.message(),
      images: [...this.chips],
      quotes: [...this.quotes],
    };
  }

  hasContent() {
    return Boolean(this.message().trim() || this.chips.length || this.quotes.length);
  }

  hasDraft() {
    return Boolean(this.delegationTarget() || this.hasContent());
  }

  holdDraft(draft) {
    const id = `dispatch-${++this.nextRecovery}`;
    this.pendingDrafts.set(id, draft);
    return id;
  }

  releaseDraft(id) {
    this.pendingDrafts.delete(id);
  }

  ownsChip(chip) {
    if (this.chips.includes(chip)) return true;
    const drafts = [...this.pendingDrafts.values(), ...this.recoveries];
    return drafts.some((draft) => draft.images?.includes(chip));
  }

  restoreDraft(draft) {
    this.set(draft.text ?? "", { kind: draft.kind, provider: draft.provider, label: draft.label, sessionId: draft.sessionId });
    this.chips = (draft.images ?? []).map((im) => {
      im.size ??= null;
      im.label ??= baseName(im.path);
      im.pending ??= false;
      return im;
    });
    this.quotes = [...(draft.quotes ?? [])];
    this.quotePreview.clear();
    this.menu = null;
    this.history = null;
  }

  // `status` is the recovery state ("failed" | "saved"); `draft.kind` keeps the
  // routing target ("provider" | "session") so Restore still works.
  addRecovery(draft, status = "failed") {
    const recovery = { ...draft, id: `delegation-recovery-${++this.nextRecovery}`, status };
    this.recoveries.push(recovery);
    return recovery;
  }

  removeRecovery(id) {
    const i = this.recoveries.findIndex((x) => x.id === id);
    return i < 0 ? null : this.recoveries.splice(i, 1)[0];
  }

  // What to send: the skill pills become the message's leading `/command`s,
  // in the order they stand, and the rest follows. A pill inside the text
  // leaves its name there; the same skill twice runs once.
  message() {
    const target = this.delegationPill();
    let text = this.value;
    let pills = this.skillPills();
    if (target) {
      text = text.slice(0, target.range.start) + text.slice(target.range.end);
      pills = pills.map((p) => ({ ...p, range: {
        start: p.range.start >= target.range.end ? p.range.start - (target.range.end - target.range.start) : p.range.start,
        end: p.range.end >= target.range.end ? p.range.end - (target.range.end - target.range.start) : p.range.end,
      } }));
    }
    if (!pills.length) return target ? text.trimStart() : text;
    let rest = "";
    let at = 0;
    for (const { range, token } of pills) {
      rest += text.slice(at, range.start);
      if (rest.trim()) rest += token.label ?? token.text.slice(1);
      at = range.end;
    }
    rest = (rest + text.slice(at)).trim();
    const lead = [...new Set(pills.map((p) => p.token.text))].join(" ");
    return `${lead}${rest ? ` ${rest}` : ""}`;
  }

  // The skill pills in the text, in order.
  skillPills() {
    return this.tokens().filter((t) => t.token.id.startsWith("skill:")).sort((a, b) => a.range.start - b.range.start);
  }

  // A skill command typed out in full, then a space or newline: a pill.
  pillTyped(before) {
    if (this.value.length !== before.length + 1 || !/\s/.test(this.value[this.cursor - 1] ?? "")) return;
    const head = this.value.slice(0, this.cursor - 1);
    const m = /(^|\s)\/(\S+)$/.exec(head);
    const s = m && this.skills().find((x) => x.command === m[2]);
    if (!s) return;
    const start = head.length - m[2].length - 1;
    if (this.tokens().some((t) => t.range.start < head.length && t.range.end > start)) return;
    this.ta.set_selected_range({ start, end: head.length });
    this.ta.replace_with_token(skillToken(s));
    this.ta.set_selected_range({ start: this.cursor, end: this.cursor });
    this.value = this.ta.value();
  }

  // A skill picked from the menu: a pill in place of the "/query" being typed, then a space.
  insertSkill(s) {
    const m = this.menu;
    const start = m?.start ?? 0;
    const end = start + 1 + (m?.query?.length ?? 0);
    this.ta.set_selected_range({ start, end });
    this.ta.replace_with_token(skillToken(s));
    this.ta.replace(" ");
    this.value = this.ta.value();
    this.cursor = start + skillToken(s).text.length + 1;
    this.menu = null;
  }

  // A target picked at the start: one removable target pill, then a space.
  // `target` is a menu entry (`{kind, provider, label, id}`) or a bare
  // provider string; an existing Delegated Session keeps its `#n` label.
  insertDelegation(target, label) {
    const token = delegationToken(target, label);
    if (!token) return;
    const m = this.menu;
    const start = m?.start ?? 0;
    const end = start + 1 + (m?.query?.length ?? 0);
    const hasFollowingSpace = /\s/.test(this.value[end] ?? "");
    this.ta.set_selected_range({ start, end });
    this.ta.replace_with_token(token);
    if (!hasFollowingSpace) this.ta.replace(" ");
    this.value = this.ta.value();
    this.cursor = start + token.text.length + 1;
    this.ta.set_selected_range({ start: this.cursor, end: this.cursor });
    this.menu = null;
  }

  removeDelegation() {
    const pill = this.delegationPill();
    if (!pill) return false;
    const end = pill.range.end + (this.value[pill.range.end] === " " ? 1 : 0);
    this.ta.set_selected_range({ start: pill.range.start, end });
    this.ta.replace("");
    this.value = this.ta.value();
    this.cursor = pill.range.start;
    this.ta.set_selected_range({ start: this.cursor, end: this.cursor });
    return true;
  }

  // `pending`: a dropped file the host is still copying (main.js attachImage); it gets the thumbnail's box.
  addChip(path, { pending = false, size = null } = {}) {
    const chip = { path, size, label: baseName(path), pending };
    this.chips.push(chip);
    return chip;
  }

  removeChip(i) {
    const [ch] = this.chips.splice(i, 1);
    if (ch) this.onRemoveChip?.(ch);
  }

  // A Quote Chip is attached from a Primary Agent reply or a Delegation Run
  // result; the same source twice stays one chip so the handoff stays legible.
  // Restored drafts and freshly quoted replies normalize to the same chip even
  // when their ids differ, so compare the visible identity too.
  addQuote(chip) {
    if (!chip) return null;
    const quote = normalizeQuoteChip(chip);
    const duplicate = this.quotes.some((q) => q.id === quote.id
      || (q.source === quote.source && q.label === quote.label && q.text === quote.text));
    if (!duplicate) this.quotes.push(quote);
    return quote;
  }

  removeQuote(id) {
    const i = this.quotes.findIndex((q) => q.id === id);
    if (i < 0) return null;
    this.quotePreview.delete(id);
    return this.quotes.splice(i, 1)[0];
  }

  toggleQuotePreview(id) {
    if (this.quotePreview.has(id)) this.quotePreview.delete(id);
    else this.quotePreview.add(id);
    return this.quotePreview.has(id);
  }

  clear() {
    this.set("");
    this.chips = [];
    this.quotes = [];
    this.quotePreview.clear();
    this.menu = null;
    this.history = null;
  }

  context() {
    // Text, an image chip or a Quote Chip is content: a draft that only carries
    // handed-over context is not "empty" and must not hand ↑↓ to history or
    // let a dialog card steal the keyboard.
    const content = Boolean(this.value.trim() || this.chips.length || this.quotes.length);
    // A menu, or a select/confirm dialog while nothing is typed: ↑ ↓ Enter choose.
    if (this.menu?.items?.length || (this.dialogKeys && !content)) return "HerdrChatMenu";
    if (this.askCard && !content) return this.askCard === "questions" ? "HerdrChatQuestions" : "HerdrChatAsk";
    if (!content || (this.history && this.value === this.history.text)) return "HerdrChatEmpty";
    return "HerdrChatComposer";
  }

  // Up/Down through the prompts sent before (newest first).
  recall(list, dir) {
    if (!list.length) return false;
    if (!this.history) {
      if (dir > 0) return false;
      this.history = { list, i: -1, draft: this.value };
    }
    const i = this.history.i - dir; // up = older = higher index
    if (i < 0) {
      const draft = this.history.draft ?? "";
      this.history = null;
      this.set(draft);
      return true;
    }
    if (i >= this.history.list.length) return false;
    this.history.i = i;
    this.history.text = this.history.list[i];
    this.set(this.history.text);
    return true;
  }

  // What the text asks for: "/cmd" alone (every command), "/name" being
  // typed anywhere else (skills only: the rest need the whole message), a
  // leading @provider target, or an @file reference later in the prompt.
  wanted() {
    const v = this.value;
    const inPill = (at) => this.tokens().some((t) => t.range.start <= at && t.range.end > at);
    const slash = /^\/([^\s]*)$/.exec(v);
    if (slash && !inPill(0)) return { kind: "slash", query: slash[1], start: 0 };
    const head = v.slice(0, this.cursor);
    // A leading @ may name an existing Delegated Session (`@codex #1`): allow
    // the single space before `#n`. Any later @ stays a file reference.
    if (!this.delegationPill() && head.startsWith("@")) {
      const lead = /^@([^\s@]*(?: +#\d*)?\s?)$/.exec(head);
      if (lead) return { kind: "mentions", query: lead[1].replace(/\s+$/, ""), start: 0 };
    }
    const mid = /(^|\s)\/([^\s/]*)$/.exec(head);
    if (mid) {
      const start = head.length - mid[2].length - 1;
      if (!inPill(start)) return { kind: "slash", query: mid[2], start, skillsOnly: true };
    }
    const at = /(^|\s)@([^\s@]*)$/.exec(head);
    if (at) {
      const start = head.length - at[2].length - 1;
      if (!inPill(start)) return { kind: start === 0 ? "mentions" : "files", query: at[2], start };
    }
    return null;
  }

  moveSel(d) {
    const m = this.menu;
    if (!m?.items?.length) return;
    m.sel = (m.sel + d + m.items.length) % m.items.length;
    follow(m);
  }

  // Replace the selected "@query" with "@path ", preserving any inline pills.
  insertFile(path) {
    const m = this.menu ?? this.wanted();
    const query = m?.query;
    const start = m?.start;
    if (start == null || query == null) return false;
    const end = start + 1 + query.length;
    const hasFollowingSpace = /\s/.test(this.value[end] ?? "");
    this.ta.set_selected_range({ start, end });
    this.ta.replace(`@${path}${hasFollowingSpace ? "" : " "}`);
    this.value = this.ta.value();
    this.cursor = start + path.length + 2;
    this.ta.set_selected_range({ start: this.cursor, end: this.cursor });
    this.menu = null;
    return true;
  }

  // The composer card (visual-v2.md §1): the text, image chips, then the
  // footer row `c.footer` (model, thinking, context; statuses, ⋯) and the
  // send / stop button. `c` is the view's render context (cards.js).
  view(t, c) {
    const quotes = this.quotes.map((quote) => {
      const open = this.quotePreview.has(quote.id);
      const remove = div().id(`quote-remove-${quote.id}`).cursor_pointer().rounded(4).hover((s) => s.text_color(t.foreground).bg(t.hover))
        .on_click((_e, cx) => { cx.stop_propagation(); this.removeQuote(quote.id); cx.notify(); }).child(icon("x", 10));
      const lines = quote.text.split("\n");
      const preview = lines.slice(0, 6).join("\n");
      const chip = h_flex().id(`quote-chip-${quote.id}`).gap(5).items_center().rounded(7).px(8).py(3)
        .bg(alpha(t.accent, 0.12)).border_1().border_color(alpha(t.accent, 0.22)).text_color(t.accent).text_size(11).cursor_pointer()
        .hover((s) => s.bg(alpha(t.accent, 0.2)))
        .tooltip(open ? "Hide the quoted text" : "Preview the quoted text")
        .on_click((_e, cx) => { cx.stop_propagation(); this.toggleQuotePreview(quote.id); cx.notify(); })
        .child(icon(quote.source === "Delegation Run" ? "bot" : "message", 11))
        .child(div().max_w(220).truncate().child(quoteChipLabel(quote)))
        .child(remove);
      return v_flex().id(`quote-row-${quote.id}`).flex_none().max_w_full().gap(3).child(chip)
        .when(open, (e) => e.child(div().id(`quote-preview-${quote.id}`).pl(9).pr(4).text_size(11).line_height("16px").text_color(t.dim)
          .child(`${preview}${lines.length > 6 ? "\n…" : ""}`)));
    });
    const chips = this.chips.map((ch, i) => {
      const x = div().id(`chip-x-${i}`).cursor_pointer().rounded(4).hover((s) => s.text_color(t.foreground).bg(t.hover))
        .on_click((_e, cx) => { cx.stop_propagation(); this.removeChip(i); cx.notify(); }).child(icon("x", 11));
      const thumb = ch.pending
        ? h_flex().id(`chip-${i}`).flex_none().rounded(10).border_1().border_color(t.border)
          .child(h_flex().w(THUMB.w).h(THUMB.h).items_center().justify_center().text_color(t.muted).child(icon("image", 16)))
        : thumbnail(`chip-${i}`, ch, THUMB.w, THUMB.h, c);
      if (thumb) {
        return div().relative().flex_none().child(thumb.tooltip(ch.label))
          .child(x.absolute().top(4).right(4).p(1).bg(t.raised).border_1().border_color(t.border).text_color(t.muted));
      }
      return fileChip(`chip-${i}`, ch.label, t).pr(6).bg(t.raised).child(x);
    });
    let wrap = div().id("composer-box").w_full().min_w(0).key_context(this.context());
    for (const a of ACTIONS) wrap = wrap.on_action(a, (_e, cx) => c.action(a, cx));
    if (PLATFORM.pasteChords.length) wrap = wrap.on_action("herdrchat_paste", (_e, cx) => this.pasteKey(cx));
    wrap = wrap.child(Textarea.new(this.ta).w_full().px(14).pt(12).pb(4).text_size(14).text_color(t.foreground).bg(alpha(t.background, 0))
      .token((tok, _cx) => this.pillEl(tok, t)));
    const recoveries = this.recoveries.map((draft) => {
      const failed = draft.status === "failed";
      const label = draft.label ?? draft.provider ?? "Message draft";
      const text = !failed ? `Saved draft · ${label}` : draft.kind === "session" ? `Failed · ${label}` : `Failed new task · ${label}`;
      return h_flex().id(draft.id).px(10).py(4).gap(8).items_center().rounded(7).bg(t.raised)
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(failed ? t.blocked : t.dim).child(text))
        .child(div().id(`delegation-recovery-restore-${draft.id}`).flex_none().cursor_pointer().text_size(11).text_color(t.accent)
          .on_click((_e, cx) => { cx.stop_propagation(); c.restoreRecovery?.(draft.id, cx); }).child("Restore"))
        .child(div().id(`delegation-recovery-dismiss-${draft.id}`).flex_none().cursor_pointer().text_color(t.dim)
          .on_click((_e, cx) => { cx.stop_propagation(); c.dismissRecovery?.(draft.id, cx); }).child(icon("x", 11)));
    });
    const working = c.working;
    const typed = this.hasContent();
    const stop = working && !typed;
    // The composer has the keyboard here: a stop key the field keeps (Ctrl+C off macOS) wouldn't stop.
    const stopKey = keyHint("stop", { inFields: true });
    const btn = h_flex().id(stop ? "stop" : "send").flex_none().w(30).h(30).rounded(10).items_center().justify_center().cursor_pointer()
      .bg(stop ? t.foreground : typed ? t.solid : t.raised)
      .text_color(stop ? t.background : typed ? t.solid_foreground : t.dim)
      .hover((s) => s.opacity(0.85))
      .tooltip(stop ? `Stop (Esc${stopKey ? ` · ${stopKey}` : ""})` : working ? "Steer (Enter)" : "Send (Enter)")
      .on_click((_e, cx) => c.action(stop ? "herdrchat_stop" : "herdrchat_enter", cx))
      .child(icon(stop ? "square" : "arrow-up", stop ? 11 : 15));
    return v_flex().w_full().rounded(14).border_1().border_color(this.focused ? alpha(t.accent, 0.55) : t.input).bg(t.surface)
      .when(this.focused, (e) => e.shadow_sm())
      .when(recoveries.length > 0, (e) => e.child(v_flex().px(8).pt(8).gap(4).children(recoveries)))
      .child(wrap)
      .when(quotes.length > 0, (e) => e.child(h_flex().px(12).pt(8).pb(2).gap(6).flex_wrap().children(quotes)))
      .when(chips.length > 0, (e) => e.child(h_flex().px(12).pb(6).gap(6).flex_wrap().children(chips)))
      .child(h_flex().h(42).pl(8).pr(6).gap(4).items_center()
        .child(h_flex().flex_1().min_w(0).gap(2).items_center().overflow_hidden().child(c.footer ?? div())) // clips, never under the button
        .child(btn));
  }

  pillEl(tok, t) {
    if (tok.token.id.startsWith("skill:")) return skillPillEl(tok, t);
    if (!tok.token.id.startsWith("delegation:")) return null;
    const session = tok.token.id.startsWith("delegation:session:");
    const h = Math.max(18, Math.min(22, Math.round(tok.line_height) - 2));
    const label = session ? tok.token.label ?? tok.token.text.replace(/^@/, "") : `New task · ${tok.token.label ?? tok.token.id.slice("delegation:".length)}`;
    return h_flex().id("delegation-pill").h(h).px(6).gap(5).items_center().rounded(5).text_size(11.5).font_medium()
      .bg(alpha(t.accent, tok.selected ? 0.3 : 0.18)).text_color(t.accent)
      .child(icon(session ? "bot" : "sparkles", 11)).child(label)
      .child(div().id("delegation-pill-remove").cursor_pointer().rounded(3).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { cx.stop_propagation(); this.removeDelegation(); cx.notify(); }).child(icon("x", 9)));
  }
}

// The pill a skill token draws in the text (cards.js draws the same in a sent message).
function skillPillEl(tok, t) {
  if (!tok.token.id.startsWith("skill:")) return null;
  const h = Math.max(18, Math.min(22, Math.round(tok.line_height) - 2));
  return h_flex().h(h).px(6).gap(4).items_center().rounded(5).text_size(12.5).font_medium()
    .bg(alpha(t.accent, tok.selected ? 0.3 : 0.14)).text_color(t.accent)
    .child(icon("book", 11.5)).child(tok.token.label ?? tok.token.text);
}

// Where an edit from `a` to `b` ends in `b`: after what was typed or pasted.
function editEnd(a, b) {
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  return b.length - s;
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
