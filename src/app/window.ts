import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import type { ComponentState } from "../server/host.js";
import { hostName, makerName, modelName, spent } from "../server/talk.js";
import type { OfficeWindow } from "../server/window.js";
import type { MenuItem } from "./menu.js";
import { providerPanel } from "./provider-panel.js";
import { stewardPanel } from "./steward-panel.js";
import { maker, when, workPanel, type Lists } from "./work-panel.js";

type Child = Node | string | null | undefined | false | Child[];
type View = Lists & ReturnType<OfficeWindow["overview"]> & { components: ComponentState[]; lazy: number; layout: "outline" | "summary" };
type Ask = View["asks"][number];

const app = new App({ name: "办公室", version: "0.1.0" }, { availableDisplayModes: ["inline", "fullscreen"] }, { autoResize: false });
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const shell = $("shell"), home = $("home"), side = $("side-page"), pop = $("pop"), more = $("more"), bar = $("library-bar");

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, ...children: Child[]) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  const append = (kids: Child[]) => {
    for (const kid of kids) {
      if (Array.isArray(kid)) append(kid);
      else if (kid) node.append(kid);
    }
  };
  append(children);
  return node;
}

function btn(text: string, cls: string, action: () => unknown, key: string) {
  const node = h("button", cls, text);
  node.type = "button";
  node.dataset.key = key;
  node.onclick = () => run(action);
  return node;
}

function chevron() {
  const box = h("span", "");
  box.innerHTML = '<svg class="chevron" viewBox="0 0 12 12" aria-hidden="true"><path d="m4 2 4 4-4 4"/></svg>';
  return box.firstChild!;
}

async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const panel_key = document.querySelector<HTMLMetaElement>('meta[name="office-panel-key"]')?.content;
  let result;
  try {
    result = await app.callServerTool({ name, arguments: { ...args, panel_key } });
  } catch (error) {
    // A panel inside a chat keeps the tools its conversation began with.
    if (/not found/i.test((error as Error).message)) throw new Error("该功能在新对话中生效");
    $("offline").hidden = false;
    throw new Error("无法连接办公室，请稍后重试");
  }
  $("offline").hidden = true;
  const first = result.content.find(item => item.type === "text");
  if (result.isError) throw new Error(first?.text ?? "操作失败");
  return result.structuredContent as T;
}

function run(action: () => unknown) {
  void Promise.resolve().then(action).catch((error: Error) => notice(error.message));
}

let noticeTimer: number;
function notice(text: string) {
  clearTimeout(noticeTimer);
  $("notice-text").textContent = text;
  $("notice").hidden = false;
  noticeTimer = window.setTimeout(() => { $("notice").hidden = true; }, 2500);
}

async function copy(text: string, done: string) {
  try {
    await navigator.clipboard.writeText(text);
    notice(done);
  } catch {
    notice("复制失败，剪贴板不可用");
  }
}

let popFor: HTMLElement | null = null;
function closeMenu(back = false) {
  if (!popFor) return;
  pop.hidden = true;
  popFor.setAttribute("aria-expanded", "false");
  if (back) popFor.focus();
  popFor = null;
}

function openMenu(anchor: HTMLElement, items: MenuItem[], note?: string) {
  closeMenu();
  pop.replaceChildren(...note ? [h("div", "pop-note", note)] : [], ...items.map((item, index) => {
    const node = btn("", `pop-item${item.danger ? " danger" : ""}`, () => { closeMenu(true); return item.run?.(); }, `menu-${anchor.id}-${index}`);
    node.append(h("span", "", item.label), item.sub ? h("span", "pop-sub", item.sub) : "");
    return node;
  }));
  // Measured where it has room, not where the last menu stood.
  pop.style.left = "8px";
  pop.hidden = false;
  popFor = anchor;
  anchor.setAttribute("aria-expanded", "true");
  const r = anchor.getBoundingClientRect(), w = pop.offsetWidth, tall = pop.offsetHeight;
  pop.style.left = `${Math.max(8, Math.min(r.left, innerWidth - w - 8))}px`;
  pop.style.top = `${Math.max(8, r.bottom + 6 + tall <= innerHeight - 8 ? r.bottom + 6 : r.top - tall - 6)}px`;
  pop.querySelector("button")?.focus();
}
document.addEventListener("pointerdown", event => {
  if (popFor && !pop.contains(event.target as Node) && !popFor.contains(event.target as Node)) closeMenu();
});
document.addEventListener("keydown", event => { if (event.key === "Escape") closeMenu(true); });

let composing = false;
document.addEventListener("compositionstart", () => { composing = true; });
document.addEventListener("compositionend", () => { setTimeout(() => { composing = false; }); });
function wire(node: HTMLTextAreaElement, ok: () => unknown) {
  node.addEventListener("input", () => {
    node.style.height = "auto";
    if (node.scrollHeight) node.style.height = `${node.scrollHeight}px`;
  });
  node.addEventListener("keydown", event => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || composing) return;
    event.preventDefault();
    run(ok);
  });
}

// The first page

let view: View | undefined, known = "";
/** What the user has picked but not sent yet: an option, or words of their own. */
const picks = new Map<string, number>(), words = new Map<string, string>();
const OWN = -1;
let asksShut = false, restOpen = false, askOpen: string | undefined;
/** The questions whose advice the user has asked for. */
const advised = new Set<string>();
/** The question beside the task on the page. */
let viewed: string | undefined, asked: string | undefined, besideShut = true;

const workMore = more.cloneNode(true) as HTMLButtonElement;
workMore.id = workMore.dataset.key = "work-more";
const work = workPanel($("work-page"), shell, { more: workMore, h, btn, call, notice, copy, openMenu, closeMenu, menuAnchor: () => popFor, wire, chevron,
  read: refresh, changed: render, home: render,
  viewing: task => { viewed = task; asked = undefined; besideShut = true; drawBeside(); } });
// The task keeps itself up to date; what it has to ask comes with the rest.
window.setInterval(() => { if (viewed && !document.hidden) void refresh().catch(() => {}); }, 2000);

/** The list of what was settled and written, where that component is on. */
const steward = stewardPanel($("steward"), { h, btn, chevron, call, keeping, openTask: id => work.show({ kind: "task", id }, true), leaveTask: () => { if (shell.hasAttribute("data-beside")) work.leave(); }, changed: () => drawTabs() });
const besides = () => view?.components.find(({ on, place }) => on && place === "tab");
/** A conversation that began before the component was switched on cannot ask it anything. */
const tabbed = () => !!besides() && steward.ready();
let tab: "office" | "steward" = "office", askedSteward = 0, askingSteward = false;

function drawTabs() {
  const part = besides(), shown = tabbed(), tabs = $("tabs");
  if (!shown) tab = "office";
  $("title").hidden = shown;
  tabs.hidden = !shown;
  shell.toggleAttribute("data-tabs", shown);
  shell.dataset.tab = tab;
  shell.toggleAttribute("data-reading", tab === "steward" && steward.reading());
  if (!part || !shown) return;
  const one = (id: typeof tab, name: string) => {
    const node = btn(name, "tab", () => { if (shell.hasAttribute("data-beside")) work.leave(); tab = id; drawTabs(); }, `tab-${id}`);
    node.setAttribute("role", "tab");
    node.setAttribute("aria-selected", String(tab === id));
    return node;
  };
  keeping(tabs, () => tabs.replaceChildren(one("office", "办公室"), one("steward", part.name)));
}

function loadSteward() {
  if (!besides()) {
    if (steward.ready()) {
      steward.forget();
      drawTabs();
    }
    return;
  }
  if (askingSteward || document.hidden || Date.now() - askedSteward < 3000) return;
  askingSteward = true;
  askedSteward = Date.now();
  void steward.load().catch(() => {}).finally(() => { askingSteward = false; });
}

/** A scrollbar shows while its part is being scrolled. */
const scrolling = new Map<Element, number>();
document.addEventListener("scroll", ({ target }) => {
  if (!(target instanceof Element)) return;
  target.toggleAttribute("data-scrolling", true);
  window.clearTimeout(scrolling.get(target));
  scrolling.set(target, window.setTimeout(() => { target.removeAttribute("data-scrolling"); scrolling.delete(target); }, 900));
}, { capture: true, passive: true });

let askedProviders = 0, shows = 0;
/** An answer that took longer than a newer one says nothing new. */
async function refresh() {
  const before = shows, next = await call<View>("ui_window");
  return shows === before ? show(next) : view!;
}
/** Takes in what the office said; the lists of work are drawn by their own panel. */
function show(next: View) {
  shows++;
  const { asks, library, components } = view = next, key = JSON.stringify([asks, library, components]);
  work.setLayout(next.layout);
  if (key !== known) {
    known = key;
    redraw();
    page?.();
  }
  loadSteward();
  // Their own page keeps itself up to date.
  if (!page && !document.hidden && hasProviders() && Date.now() - askedProviders > 10_000) {
    askedProviders = Date.now();
    void providers.load().catch(() => {});
  }
  return next;
}

/** Draws a part again without taking the user out of what is being typed. */
function keeping(part: HTMLElement, draw: () => void) {
  const active = document.activeElement as HTMLTextAreaElement | null;
  const focused = part.contains(active) ? active!.dataset.key : undefined, caret = focused && active!.selectionStart;
  draw();
  const node = focused && part.querySelector<HTMLTextAreaElement>(`[data-key="${CSS.escape(focused)}"]`);
  if (!node) return;
  node.focus({ preventScroll: true });
  if (typeof caret === "number" && node instanceof HTMLTextAreaElement) node.setSelectionRange(caret, caret);
}
const redraw = () => { render(); drawBeside(); };

/** The options of a question, and what the user does with them. */
function choices(ask: Ask, place: string, source?: Child, tool?: Child) {
  const pick = picks.get(ask.id), key = `${place}-${ask.id}`;
  const send = async () => {
    const answer = pick === OWN ? words.get(ask.id)?.trim() : ask.options[pick!].text;
    if (!answer) return;
    const { waiting, ...next } = await call<View & { waiting: boolean }>("ui_ask_answer", { ask_id: ask.id, answer });
    show(next);
    notice(waiting ? "已提交" : `已保存，请回到 ${hostName(ask.host)} 继续`);
  };
  const choose = (index: number) => {
    if (pick === index) picks.delete(ask.id);
    else picks.set(ask.id, index);
    askOpen = ask.id;
    redraw();
    if (index === OWN && pick !== OWN) document.querySelector<HTMLElement>(`[data-key="${key}-own"]`)?.focus();
  };
  let own: HTMLTextAreaElement | undefined;
  if (pick === OWN) {
    own = h("textarea", "field");
    own.rows = 1;
    own.placeholder = "输入决定";
    own.value = words.get(ask.id) ?? "";
    own.dataset.key = `${key}-own`;
    own.setAttribute("aria-label", "输入决定");
    own.addEventListener("input", () => words.set(ask.id, own!.value));
    wire(own, send);
  }
  const shown = advised.has(ask.id), advice = ask.advice && btn("主控建议", "text-btn ask-advise", () => {
    if (shown) advised.delete(ask.id);
    else advised.add(ask.id);
    askOpen = ask.id;
    redraw();
  }, `${key}-advice`);
  if (advice) {
    advice.append(chevron());
    advice.setAttribute("aria-expanded", String(shown));
  }
  return [ask.options.map(({ text, effect }, index) => {
    const option = btn("", `opt${pick === index ? " on" : ""}`, () => choose(index), `${key}-${index}`);
    option.setAttribute("aria-pressed", String(pick === index));
    option.append(h("span", "num", String(index + 1)), h("span", "opt-text", text, !!effect && h("span", "opt-hint", effect)));
    return option;
  }), own, source, h("div", "acts", advice, btn(pick === OWN ? "取消" : "自定义", "text-btn", () => choose(OWN), `${key}-write`), tool, h("span", "grow"),
    pick !== undefined && btn("确定", "text-btn primary", send, `${key}-ok`)),
    !!ask.advice && shown && h("p", "ask-advice", ask.recommended === null ? "" : `选 ${ask.recommended + 1}。`, ask.advice)];
}

/** The questions behind the one that is shown, in their order. */
function others(rest: Ask[], place: string, pick: (ask: Ask) => unknown) {
  if (!rest.length) return [];
  const more = btn(`还有 ${rest.length} 项`, "asks-more", () => { restOpen = !restOpen; redraw(); }, `${place}-more`);
  more.append(chevron());
  more.setAttribute("aria-expanded", String(restOpen));
  return [more, ...restOpen ? rest.map(ask => {
    const line = btn("", "ask-other", () => pick(ask), `${place}-other-${ask.id}`);
    line.append(h("span", "row-text", h("span", "row-title", ask.question), place === "ask" && h("span", "row-sub", ask.task ?? hostName(ask.host))));
    return line;
  }) : []];
}

/** Opens the task a question belongs to, at the words that led to it if they are known. */
async function toSource(ask: Ask) {
  if (ask.source) await work.jump(ask.task_id!, ask.source.item, ask.quote!);
  else await work.show({ kind: "task", id: ask.task_id! });
  asked = ask.id;
  drawBeside();
}

function sourceBox(ask: Ask) {
  if (!ask.quote && ask.task === null) return null;
  const text = h("span", "row-text", h("span", "ask-quote", ask.quote ?? "查看对话"), !!ask.source && h("span", "row-sub", ask.source.from));
  if (ask.task === null) return h("div", "ask-source", text);
  const box = btn("", "ask-source", () => toSource(ask), `ask-${ask.id}-source`);
  box.append(text, chevron());
  return box;
}

/** One question at a time, the most urgent first. */
function askNow(asks: Ask[]) {
  const ask = asks.find(({ id }) => id === askOpen) ?? asks[0];
  return [h("section", "card", h("div", "ask-q", ask.question), h("div", "row-sub", ask.task ?? hostName(ask.host)), choices(ask, "ask", sourceBox(ask))),
    ...others(asks.filter(other => other !== ask), "ask", next => { askOpen = next.id; restOpen = false; render(); })];
}

/** The questions of the task that is open: at its side if there is room, else below it. */
function drawBeside() {
  const asks = viewed ? view?.asks.filter(ask => ask.task_id === viewed) ?? [] : [];
  const box = work.beside;
  box.hidden = !asks.length;
  if (!asks.length) return box.replaceChildren();
  const ask = asks.find(({ id }) => id === asked) ?? asks[0];
  asked = ask.id;
  box.classList.toggle("shut", besideShut);
  // Beside the conversation it is always open; below it, it stays a line until it is wanted.
  const fold = btn("", "beside-fold", () => { besideShut = !besideShut; drawBeside(); }, "beside-fold");
  fold.append(h("span", "soft", `待决定 ${asks.length}`), h("span", "beside-peek", ask.question), chevron());
  fold.setAttribute("aria-expanded", String(!besideShut));
  keeping(box, () => box.replaceChildren(h("section", "card", fold, h("div", "beside-body", h("div", "ask-q", ask.question),
    choices(ask, "beside", null, !!ask.source && btn("原文", "text-btn", () => toSource(ask), "beside-source")))),
  h("div", "beside-body", others(asks.filter(other => other !== ask), "beside", next => { asked = next.id; restOpen = false; return next.source ? toSource(next) : drawBeside(); }))));
}

const canUse = ({ own, off, models }: View["library"]["makers"][number]) => !own && !off && models.length > 0;

function render() {
  if (!view) return;
  const { asks } = view;
  const running = work.running(), rest = work.sections();
  const label = (text: string, first: boolean) => h("h2", `section-label${first ? "" : " later"}`, text);
  const all = btn(`待决定 ${asks.length}`, "section-label asks-label", () => { asksShut = !asksShut; render(); }, "asks");
  all.setAttribute("aria-expanded", String(!asksShut));
  all.append(chevron());
  keeping(home, () => home.replaceChildren(
    ...asks.length ? [all, ...asksShut ? [] : askNow(asks)] : [],
    ...running.length ? [label(`进行中 ${running.length}`, !asks.length), ...running] : [],
    ...rest,
    ...!asks.length && !running.length && !rest.length ? [h("p", "quiet", "暂无任务")] : []));
  drawBar();
}

/** The line at the foot of the first page: the three makers, then the providers. */
function drawBar() {
  const { from, makers } = view!.library;
  bar.querySelector(".pool-bar-names")!.replaceChildren(...[
    ...from === "none" ? [] : makers.map(maker => ({ name: maker.name, ok: canUse(maker) })),
    ...hasProviders() ? providers.brief() : [],
  ].map(({ name, ok }) => h("span", "", h("i", `pool-dot ${ok ? "ok" : "none"}`), name)));
}

// Pages beside it

let page: (() => void) | undefined;
/** Opens a page over the first one. `draw` runs again whenever what it shows has changed. `to` is where its back button leads, if not to the first page. */
function openPage(name: string, from: HTMLElement, draw: (body: HTMLElement) => void, { to, aside }: { to?: () => void; aside?: Child } = {}) {
  if (shell.hasAttribute("data-beside") || !$("work-page").hidden) work.leave();
  const body = h("div", "col"), back = btn("‹", "bar-btn icon pool-back", () => {
    if (to) return to();
    page = undefined;
    side.hidden = true;
    delete shell.dataset.work;
    from.focus({ preventScroll: true });
  }, "side-back");
  back.setAttribute("aria-label", "返回");
  side.setAttribute("aria-label", name);
  side.replaceChildren(h("header", "bar", h("div", "col", back, h("h1", "bar-title", name), aside && [h("span", "spacer"), aside])), h("div", "scroll", body));
  page = () => keeping(body, () => draw(body));
  page();
  shell.dataset.work = "open";
  side.hidden = false;
  back.focus({ preventScroll: true });
}

const entry = (mark: Child, name: string, note: Child, ...aside: Child[]) =>
  h("div", "pool-entry", mark, h("span", "row-text", h("span", "row-title", name), h("span", "row-sub", note)), aside);

/** A switch that cannot be pressed again until its first press is through. */
function toggle(name: string, on: boolean, action: () => unknown, key: string) {
  const node = btn("", "pool-switch", async () => {
    node.disabled = true;
    try {
      await action();
    } finally {
      node.disabled = false;
    }
  }, key);
  node.setAttribute("role", "switch");
  node.setAttribute("aria-checked", String(on));
  node.setAttribute("aria-label", name);
  return node;
}

function link(text: string, url: string) {
  const node = h("a", "text-btn primary", text);
  node.href = url;
  node.target = "_blank";
  node.rel = "noopener";
  // Inside a chat a page cannot open another one by itself.
  node.onclick = event => {
    if (!app.getHostCapabilities()?.openLinks) return;
    event.preventDefault();
    run(() => app.openLink({ url }));
  };
  return node;
}

const providers = providerPanel({ h, btn, call, notice, openMenu, chevron, link, toggle, library: () => openLibrary(), redraw: () => { drawBar(); page?.(); },
  openPage: (name, draw, to) => openPage(name, bar, draw, { to }) });
const hasProviders = () => !!view?.components.some(({ id, on }) => id === "providers" && on);

function openLibrary() {
  const more = hasProviders();
  openPage("模型库", bar, body => {
    const { from, updated, makers } = view!.library, at = updated && !Number.isNaN(Date.parse(updated)) ? ` · ${when(updated)}` : "";
    body.replaceChildren(...from === "none" ? [h("p", "quiet", "未找到 multi-model 的模型清单")] : makers.map(one => {
      const { id, name, models, own, off } = one;
      const mark = h("span", "pool-logo", name[0]);
      mark.style.background = maker({ provider: id, model: "" }).tint;
      mark.style.color = "white";
      return entry(mark, makerName({ provider: id, model: "" }), [h("i", `pool-dot ${canUse(one) ? "ok" : "none"}`),
        own ? "仅在 Antigravity 内使用" : off ? "已关闭" : models.map(model => modelName({ provider: id, model })).join("、") || "暂无可用型号"],
      !own && (off || models.length > 0) && toggle(name, !off, async () => show(await call<View>("ui_maker_use", { id, on: off })), `maker-${id}`));
    }), ...more ? providers.section() : from === "none" ? [] : [h("p", "pool-hint", from === "skill" ? `与 multi-model 同步${at}` : `备份${at}`)]);
  }, { aside: more && providers.add() });
  if (more) run(providers.load);
}

const openComponents = () => openPage("组件", more, body => {
  body.replaceChildren(h("p", "pool-hint", "浏览器页面立即生效，AI 工具在新对话中生效。"), entry(null, "窗口", "任务、待决定、待看、模型库"), ...view!.components.map(({ id, name, about, on, error }) => {
    return entry(null, name, error ? `启动失败：${error}` : about, toggle(name, on, async () => {
      show(await call<View>("ui_component", { id, on: !on }));
      // In a browser, what stands on the page of a task is there at once. Tools are taken up when a conversation begins.
      notice(`${name}已${on ? "关闭" : "开启"}${app.getHostVersion()?.name !== "office-web" ? "，在新对话中生效" : ""}`);
    }, `component-${id}`));
  }));
});

bar.onclick = () => { if (view) run(openLibrary); };
const openMore = (anchor: HTMLElement) => popFor === anchor ? closeMenu(true) : openMenu(anchor, [
  ...tab === "steward" && steward.hasUnread() ? [{ label: "全部标为已看", run: steward.markAllSeen }] : [],
  { label: "协作要求", run: () => work.show({ kind: "note", id: "rules" }) },
  { label: "用户偏好", run: () => work.show({ kind: "note", id: "preferences" }) },
  { label: "组件", run: () => { if (view) openComponents(); } },
  ...view ? [
    { label: "懒加载", sub: `${view.lazy} 分钟`, run: () => openLazy(anchor) },
    { label: "任务排版", sub: view.layout === "summary" ? "精简摘要" : "分节目录", run: () => openLayout(anchor) },
  ] : [],
]);
more.onclick = () => openMore(more);
workMore.onclick = () => openMore(workMore);

const openLazy = (anchor: HTMLElement) => openMenu(anchor, [15, 30, 60].map(minutes => ({ label: `${minutes} 分钟`, sub: minutes === view!.lazy ? "✓" : "", run: async () => {
  show(await call<View>("ui_lazy", { minutes }));
  notice(`懒加载已设为 ${minutes} 分钟`);
} })), "超过此时间没有动静的任务，内容有变化或点开时才重新读取");

const openLayout = (anchor: HTMLElement) => openMenu(anchor, (["outline", "summary"] as const).map(layout => ({
  label: layout === "outline" ? "分节目录（方案 A）" : "精简摘要（方案 B）",
  sub: layout === view!.layout ? "✓" : "",
  run: async () => {
    const next = show(await call<View>("ui_layout", { layout }));
    notice(`任务排版已设为${next.layout === "summary" ? "精简摘要" : "分节目录"}`);
  },
})));

window.setInterval(() => {
  for (const node of document.querySelectorAll<HTMLElement>("[data-elapsed]")) node.textContent = spent(Date.now() - Date.parse(node.dataset.elapsed!));
}, 1000);

function hostStyles(ctx: ReturnType<App["getHostContext"]>) {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
}
app.onhostcontextchanged = hostStyles;

void app.connect().then(async () => {
  hostStyles(app.getHostContext());
  await work.load();
}).catch((error: Error) => { home.replaceChildren(h("p", "quiet", error.message)); });
