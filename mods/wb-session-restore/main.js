import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { appHome, checking, exec, hc, machines, panes, readTextFile, run, setShared, shared, spaces, terminals, theme } from "herdr";
import { captureInventory } from "./inventory.js";
import { createSessionRestoreDriver, SNAPSHOT_INTERVAL_MS } from "./runtime.mjs";

const oneLine = (value, max = 180) => {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
};

function errorText(error) {
  return oneLine(error?.message ?? error ?? "会话恢复遇到错误");
}

function countProjects(snapshot) {
  return new Set((snapshot?.spaces ?? []).map((space) => JSON.stringify([space.machine ?? null, space.folder || space.id]))).size;
}

function localStore() {
  try {
    const store = globalThis.localStorage;
    if (store?.getItem && store?.setItem && store?.removeItem) return store;
  } catch {}

  // Herdr's native mod runtime does not always expose Web Storage. `shared`
  // persists the same small values across app reloads and can back the driver.
  return {
    getItem(key) {
      const value = shared(key);
      if (value == null) return null;
      return typeof value === "string" ? value : JSON.stringify(value);
    },
    setItem(key, raw) {
      let value = raw;
      try { value = JSON.parse(raw); } catch {}
      setShared(key, value);
    },
    removeItem(key) { setShared(key, null); },
  };
}

async function runtimeNode(home) {
  try {
    const config = JSON.parse((await readTextFile(`${home.replace(/\/+$/, "")}/mods/chat/config.json`)) ?? "{}");
    if (typeof config.node === "string" && config.node) return config.node;
  } catch {}
  return "node";
}

async function stateCli(operation, args = []) {
  const home = String(appHome()).replace(/\/+$/, "");
  const script = `${home}/mods/wb-session-restore/state-cli.mjs`;
  return exec(await runtimeNode(home), [script, operation, ...(operation === "command" ? args : [home, ...args])]);
}

function actionButton(id, label, t, onClick, primary = false) {
  return h_flex().id(id).h(26).px(10).flex_none().items_center().justify_center().rounded_full().cursor_pointer()
    .text_size(11.5)
    .when(primary, (el) => el.bg(t.accent).text_color(t.background))
    .when(!primary, (el) => el.bg(t.raised).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
    .on_click(onClick)
    .child(label);
}

export default class SessionRestore extends View {
  init(_props, cx) {
    this.driver = null;
    this.plan = null;
    this.snapshot = null;
    this.error = null;
    this.busy = false;
    this.starting = false;
    this.autoRestore = false;
    this.timer = null;
    if (checking()) return;

    const storage = localStore();
    const home = String(appHome()).replace(/\/+$/, "");
    const launchNode = runtimeNode(home);
    const launchHelper = `${home}/mods/wb-session-restore/launch-cwd.mjs`;
    const inventoryApi = { appHome, spaces, panes, terminals, machines, readTextFile, hc, exec, node: launchNode, sleep: (ms) => cx.sleep(ms) };
    this.driver = createSessionRestoreDriver({
      appHome: home,
      captureInventory: (savedSnapshot, options) => captureInventory(inventoryApi, { savedSnapshot, ...options }),
      stateCli,
      run,
      launchArgv: async (cwd, argv) => [await launchNode, "--no-warnings", launchHelper, cwd, "--", ...argv],
      spaces,
      panes,
      terminals,
      sleep: (ms) => cx.sleep(ms),
      localStorage: storage,
      onPrompt: (plan, snapshot) => {
        this.plan = plan;
        this.snapshot = snapshot;
        this.error = null;
      },
      onClosePrompt: () => { this.plan = null; },
      onError: (error) => { this.error = errorText(error); },
      onChange: (change) => {
        if (change?.prompt) this.plan = change.prompt;
        if (change && "state" in change) this.snapshot = change.state;
        if (change?.busy != null) this.busy = change.busy;
        if (change?.error) this.error = errorText(change.error);
        if (change?.snapshot) { this.snapshot = change.snapshot; this.error = null; }
      },
    });
    this.autoRestore = this.driver.autoRestoreEnabled;
    this.timer = cx.timer.every(SNAPSHOT_INTERVAL_MS, (asyncCx) => this.tick(asyncCx));
    // Resolve an old snapshot before the first snapshot tick; with no saved
    // state, the tick immediately records the current workspace.
    this.starting = true;
    cx.spawn(async (asyncCx) => {
      try {
        const startup = await this.driver.start();
        const result = startup?.ready || startup?.reason === "no-saved-state"
          ? await this.driver.tick()
          : startup;
        this.autoRestore = this.driver.autoRestoreEnabled;
        if (result?.error || this.driver.lastError) this.error = errorText(result?.error ?? this.driver.lastError);
      } catch (error) {
        this.error = errorText(error);
      } finally {
        this.starting = false;
        asyncCx.notify();
      }
    });
  }

  close() {
    this.timer?.cancel();
    this.driver?.dispose();
  }

  tick(cx) {
    if (!this.driver || this.starting) return;
    const before = this.tickViewState();
    cx.spawn(async (asyncCx) => {
      try {
        const result = await this.driver.tick();
        if (result?.error || this.driver.lastError) this.error = errorText(result?.error ?? this.driver.lastError);
      } catch (error) {
        this.error = errorText(error);
      }
      if (this.tickViewState().some((value, index) => !Object.is(value, before[index]))) asyncCx.notify();
    });
  }

  tickViewState() {
    const hasPlan = Boolean(this.plan);
    return [
      JSON.stringify(this.plan ?? null),
      this.error,
      this.busy,
      this.autoRestore,
      hasPlan ? countProjects(this.snapshot) : null,
      hasPlan ? (this.snapshot?.spaces ?? []).reduce((total, space) => total
        + (space.tabs ?? []).reduce((tabTotal, tab) => tabTotal + (tab.panes ?? []).length, 0), 0) : null,
    ];
  }

  perform(method, cx) {
    if (!this.driver || this.busy) return;
    this.busy = true;
    this.error = null;
    cx.notify();
    cx.spawn(async (asyncCx) => {
      try {
        const result = await this.driver[method]();
        this.autoRestore = this.driver.autoRestoreEnabled;
        if (result?.error) this.error = errorText(result.error);
        if (result?.ok === false && !result.error) this.error = "部分会话未能恢复，请重试或忽略。";
      } catch (error) {
        this.error = errorText(error);
      } finally {
        this.busy = Boolean(this.driver?.busy);
        asyncCx.notify();
      }
    });
  }

  toggleAutoRestore(cx) {
    if (!this.driver || this.busy) return;
    this.busy = true;
    cx.spawn(async (asyncCx) => {
      try {
        await this.driver.setAutoRestore(!this.autoRestore);
        this.autoRestore = this.driver.autoRestoreEnabled;
      } catch (error) {
        this.error = errorText(error);
      } finally {
        this.busy = Boolean(this.driver?.busy);
        asyncCx.notify();
      }
    });
  }

  render() {
    // An empty element has no intrinsic size, which keeps the fixed floating
    // layout slot invisible while satisfying Herdr's View render contract.
    if (!this.driver || (!this.plan && !this.error)) return div();
    const t = theme();
    const n = (this.snapshot?.spaces ?? []).reduce((total, space) => total
      + (space.tabs ?? []).reduce((tabTotal, tab) => tabTotal + (tab.panes ?? []).length, 0), 0);
    const m = countProjects(this.snapshot);
    const stop = (_event, cx) => cx.stop_propagation();
    const restore = (_event, cx) => this.perform("restore", cx);
    const ignore = (_event, cx) => this.perform("ignore", cx);
    const toggle = (_event, cx) => this.toggleAutoRestore(cx);

    return h_flex().w_full().items_end().justify_center().pb(14)
      .when(Boolean(this.plan), (outer) => outer.child(h_flex().id("session-restore-bar").min_w(0).max_w(900).px(12).py(6).gap(10).items_center()
        .rounded_full().bg(t.popover).border_1().border_color(t.border).shadow_lg().text_color(t.foreground)
        .on_mouse_down("left", stop)
        .child(div().min_w(0).truncate().text_size(12).child(`检测到上次退出前有 ${n} 个会话（${m} 个项目）`))
        .when(Boolean(this.error), (bar) => bar.child(div().min_w(0).truncate().max_w(300).text_size(11).text_color(t.ansi1).child(this.error)))
        .child(actionButton("session-restore-now", this.busy ? "正在恢复…" : "一键恢复", t, restore, true))
        .child(actionButton("session-restore-ignore", "忽略", t, ignore))
        .child(h_flex().id("session-restore-auto").h(26).px(5).gap(5).flex_none().items_center().rounded_full().cursor_pointer()
          .text_size(11).text_color(this.autoRestore ? t.foreground : t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click(toggle)
          .child(svg(this.autoRestore ? "mods/chat/icons/check.svg" : "mods/chat/icons/square.svg").size(13))
          .child("下次自动恢复"))))
      .when(Boolean(this.error) && !this.plan, (outer) => outer.child(h_flex().id("session-restore-error").max_w(700).px(12).py(7).gap(8).items_center()
        .rounded_full().bg(t.popover).border_1().border_color(t.border).shadow_lg().text_color(t.ansi1).text_size(11.5)
        .on_mouse_down("left", stop)
        .child(div().min_w(0).truncate().child(`会话恢复：${this.error}`))
        .when(Boolean(this.driver.state?.spaces?.length), (bar) => bar
          .child(actionButton("session-restore-retry", this.busy ? "正在恢复…" : "重试", t, restore, true))
          .child(actionButton("session-restore-error-ignore", "忽略", t, ignore)))
        .child(actionButton("session-restore-dismiss", "关闭", t, (_event, cx) => { this.error = null; cx.notify(); }))));
  }
}
