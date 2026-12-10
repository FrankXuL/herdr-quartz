import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, InputState, Input, ScrollHandle } from "gpui-base";
import { appHome, closeOverlay, exec, focused, openOverlay, panes, props, readTextFile, run, spaces, theme, checking } from "herdr";

const LIMIT = 100;
const DEBOUNCE_MS = 180;
const cliPath = () => `${appHome().replace(/\/+$/, "")}/mods/wb-omnisearch/omnisearch-cli.mjs`;
const stateCliPath = () => `${appHome().replace(/\/+$/, "")}/mods/wb-session-restore/state-cli.mjs`;
const sessionKey = (session) => `${session?.provider ?? ""}:${session?.sessionId ?? session?.id ?? session?.sessionRef ?? ""}`;
const itemText = (value, max = 160) => {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
};
function markedParts(value) {
  const source = String(value ?? "").replace(/\s+/g, " ").trim();
  const parts = [];
  const tags = /<\/?mark>/gi;
  let at = 0, highlighted = false;
  for (const match of source.matchAll(tags)) {
    if (match.index > at) parts.push({ text: source.slice(at, match.index), highlighted });
    highlighted = !/^<\//.test(match[0]);
    at = match.index + match[0].length;
  }
  if (at < source.length) parts.push({ text: source.slice(at), highlighted });
  return parts;
}
const unmarkedText = (value) => markedParts(value).map((part) => part.text).join("");
const previewText = (value, max = 3200) => {
  const text = String(value ?? "").replace(/\r\n?/g, "\n");
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};
const parseObject = (value) => {
  try {
    const parsed = JSON.parse(value ?? "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

async function runtimeNode() {
  const home = appHome().replace(/\/+$/, "");
  const config = parseObject(await readTextFile(`${home}/mods/chat/config.json`).catch(() => null));
  return typeof config.node === "string" && config.node.trim() ? config.node : "node";
}

async function runOmni(node, operation, args = []) {
  return exec(node, [cliPath(), operation, ...args.map(String)]);
}

async function chatSettings() {
  const home = appHome().replace(/\/+$/, "");
  return parseObject(await readTextFile(`${home}/data/herdr-chat/settings.json`));
}

function cliArray(result, label) {
  if (result?.code !== 0) throw new Error((result?.stderr || result?.stdout || `${label} failed`).trim());
  let parsed;
  try { parsed = JSON.parse(result.stdout || "[]"); }
  catch { throw new Error(`${label} returned invalid JSON`); }
  if (!Array.isArray(parsed)) throw new Error(`${label} returned an invalid list`);
  return parsed;
}

async function stateCommand(pane, options) {
  const node = await runtimeNode();
  const result = await exec(node, [stateCliPath(), "command", JSON.stringify(pane), JSON.stringify(options)]);
  if (result?.code !== 0) throw new Error((result?.stderr || result?.stdout || "恢复命令生成失败").trim());
  let action;
  try { action = JSON.parse(result.stdout || "null"); }
  catch { throw new Error("恢复命令返回了无效的 JSON"); }
  if (action?.kind !== "tab.new" || !action.args) throw new Error("恢复命令生成了无效的操作");
  if (options.spaceId && action.args.space !== options.spaceId) throw new Error("恢复命令没有指向当前空间");
  if (pane.kind === "chat") {
    const expectedSession = pane.sessionFile ?? pane.sessionId;
    const chat = action.args.props;
    if (action.args.mod !== "chat" || chat?.chat !== pane.chat || chat?.provider !== pane.provider
      || chat?.cwd !== pane.cwd || chat?.session !== expectedSession) throw new Error("Chat 恢复参数不完整");
  }
  if (pane.kind === "agent" && (!Array.isArray(action.args.argv) || !action.args.argv.length)) {
    throw new Error("终端恢复命令缺少启动参数");
  }
  return action;
}

function activeSpace() {
  return spaces().find((space) => space.active) ?? null;
}

function currentFolder(space) {
  return space?.folder ?? null;
}

function focusLive(item) {
  if (!item?.addr) throw new Error("活动会话没有终端地址");
  const focus = focused();
  const chat = item.chat ?? item.chatId ?? null;
  if (chat) {
    const pane = panes().find((candidate) => candidate?.pane === item.pane) ?? null;
    const tabId = pane?.tab ?? item.tabId ?? null;
    const space = tabId ? spaces().find((candidate) => candidate.tabs?.some((tab) => tab.id === tabId)) : null;
    const spaceId = space?.id ?? item.spaceId ?? null;
    if (pane?.mod === "chat" && focus?.pane === pane.pane && focus?.tab === tabId && focus?.space === spaceId) {
      closeCurrentOverlay();
      return;
    }
    closeCurrentOverlay();
    if (spaceId && focus?.space !== spaceId) run("space.select", { id: spaceId });
    if (tabId) run("tab.select", { id: tabId });
    if (pane?.mod === "chat") run("pane.focus", { pane: pane.pane });
    else openOverlay({
      mod: "chat",
      kind: "dialog",
      width: 0.8,
      height: 0.8,
      props: { chat, peek: item.addr, ...(item.provider ? { provider: item.provider } : {}) },
    });
    return;
  }
  if (focus?.terminal === item.addr) {
    closeCurrentOverlay();
    return;
  }
  const matches = panes().filter((pane) => pane?.terminal === item.addr);
  const pane = matches.length === 1 ? matches[0] : null;
  const space = pane
    ? spaces().find((candidate) => candidate.tabs?.some((tab) => tab.id === pane.tab))
    : null;
  const spaceId = space?.id ?? item.spaceId ?? null;
  const tabId = pane?.tab ?? item.tabId ?? null;
  const paneId = pane?.pane ?? item.pane ?? null;
  closeCurrentOverlay();
  if (spaceId && (space?.active !== true || focus?.space !== spaceId)) run("space.select", { id: spaceId });
  if (tabId) run("tab.select", { id: tabId });
  if (paneId) run("pane.focus", { pane: paneId });
  else run("terminal.peek", { terminal: item.addr });
}

function closeCurrentOverlay() {
  const overlay = props()?.overlay;
  if (overlay) closeOverlay(overlay);
}

function chooseExactMatch(rows) {
  const terminal = focused()?.terminal;
  if (terminal) {
    const current = rows.find((item) => item?.addr === terminal);
    if (current) return current;
  }
  const focus = focused();
  if (focus?.space || focus?.tab) {
    const currentTab = rows.find((item) => item?.spaceId === focus.space && item?.tabId === focus.tab);
    if (currentTab) return currentTab;
  }
  return rows[0] ?? null;
}

function focusError(error) {
  return String(error?.message ?? error);
}

export default class OmniSearch extends View {
  init(_props, cx) {
    this.query = "";
    this.live = [];
    this.archived = [];
    this.selection = null;
    this.mode = "live";
    this.preview = [];
    this.previewStatus = null;
    this.liveStatus = "正在加载…";
    this.archiveStatus = "正在加载…";
    this.footerError = null;
    this.sourceError = null;
    this.searchToken = 0;
    this.debounceToken = 0;
    this.previewToken = 0;
    this.selectionToken = 0;
    this.actionToken = 0;
    this.actionBusy = false;
    this.liveActivationKey = null;
    this.liveScroll = ScrollHandle.new();
    this.archiveScroll = ScrollHandle.new();
    this.previewScroll = ScrollHandle.new();
    this.focusHandle = cx.focus_handle();
    this.input = InputState.new({ placeholder: "搜索活动会话和历史会话…" });
    this.input.on("change", (_event, cx) => {
      this.query = this.input.value();
      this.scheduleSearch(cx);
    });
    this.input.on("submit", (event, cx) => this.activateSelected(cx, Boolean(event?.shift)));
    this.input.focus();
    if (!checking()) {
      cx.timer.after(150, () => this.input.focus());
      this.requestSearch(cx);
    }
  }

  requestSearch(cx) {
    const token = ++this.searchToken;
    this.debounceToken++;
    this.loadQuery(cx, token, this.mode, this.query.trim());
  }

  scheduleSearch(cx) {
    const token = ++this.searchToken;
    const debounce = ++this.debounceToken;
    this.previewToken++;
    this.actionToken++;
    this.selectionToken++;
    this.selection = null;
    this.liveActivationKey = null;
    this.preview = [];
    this.previewStatus = "选择会话查看预览";
    if (this.mode === "live") {
      this.live = [];
      this.liveStatus = "正在搜索活动会话…";
    } else {
      this.archived = [];
      this.archiveStatus = "正在搜索历史会话…";
    }
    this.footerError = null;
    this.sourceError = null;
    this.previewScroll = ScrollHandle.new();
    cx.notify();
    cx.timer.after(DEBOUNCE_MS, () => {
      if (this.debounceToken === debounce) this.loadQuery(cx, token, this.mode, this.query.trim());
    });
  }

  loadQuery(cx, token, mode, query) {
    this.selection = null;
    this.preview = [];
    this.previewStatus = "选择会话查看预览";
    if (mode === "live") this.liveStatus = "正在搜索活动会话…";
    else this.archiveStatus = "正在搜索历史会话…";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const node = await runtimeNode();
        const args = mode === "live"
          ? [
            ...(query ? ["--query", query] : []),
            ...(typeof focused()?.terminal === "string" && focused().terminal ? ["--exclude", focused().terminal] : []),
          ]
          : [...(query ? ["--query", query] : []), "--limit", String(LIMIT)];
        const result = await runOmni(node, mode === "live" ? "live" : "sessions", args);
        if (this.searchToken !== token || this.mode !== mode) return;
        const rows = cliArray(result, mode === "live" ? "Live search" : "History search");
        if (mode === "live") {
          const focusedPane = focused()?.pane;
          this.live = focusedPane ? rows.filter((item) => item?.pane !== focusedPane) : rows;
          this.liveStatus = this.live.length ? null : "没有活动会话";
        } else {
          this.archived = rows;
          this.archiveStatus = rows.length ? null : "没有历史会话";
        }
        this.sourceError = null;
        this.footerError = this.sourceError;
        const first = mode === "live" ? this.live[0] : this.archived[0];
        if (first) this.select(mode === "live" ? "live" : "archive", first, cx);
        else cx.notify();
      } catch (error) {
        if (this.searchToken !== token || this.mode !== mode) return;
        if (mode === "live") this.liveStatus = "无法加载活动会话";
        else this.archiveStatus = "无法加载历史会话";
        this.sourceError = focusError(error);
        this.footerError = this.sourceError;
        cx.notify();
      }
    });
  }

  select(kind, item, cx) {
    if (!item) return;
    const key = kind === "live" ? item.addr : sessionKey(item);
    this.mode = kind === "live" ? "live" : "archive";
    this.selection = { kind, key };
    this.liveActivationKey = null;
    this.selectionToken++;
    this.actionToken++;
    const token = ++this.previewToken;
    this.previewScroll = ScrollHandle.new();
    if (kind === "live") {
      const text = item.output || item.snippet || "";
      this.preview = text ? [{ role: "live", text }] : [];
      this.previewStatus = text ? null : "当前会话没有可预览的输出";
      cx.notify();
      return;
    }

    this.preview = [];
    this.previewStatus = "正在读取历史预览…";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        if (typeof item.sessionRef !== "string" || !item.sessionRef) throw new Error("历史会话没有可读取的引用");
        const node = await runtimeNode();
        const result = await runOmni(node, "preview", ["--provider", item.provider, "--ref", item.sessionRef]);
        if (this.previewToken !== token) return;
        const turns = cliArray(result, "History preview");
        this.preview = turns;
        this.previewStatus = turns.length ? null : "没有可预览的文本";
      } catch (error) {
        if (this.previewToken !== token) return;
        this.previewStatus = "无法加载历史预览";
        this.footerError = focusError(error);
      }
      cx.notify();
    });
  }

  selectedItem() {
    if (!this.selection) return null;
    return this.selection.kind === "live"
      ? this.live.find((item) => item?.addr === this.selection.key) ?? null
      : this.archived.find((item) => sessionKey(item) === this.selection.key) ?? null;
  }

  move(delta, cx) {
    const items = this.mode === "live" ? this.live : this.archived;
    if (!items.length) return;
    const kind = this.mode === "live" ? "live" : "archive";
    const current = items.findIndex((item) => this.selection?.key === (kind === "live" ? item?.addr : sessionKey(item)));
    const next = Math.max(0, Math.min(items.length - 1, (current < 0 ? 0 : current) + delta));
    this.select(kind, items[next], cx);
    (this.mode === "live" ? this.liveScroll : this.archiveScroll).scroll_to_item(next);
  }

  switchMode(mode, cx) {
    if (mode !== "live" && mode !== "archive" || this.mode === mode) return;
    this.mode = mode;
    this.selection = null;
    this.preview = [];
    this.previewStatus = "选择会话查看预览";
    if (mode === "live") {
      this.live = [];
      this.liveStatus = "正在搜索活动会话…";
    } else {
      this.archived = [];
      this.archiveStatus = "正在搜索历史会话…";
    }
    this.footerError = null;
    this.sourceError = null;
    this.previewToken++;
    this.selectionToken++;
    this.actionToken++;
    this.requestSearch(cx);
    cx.notify();
  }

  switchModeFromKeyboard(cx) {
    this.switchMode(this.mode === "live" ? "archive" : "live", cx);
  }

  keyDown(event, cx) {
    if (event.key === "escape") this.dismiss();
    else if (event.key === "down") this.move(1, cx);
    else if (event.key === "up") this.move(-1, cx);
    else if (event.key === "tab" || event.key === "Tab") this.switchModeFromKeyboard(cx);
    else if (event.key === "enter") this.activateSelected(cx, Boolean(event.modifiers?.shift));
    else return;
    cx.stop_propagation();
    cx.notify();
  }

  dismiss() {
    this.actionToken++;
    const overlay = props()?.overlay;
    if (overlay) closeOverlay(overlay);
  }

  async activeMatch(session) {
    const provider = session?.provider;
    const sessionId = session?.sessionId ?? session?.id;
    const sessionRef = session?.sessionRef;
    if (typeof provider !== "string" || !provider || (!sessionId && !sessionRef)) {
      throw new Error("无法确认此历史会话是否已在运行");
    }
    const args = ["--provider", provider];
    if (sessionId) args.push("--session-id", sessionId);
    if (sessionRef) args.push("--ref", sessionRef);
    const result = await runOmni(await runtimeNode(), "live", args);
    return cliArray(result, "Live session lookup");
  }

  async restoreArchive(session, terminal, cx, token, selectionToken, searchToken) {
    const matches = await this.activeMatch(session);
    if (this.actionToken !== token || this.selectionToken !== selectionToken || this.searchToken !== searchToken) return;
    const active = chooseExactMatch(matches);
    if (active) {
      focusLive(active);
      return;
    }

    const space = activeSpace();
    if (!space?.id) throw new Error("没有可用于恢复会话的空间");
    if (space.machine) throw new Error(`当前空间位于 ${space.machine}，请切换到本机空间后恢复会话`);
    const cwd = session.cwd || currentFolder(space);
    if (!cwd) throw new Error("历史会话没有工作目录");
    const title = itemText(session.title || session.snippet || session.provider, 48);
    const key = `omni:${sessionKey(session)}`;
    const chat = `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const pane = {
      key,
      kind: terminal ? "agent" : "chat",
      provider: session.provider,
      cwd,
      sessionId: session.sessionId ?? session.id,
      sessionFile: session.sessionRef,
      title,
      ...(terminal ? {} : { chat }),
    };
    const settings = await chatSettings();
    const prefs = settings?.[session.provider] && typeof settings[session.provider] === "object" ? settings[session.provider] : {};
    const argv = (value) => Array.isArray(value) ? value.map(String) : typeof value === "string" && value ? [value] : [];
    const options = {
      appHome: appHome(),
      spaceId: space.id,
      name: title,
      args: argv(prefs.args),
      tui: argv(prefs.tui),
      ...(typeof prefs.command === "string" && prefs.command ? { command: prefs.command } : {}),
    };
    const action = await stateCommand(pane, options);
    if (this.actionToken !== token || this.selectionToken !== selectionToken || this.searchToken !== searchToken) return;
    run(action.kind, action.args);
    this.dismiss();
    cx.notify();
  }

  activateSelected(cx, terminal) {
    if (this.actionBusy) return;
    const selected = this.selectedItem();
    if (!selected) return;
    if (this.selection.kind === "live") {
      if (this.liveActivationKey === this.selection.key) return;
      this.liveActivationKey = this.selection.key;
      try {
        focusLive(selected);
      } catch (error) {
        this.liveActivationKey = null;
        this.footerError = focusError(error);
        cx.notify();
      }
      return;
    }
    const token = ++this.actionToken;
    const selectionToken = this.selectionToken;
    const searchToken = this.searchToken;
    this.actionBusy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await this.restoreArchive(selected, terminal, cx, token, selectionToken, searchToken);
      } catch (error) {
        if (this.actionToken === token && this.selectionToken === selectionToken && this.searchToken === searchToken) {
          this.footerError = focusError(error);
        }
      } finally {
        this.actionBusy = false;
        cx.notify();
      }
    });
  }

  row(kind, item, index, t) {
    const key = kind === "live" ? item.addr : sessionKey(item);
    const active = this.selection?.kind === kind && this.selection.key === key;
    const title = item.title || unmarkedText(item.snippet) || item.provider || "未命名会话";
    const detail = item.snippet || item.output || item.cwd || "";
    const detailLine = item.snippet
      ? h_flex().min_w(0).flex_1().overflow_hidden().whitespace_nowrap()
        .children(markedParts(item.snippet).map((part) => div().flex_none().when(part.highlighted, (e) => e.bg(`${t.accent}33`).rounded(2))
          .text_color(t.dim).child(part.text)))
      : div().w_full().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(itemText(detail, 160));
    const safeKey = `${index}-${String(key).replace(/[^A-Za-z0-9_-]/g, "-")}`;
    return h_flex().id(`omni-${kind}-${safeKey}`).w_full().h(48).flex_none().min_w(0).px(9).gap(8).items_center().rounded(9).cursor_pointer()
      .when(active, (e) => e.bg(t.selected))
      .when(!active, (e) => e.hover((s) => s.bg(t.hover)))
      .on_click((_event, cx) => this.select(kind, item, cx))
      .child(svg(kind === "live" ? "mods/chat/icons/terminal.svg" : "mods/chat/icons/message.svg").size(14).flex_none().text_color(active ? t.foreground : t.muted))
      .child(v_flex().flex_1().min_w(0).gap(3)
        .child(div().w_full().min_w(0).truncate().text_size(12).text_color(t.foreground).child(itemText(title, 100)))
        .child(detailLine));
  }

  modeButton(mode, label, count, t) {
    const active = this.mode === mode;
    return h_flex().id(`omni-mode-${mode}`).h(25).px(9).gap(5).flex_none().items_center().rounded_full().cursor_pointer()
      .bg(active ? t.selected : t.chrome).text_color(active ? t.foreground : t.muted)
      .hover((e) => e.bg(t.hover).text_color(t.foreground))
      .on_click((_event, cx) => this.switchMode(mode, cx))
      .child(div().text_size(10.5).child(label))
      .child(div().text_size(10).text_color(active ? t.foreground : t.dim).child(String(count)));
  }

  columnView(kind, title, items, status, scroll, t) {
    return v_flex().id("omni-results-column").flex_1().min_w(0).min_h(0).gap(5)
      .child(h_flex().h(22).flex_none().px(3).gap(6).items_center()
        .child(div().flex_1().text_size(10.5).font_semibold().text_color(t.muted).child(title))
        .child(div().flex_none().text_size(10).text_color(t.dim).child(String(items.length))))
      .child(v_flex().id("omni-results-list").flex_1().min_h(0).gap(2).overflow_y_scrollbar().track_scroll(scroll)
        .children(items.map((item, index) => this.row(kind, item, index, t)))
        .when(!items.length, (e) => e.child(div().p(9).text_size(11).text_color(t.dim).child(status ?? "没有匹配的会话"))));
  }

  previewAction(id, label, terminal, t) {
    return h_flex().id(id).h(21).px(7).flex_none().items_center().rounded(7)
      .when(this.actionBusy, (e) => e.bg(t.chrome).text_color(t.dim))
      .when(!this.actionBusy, (e) => e.bg(t.raised).text_color(t.foreground).cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click((_event, cx) => this.activateSelected(cx, terminal)))
      .child(div().text_size(10).child(label));
  }

  renderPreview(t) {
    const selected = this.selectedItem();
    const selectedKind = this.selection?.kind === "live" ? "LIVE" : "ARCHIVE";
    return v_flex().id("omni-preview").flex_1().min_w(0).min_h(0).gap(6).px(10).py(7).rounded(10).bg(t.chrome)
      .child(h_flex().h(24).flex_none().items_center().gap(7)
        .child(div().flex_none().text_size(10).font_semibold().text_color(t.accent).child(selected ? selectedKind : "PREVIEW"))
        .child(div().id("omni-preview-title").flex_1().min_w(0).truncate().text_size(11.5).text_color(t.foreground)
          .child(selected?.title || unmarkedText(selected?.snippet) || "选择会话查看预览"))
        .when(Boolean(selected), (e) => e.child(this.selection.kind === "live"
          ? this.previewAction("omni-preview-action-live", "聚焦", false, t)
          : h_flex().flex_none().gap(4)
            .child(this.previewAction("omni-preview-action-chat", "Chat 打开", false, t))
            .child(this.previewAction("omni-preview-action-terminal", "终端恢复", true, t))))
        .when(this.actionBusy, (e) => e.child(div().text_size(10).text_color(t.dim).child("正在恢复…"))))
      .child(v_flex().id("omni-preview-list").flex_1().min_h(0).gap(5).overflow_y_scrollbar().track_scroll(this.previewScroll)
        .when(this.previewStatus, (e) => e.child(div().p(7).text_size(11).text_color(t.dim).child(this.previewStatus)))
        .children(this.preview.map((turn, index) => {
          const role = turn.role === "user" ? "我" : turn.role === "assistant" ? "AI" : turn.role === "live" ? "LIVE" : turn.role || "会话";
          const lines = previewText(turn.text).split("\n").map((line) => div().w_full().min_w(0).whitespace_normal().child(line || "\u00a0"));
          return v_flex().id(`omni-preview-turn-${index}`).w_full().min_w(0).flex_none().gap(3).px(8).py(6).rounded(9)
            .when(turn.role === "user" || turn.role === "live", (e) => e.bg(t.raised))
            .child(div().text_size(10).text_color(turn.role === "assistant" ? t.accent : t.muted).child(role))
            .child(v_flex().w_full().min_w(0).text_size(11).text_color(t.foreground).children(lines));
        })));
  }

  render() {
    const t = theme();
    const liveMode = this.mode === "live";
    const kind = liveMode ? "live" : "archive";
    const items = liveMode ? this.live : this.archived;
    const status = liveMode ? this.liveStatus : this.archiveStatus;
    const scroll = liveMode ? this.liveScroll : this.archiveScroll;
    return v_flex().id("wb-omnisearch").track_focus(this.focusHandle).size_full().min_w(0).min_h(0).p(9).gap(7).bg(t.popover).text_color(t.foreground).text_size(12)
      .on_key_down((event, cx) => this.keyDown(event, cx))
      .child(h_flex().id("omni-search-row").h(36).flex_none().px(10).gap(8).items_center().rounded(11).border_1().border_color(t.accent).bg(t.background)
        .child(svg("mods/workspace-chrome/search.svg").size(15).flex_none().text_color(t.dim))
        .child(Input.new(this.input).flex_1().h_full().text_size(13).text_color(t.foreground))
        .child(div().flex_none().text_size(10.5).text_color(t.dim).child(this.mode === "live" ? "活动会话" : "历史会话")))
      .child(h_flex().id("omni-mode-row").h(26).flex_none().gap(5).items_center()
        .child(this.modeButton("live", "Live", this.live.length, t))
        .child(this.modeButton("archive", "归档", this.archived.length, t)))
      .child(h_flex().id("omni-work-area").flex_1().min_h(0).min_w(0).gap(8)
        .child(this.columnView(kind, liveMode ? "LIVE" : "归档会话", items, status, scroll, t).w(350).flex_none())
        .child(div().w(1).flex_none().bg(t.border))
        .child(this.renderPreview(t)))
      .when(Boolean(this.footerError), (e) => e.child(h_flex().id("omni-error-footer").w_full().min_w(0).px(8).py(5).rounded(8).bg(t.raised)
        .child(div().flex_1().min_w(0).whitespace_normal().text_size(10.5).text_color(t.ansi1).child(this.footerError))))
      .child(h_flex().id("omni-keyboard-footer").h(18).flex_none().items_center()
        .child(div().flex_1().text_size(10).text_color(t.dim).child("↑↓ 选择  ·  Tab 切换  ·  Enter 聊天 / 聚焦  ·  ⇧↵ 终端恢复  ·  Esc 关闭")));
  }
}
