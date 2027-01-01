import { marked } from "marked";
import type { Inbox, Report } from "../server/inbox.js";
import { arranged, bare, hostName, label, makerName, resultText, sceneName, spent, stepNote, steps, stepTitle, type Step } from "../server/talk.js";
import type { TaskPlace } from "../server/component.js";
import type { RunView, Talk as TaskTalk, TaskRow, WorkItem } from "../server/work.js";
import { renderMarkdown } from "./markdown.js";
import { atEnd, extent, follow, following, goTo, readNote } from "./reading.js";
import type { Place } from "../server/progress.js";
import type { MenuItem } from "./menu.js";

type Child = Node | string | null | undefined | false | Child[];
type Talk = TaskTalk & { place?: TaskPlace };
type Reading = { /** The part that has been read, if the user left in the middle. */ read: number | null };
export type Lists = { reports: (Report & Reading)[]; tasks: (TaskRow & Reading)[] };
type Item = WorkItem;

interface Tools {
  h<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, ...children: Child[]): HTMLElementTagNameMap[K];
  btn(text: string, cls: string, action: () => unknown, key: string): HTMLButtonElement;
  call<T>(name: string, args?: Record<string, unknown>): Promise<T>;
  notice(text: string): void;
  copy(text: string, done: string): Promise<unknown>;
  openMenu(anchor: HTMLElement, items: MenuItem[]): void;
  closeMenu(back?: boolean): void;
  menuAnchor(): HTMLElement | null;
  wire(node: HTMLTextAreaElement, ok: () => unknown): void;
  chevron(): Node;
  /** Reads the lists; only needed where more is read along with them. */
  read?(): Promise<Lists>;
  /** The first page has something new to show. */
  changed(): void;
  /** Another task is on the page, or none. */
  viewing?(task: string | undefined): void;
  home(): void;
}

const doing: Record<string, string> = { plan: "出方案", implement: "编写", search: "检索" };
const tints: Record<string, string> = { Claude: "#c8683f", GPT: "#3b3b38", Gemini: "#1a7f6b",
  DeepSeek: "#3f63d6", "智谱 GLM": "#2b57d9", Kimi: "#4a4a46", MiniMax: "#d9453a", 千问: "#6a4de0", 硅基流动: "#7a4fc0", OpenRouter: "#5b6472", OpenCode: "#3b3b38" };
/** More than this is read in an editor. */
const DIFF_LINES = 400;
type Patch = { files: Map<string, { lines: string[]; plus: number; minus: number }>; large?: boolean };
/** The changes of each file in what git wrote. */
function split(patch: string): Patch["files"] {
  const files: Patch["files"] = new Map();
  for (const part of patch.split(/^(?=diff --git )/m).filter(Boolean)) {
    const all = part.replace(/\n$/, "").split("\n"), start = all.findIndex(line => line.startsWith("@@")), top = start < 0 ? all : all.slice(0, start);
    const named = (mark: string) => top.find(line => line.startsWith(mark))?.slice(mark.length).replace(/\t$/, "");
    const after = named("+++ b/"), before = named("--- a/"), name = after ?? before ?? /^diff --git a\/(.*) b\/\1$/.exec(top[0])?.[1] ?? top[0].slice(11);
    const lines = start < 0 ? [top.some(line => line.startsWith("Binary") || line.startsWith("GIT binary")) ? "二进制文件" : "内容未改动"] : all.slice(start);
    files.set(name, { lines, plus: lines.filter(line => line[0] === "+").length, minus: lines.filter(line => line[0] === "-").length });
  }
  return files;
}
const clock = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
const day = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric" });
export const when = (at: string) => {
  // A day alone would be taken for midnight in London.
  const only = /^\d{4}-\d{2}-\d{2}$/.test(at), date = new Date(only ? `${at}T00:00` : at);
  return (!only && date.toDateString() === new Date().toDateString() ? clock : day).format(date);
};
export const maker = (run: { provider: string; model: string }) => {
  const name = makerName(run);
  return { name, tint: tints[name] ?? "#5b6472" };
};

/** The work a skill hands out: lines for the first page, the conversation of one task, and the reader for reports. */
export function workPanel(page: HTMLElement, shell: HTMLElement, { h, btn, call, notice, copy, openMenu, closeMenu, menuAnchor, wire, chevron, read = () => call<Lists>("ui_inbox"), changed, viewing = () => {}, home }: Tools) {
  let lists: Lists = { reports: [], tasks: [] }, known = "", showSeen = false;
  let view: { kind: "task"; id: string } | { kind: "report"; id: string } | { kind: "note"; id: "rules" | "preferences" } | undefined;
  let talk: Talk | undefined, drawn = "", chosen: string | undefined, sending = false;
  /** The words the user was led to. */
  let led: { item: string; quote: string } | undefined;
  const open = new Set<string>(), drafts = new Map<string, { text: string; tool?: string; /** The one it is meant for, where a component offers the choice. */ to?: string }>();

  const title = h("h1", "bar-title"), sub = h("div", "work-sub"), feed = h("div", "col work-feed"), scroll = h("div", "scroll feed", feed);
  /** Room for what belongs to the task but is not part of it. */
  const beside = h("aside", "work-beside");
  beside.hidden = true;
  const back = btn("‹", "bar-btn icon pool-back", close, "work-back");
  back.setAttribute("aria-label", "返回");
  const input = h("textarea", "say-input"), toName = h("b", ""), to = btn("", "to-btn", pickTarget, "work-to"), send = btn("↑", "send-btn", say, "work-send");
  to.id = "work-to";
  to.append("发给 ", toName, " ", chevron());
  input.rows = 1;
  input.placeholder = "输入消息…";
  input.dataset.key = "work-input";
  input.setAttribute("aria-label", "输入消息");
  send.setAttribute("aria-label", "发送");
  input.addEventListener("input", () => { 
    if (view?.kind === "task" && !input.value) drafts.delete(view.id);
    else if (view?.kind === "task") drafts.set(view.id, { tool: talk?.place?.say?.tool, to: seat()?.id, ...drafts.get(view.id), text: input.value });
    foots();
  });
  wire(input, say);
  const foot = h("div", "say work-foot", h("div", "col"));
  const box = h("div", "say-box", to, input, send);
  const act = btn("", "bar-btn work-act", async () => {
    const { tool } = talk!.place!.action!;
    chosen = undefined;
    draw(await call<Talk>(tool, { task_id: talk!.id }), true);
  }, "work-act");
  page.replaceChildren(h("header", "bar", h("div", "col", back, title, sub, act)), scroll, beside, foot);

  const time = (start: string) => {
    const node = h("span", "", spent(Date.now() - Date.parse(start)));
    node.dataset.elapsed = start;
    return node;
  };
  const markdown = (text: string) => h("div", "prose", renderMarkdown(marked.lexer(text), h));

  // The first page

  /** How many of the seen ones stay in sight while the rest are folded away. */
  const SEEN_SHOWN = 2;

  const unread = () => [
    ...lists.tasks.filter(task => !task.seen && (task.state === "finished" || task.state === "quiet")).map(task => ({ at: task.at, node: () => taskRow(task) })),
    ...lists.reports.filter(report => !report.seen).map(report => ({ at: report.at, node: () => reportRow(report) })),
  ].sort((a, b) => b.at.localeCompare(a.at));

  function row(key: string, dot: string, name: string, lead: string, meta: Child, action: () => unknown) {
    const node = btn("", "row work-row", action, key);
    node.append(h("i", `dot ${dot}`), h("span", "row-text", h("span", "row-title", name), !!lead && h("span", "row-lead", lead), h("span", "row-sub", meta)));
    return node;
  }

  function taskRow(task: Lists["tasks"][number]) {
    const busy = task.state === "running" || task.state === "waiting";
    const working = task.working.map(run => `${maker(run).name} ${run.answered ? "回复" : doing[run.scene ?? ""] ?? sceneName(run.scene)}中`).join("、");
    return row(`work-${task.id}`, task.state === "running" ? "live" : busy ? "ring" : task.seen ? "ring" : "new", task.title,
      busy ? task.stages.map(sceneName).join(" → ") : task.lead,
      busy ? [hostName(task.host), " · ", working || `等待 ${hostName(task.host)}`, " · ", time(task.started)]
        : `${hostName(task.host)} · ${task.models} 个模型 · ${task.state === "quiet" ? "无结论 · " : ""}${task.read === null ? "" : `${readNote(task.read)} · `}${when(task.at)}`, () => show({ kind: "task", id: task.id }));
  }

  const reportRow = (report: Lists["reports"][number]) => row(`report-${report.id}`, report.seen ? "ring" : "new", report.title, report.lead,
    `${report.source ?? "报告"} · ${report.read === null ? "" : `${readNote(report.read)} · `}${when(report.at)}`, () => show({ kind: "report", id: report.id }));

  /** What the first page shows between the questions and the model library. */
  function sections() {
    const waiting = unread();
    const seen = [
      ...lists.tasks.filter(task => task.seen && (task.state === "finished" || task.state === "quiet")).map(task => ({ at: task.at, node: () => taskRow(task) })),
      ...lists.reports.filter(report => report.seen).map(report => ({ at: report.at, node: () => reportRow(report) })),
    ].sort((a, b) => b.at.localeCompare(a.at));
    const rows: HTMLElement[] = [];
    if (waiting.length) {
      rows.push(h("div", "section-label later work-label", h("h2", "", `待看 ${waiting.length}`),
        btn("全部标为已看", "text-btn", async () => take(await call<Lists>("ui_report_seen", { seen: true })), "work-all")), ...waiting.map(item => item.node()));
    }
    if (seen.length) {
      const name = `已看 ${seen.length}`, toggle = btn(name, "nav-line", () => { showSeen = !showSeen; changed(); }, "work-seen");
      toggle.setAttribute("aria-expanded", String(showSeen));
      toggle.append(chevron());
      rows.push(seen.length > SEEN_SHOWN ? toggle : h("h2", "section-label later", name), ...seen.slice(0, showSeen ? 50 : SEEN_SHOWN).map(item => item.node()));
    }
    return rows;
  }
  const running = () => lists.tasks.filter(task => task.state === "running" || task.state === "waiting").map(taskRow);

  function take(next: Lists) {
    lists = next;
    const key = JSON.stringify(next);
    if (key === known) return;
    known = key;
    changed();
  }
  const load = async () => take(await read());

  // A task as a conversation

  const runOf = (id: string) => talk!.runs.find(run => run.id === id)!;
  /** Who gets the message unless the user picks someone: the one answering now, or else the last one that did. */
  const target = () => {
    const able = talk?.runs.filter(run => run.can_reply) ?? [];
    return able.find(run => run.id === chosen) ?? [...able].reverse().find(run => run.status === "running") ??
      [...able].sort((a, b) => (Date.parse(a.ended ?? "") || 0) - (Date.parse(b.ended ?? "") || 0)).at(-1);
  };

  /** Written for other readers than the ones the box would send it to now, so the user has to choose them anew. */
  const astray = () => {
    const draft = talk && drafts.get(talk.id), say = talk?.place?.say;
    return !!draft && (draft.tool !== say?.tool || !!say && !say.to.some(({ id }) => id === draft.to));
  };
  const ready = () => { send.disabled = !input.value.trim() || sending || !!talk?.place?.say?.waits || astray(); };
  function choose(id: string) {
    chosen = id;
    const draft = talk && drafts.get(talk.id);
    if (draft) Object.assign(draft, { tool: talk!.place?.say?.tool, to: seat()?.id });
    foots();
    input.focus();
  }
  /** Whom a component lets the user write to, if it has taken over the message box. */
  const seat = () => {
    const seats = talk?.place?.say?.to;
    const wanted = chosen ?? drafts.get(talk?.id ?? "")?.to;
    return seats?.find(({ id }) => id === wanted) ?? seats?.[0];
  };

  function pickTarget() {
    if (menuAnchor() === to) return closeMenu(true);
    const picked = seat();
    if (picked) return openMenu(to, talk!.place!.say!.to.map(({ id, label, note }) => ({ label, sub: [note, id === picked.id && "✓"].filter(Boolean).join(" · "),
      run: () => choose(id) })));
    const current = target();
    openMenu(to, (talk?.runs ?? []).filter(run => run.can_reply).reverse().map(run => ({ label: label(run),
      sub: [sceneName(run.scene), run.status === "running" && "回答中", run.id === current?.id && "✓"].filter(Boolean).join(" · "),
      run: () => choose(run.id) })));
  }

  async function say() {
    const run = target(), text = input.value.trim(), place = talk?.place?.say, to = seat();
    if (!run || !text || sending || place?.waits || astray() || view?.kind !== "task") return;
    const { id } = view;
    sending = send.disabled = true;
    try {
      const next = place && to ? await call<Talk>(place.tool, { task_id: id, to: to.id, text }) : await call<Talk>("ui_work_say", { run_id: run.id, text });
      input.value = "";
      drafts.delete(id);
      input.dispatchEvent(new Event("input"));
      if (view?.kind === "task" && view.id === id) draw(next, true);
    } finally {
      sending = false;
      ready();
    }
  }

  /** Long text stays folded until asked for. Short text has nothing to unfold, which only shows once it is laid out. */
  function folded(id: string, text: string, lines: number, toggles: Child[] = [], note: Child = null) {
    const expanded = open.has(id);
    const body = markdown(text);
    if (!expanded) body.classList.add("work-text");
    if (!expanded) body.style.setProperty("-webkit-line-clamp", String(lines));
    const toggle = btn(expanded ? "收起" : "展开全文", "text-btn primary", () => {
      if (expanded) open.delete(id);
      else open.add(id);
      paint();
    }, `fold-${id}`);
    toggle.setAttribute("aria-expanded", String(expanded));
    if (!expanded) toggle.dataset.fold = "";
    return [body, h("div", "work-foot-line", h("span", "soft", note), h("span", "spacer"), ...toggles, toggle)];
  }

  function speech(item: { id: string }, who: string, tint: string, aside: Child, at: Child, ...children: Child[]) {
    const mark = h("span", "work-mark", [...who][0]);
    mark.style.background = tint;
    mark.style.color = "white";
    const node = h("article", "work-msg", h("div", "msg-head", h("div", "msg-who", mark, h("b", "", who), h("span", "soft", aside)), h("span", "msg-side", at)), h("div", "", children));
    node.dataset.anchor = item.id;
    return node;
  }

  const access = (run: RunView) => h("span", run.writable ? "work-write" : "", !run.writable ? "只读" : run.paths?.length ? `可改 ${run.paths.join("、")}` : "可改文件");
  const cost = (run: RunView) => run.cost ? ` · ¥${run.cost < 0.01 ? "0.01" : run.cost.toFixed(2)}` : "";
  const flip = (key: string) => {
    if (!open.delete(key)) open.add(key);
    paint();
  };
  /** What a run has changed in its copy of the project, read when it is asked for. */
  const patches = new Map<string, Patch>();
  async function readPatch(run: RunView) {
    const { patch, large } = await call<{ patch: string; large?: boolean }>("ui_provider_patch", { run_id: run.id });
    patches.set(run.id, { files: split(patch), large });
    paint();
  }
  function changes(run: RunView): Child {
    if (!run.changed.length) return null;
    const key = `files-${run.id}`;
    const toggle = btn(open.has(key) ? "收起改动" : `改动 ${run.changed.length}`, "text-btn primary", () => {
      flip(key);
      if (run.by && open.has(key)) return readPatch(run);
    }, key);
    toggle.setAttribute("aria-expanded", String(open.has(key)));
    return toggle;
  }
  function files(run: RunView): Child {
    if (!open.has(`files-${run.id}`)) return null;
    const patch = patches.get(run.id);
    if (!patch?.files.size) return h("ul", "work-files", run.changed.map((file, i) => h("li", "", btn(file, "file", () => copy(file, "已复制路径"), `file-${run.id}-${i}`))));
    return h("div", "diffs", [...patch.files].map(([file, { lines, plus, minus }]) => {
      const key = `diff-${run.id}-${file}`, head = btn("", "diff-head", () => flip(key), key);
      head.append(h("span", "diff-name", file), plus > 0 && h("span", "diff-plus", `+${plus}`) || "", minus > 0 && h("span", "diff-minus", `−${minus}`) || "");
      head.setAttribute("aria-expanded", String(open.has(key)));
      return [head, open.has(key) && h("pre", "diff", lines.slice(0, DIFF_LINES).map(line =>
        h("span", line[0] === "+" ? "diff-add" : line[0] === "-" ? "diff-del" : line.startsWith("@@") ? "soft" : "", line || " ")),
        lines.length > DIFF_LINES && h("span", "soft", `还有 ${lines.length - DIFF_LINES} 行`))];
    }));
  }

  function stepNode(step: Step, nodes: HTMLElement[]) {
    const shut = open.has(`shut-${step.key}`), head = btn("", "work-step", () => {
      if (shut) open.delete(`shut-${step.key}`);
      else open.add(`shut-${step.key}`);
      paint();
    }, `step-${step.key}`);
    const mark = h("span", "work-mark", step.kind === "round" ? String(step.number) : step.kind === "result" ? "✓" : "↳");
    if (step.title) mark.textContent = [...step.title].at(-1)!;
    mark.style.background = step.kind === "result" ? "#3a8a5f" : step.kind === "round" || step.title ? "#5c6f94" : "#98a2b3";
    mark.style.color = "white";
    head.append(mark,
      h("b", "", stepTitle(step)),
      h("span", "soft", step.kind === "result" ? `${hostName(talk!.host)} · ${when(step.items[0].at)}` : stepNote(step)),
      h("span", "spacer"), chevron());
    head.setAttribute("aria-expanded", String(!shut));
    const node = h("section", `work-round is-${step.kind}`, head, !shut && h("div", "work-round-body", nodes));
    if (step.kind === "result") node.dataset.step = "result";
    return node;
  }

  /** What the model was told along with the user's words. */
  function brought(item: Extract<Item, { kind: "reply" }>): [Child, Child] {
    const list = item.aside?.brought ?? [], key = `brought-${item.id}`;
    if (!list.length) return [null, null];
    const toggle = btn(open.has(key) ? "收起带入内容" : `带入 ${list.length} 条`, "text-btn primary", () => {
      if (open.has(key)) open.delete(key);
      else open.add(key);
      paint();
    }, key);
    toggle.setAttribute("aria-expanded", String(open.has(key)));
    return [toggle, open.has(key) && h("div", "work-brought", "发送前带入的内容", h("ul", "", list.map(text => h("li", "", text))))];
  }

  function bubble(item: Item, to?: RunView[]): HTMLElement {
    const host = hostName(talk!.host), // A tool may give its full name, such as "codex-mcp-client".
      hostRun = { provider: (/^(claude|codex|gemini|antigravity)/i.exec(talk!.host ?? "")?.[1] ?? talk!.host ?? "").toLowerCase().replace("antigravity", "gemini"), model: "" }, hostMaker = talk!.host ? maker(hostRun) : { name: "主控", tint: "#5b6472" };
    if (item.kind === "result") {
      // The step is already called that.
      const node = h("article", "work-result", markdown(resultText(item.text)));
      node.dataset.anchor = item.id;
      return node;
    }
    const run = runOf(item.run), { tint } = maker(run), who = label(run);
    switch (item.kind) {
      case "task": {
        const whole = `${item.id}-whole`, text = open.has(whole) && item.full ? item.full : item.text;
        const node = h("article", "work-task", h("div", "msg-head", h("span", "soft", `${hostMaker.name || host} 发给 ${(to ?? [run]).map(label).join("、")}`), h("span", "msg-side", when(item.at))),
          folded(item.id, text || "未记录任务内容", 3, item.full && open.has(item.id) ? [btn(open.has(whole) ? "只看任务" : "完整提示词", "text-btn", () => {
            if (open.has(whole)) open.delete(whole);
            else open.add(whole);
            paint();
          }, whole)] : []));
        node.dataset.anchor = item.id;
        return node;
      }
      case "running":
        return speech(item, who, tint, run.reason, time(run.started),
          h("p", "soft", `正在${doing[run.scene ?? ""] ?? sceneName(run.scene) ?? ""}${run.changed.length ? `，已改动 ${run.changed.length} 个文件` : "…"}`),
          h("div", "work-foot-line", access(run), h("span", "spacer"), changes(run),
            btn("停止", "text-btn danger", async () => { draw(await call<Talk>("ui_work_stop", { run_id: run.id })); notice("正在停止"); }, `stop-${run.id}`)), files(run));
      case "answer": {
        const note: Child = [access(run), run.ended && ` · ${spent(Date.parse(run.ended) - Date.parse(run.started))}`, cost(run)];
        const halted = run.status === "failed" ? run.error || "回答失败" : run.status === "stopped" ? "已停止" : "";
        if (!item.text) {
          // Nothing the model said, so it does not look as if it had.
          const line = h("div", "work-event", h("p", "", `${who} · ${halted || "没有回答"}`), run.changed.length > 0 && h("div", "work-foot-line", changes(run)), files(run));
          line.dataset.anchor = item.id;
          return line;
        }
        return speech(item, who, tint, run.reason, when(item.at), !!halted && h("p", "work-halt", halted), folded(item.id, item.text, 6, [changes(run)], note), files(run));
      }
      case "user": {
        const waits = item.state === "queued" && run.status === "running";
        const note = waits ? `排队中 · ${maker(run).name} 答完后发送` : item.state === "queued" || item.state === "sending" && run.status === "running" && !run.answered ? "正在发送"
          : item.state === "failed" ? `发送失败${item.error ? `：${item.error}` : ""}` : `${when(item.at)} · 发给 ${item.aside?.to ?? who}`;
        const node = h("article", `work-mine${waits ? " waits" : ""}`, h("p", "", item.text), h("div", "work-foot-line", h("span", "soft", note), h("span", "spacer"),
          waits && btn("撤回", "text-btn primary", async () => {
            const { text, task } = await call<{ text: string; task: Talk }>("ui_work_withdraw", { run_id: run.id, message_id: item.id });
            input.value = [text, input.value].filter(Boolean).join("\n");
            input.dispatchEvent(new Event("input"));
            draw(task);
            input.focus();
          }, `back-${item.id}`),
          item.state === "failed" && resend(item)));
        node.dataset.anchor = item.id;
        return node;
      }
      case "reply": {
        const [toggle, told] = brought(item);
        return speech(item, who, tint, null, when(item.at), !!item.error && h("p", "work-halt", item.error),
          folded(item.id, item.text, 6, [toggle], `回复你${item.seconds === null ? "" : ` · ${spent(item.seconds * 1000)}`}`), told);
      }
    }
  }

  /** A model that was to answer the message above, but never got it. */
  function missed(item: Extract<Item, { kind: "user" }>) {
    const line = h("div", "work-event", h("p", "", `${label(runOf(item.run))} · 未发送：${item.error ?? "发送失败"}`), h("div", "work-foot-line", resend(item)));
    line.dataset.anchor = item.id;
    return line;
  }

  function resend(item: Extract<Item, { kind: "user" }>) {
    const place = talk!.place?.say;
    // Only the component that sent it can send it again.
    const { aside } = item, later = talk!.items.slice(talk!.items.findIndex(({ id }) => id === item.id) + 1);
    if (aside && (!place || place.waits || !place.to.some(({ id }) => id === item.run) ||
      later.some(other => other.kind === "user" && other.run === item.run && other.aside?.group === aside.group))) return null;
    return btn("重新发送", "text-btn primary", async () => draw(item.aside ? await call<Talk>(place!.tool, { task_id: talk!.id, to: item.run, text: item.text, again: item.id })
      : await call<Talk>("ui_work_say", { run_id: item.run, text: item.text }), true), `again-${item.id}`);
  }

  const gap = () => scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight;

  function toResult() {
    open.delete("shut-result");
    paint();
    const result = feed.querySelector<HTMLElement>('[data-step="result"]');
    if (result) scroll.scrollTop += result.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
  }

  function foots() {
    const run = target();
    toName.textContent = astray() ? "请选择" : seat()?.label ?? (run ? label(run) : "");
    box.hidden = !run;
    act.textContent = talk?.place?.action?.label ?? "";
    act.hidden = !talk?.place?.action;
    ready();
  }

  /** Redraws the conversation without moving what the user is reading. */
  function paint(toEnd = false, left?: Place) {
    if (!talk || view?.kind !== "task") return;
    const entering = drawn !== talk.id, stick = toEnd || !entering && gap() < 40;
    drawn = talk.id;
    const edge = scroll.getBoundingClientRect().top;
    const anchor = [...feed.querySelectorAll<HTMLElement>("[data-anchor]")].find(node => node.getBoundingClientRect().bottom > edge);
    const offset = anchor ? anchor.getBoundingClientRect().top : 0;
    const active = document.activeElement, focused = feed.contains(active) ? (active as HTMLElement).dataset.key : undefined;
    title.textContent = talk.title;
    const working = talk.working.map(run => `${maker(run).name} ${run.answered ? "回复" : doing[run.scene ?? ""] ?? sceneName(run.scene)}中`).join("、");
    const standing = working || (talk.state === "waiting" ? "等待主控" : "已结束");
    // A component has more to say than fits beside the title.
    if (talk.place?.note) scroll.before(sub);
    else title.after(sub);
    sub.replaceChildren(h("span", "work-state", talk.place?.note ?? standing), ...talk.items.some(item => item.kind === "result") ? [btn("查看结论", "text-btn primary", toResult, "work-to-result")] : []);
    sub.hidden = false;
    const answering = talk.items.filter((item): item is Extract<Item, { kind: "user" }> => item.kind === "user" &&
      (item.state === "sending" ? runOf(item.run).status !== "running" || !!runOf(item.run).answered : item.state === "queued" && runOf(item.run).status !== "running"));
    feed.replaceChildren(...steps(talk).map(step => stepNode(step, arranged(step).flatMap(({ item, to, again }) => {
      const nodes = again && item.kind === "user" ? item.state === "failed" && !talk!.items.some(({ id }) => id === `${item.id}-reply`) ? [missed(item)] : [] : [bubble(item, to)];
      if (!answering.some(({ id }) => id === item.id)) return nodes;
      const run = runOf((item as Extract<Item, { run: string }>).run);
      const { stop } = talk!.place ?? {};
      return [...nodes, speech({ id: `${item.id}-answering` }, label(run), maker(run).tint, null, null, h("p", "soft", "正在回答你…"),
        stop && h("div", "work-foot-line", h("span", "spacer"), btn("停止", "text-btn danger", async () => { draw(await call<Talk>(stop.tool, { task_id: talk!.id })); notice("正在停止"); }, `stop-${item.id}`)))];
    }))));
    for (const toggle of feed.querySelectorAll<HTMLElement>("[data-fold]")) {
      const body = toggle.closest("article")!.querySelector(".work-text")!;
      toggle.hidden = body.scrollHeight <= body.clientHeight + 1 && !talk.items.some(item => item.kind === "task" && item.full && toggle.dataset.key === `fold-${item.id}`);
    }
    highlight();
    foots();
    if (focused) feed.querySelector<HTMLElement>(`[data-key="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
    if (entering) {
      // Work that is over reads from its beginning; work in progress, from what is happening now.
      const item = over() && left && feed.querySelector<HTMLElement>(`[data-anchor="${CSS.escape(left.item)}"]`);
      scroll.scrollTop = over() ? 0 : scroll.scrollHeight;
      if (item) {
        const box = item.getBoundingClientRect();
        scroll.scrollTop += box.top + left.into * box.height - scroll.getBoundingClientRect().top;
      }
    } else if (stick) {
      scroll.scrollTop = scroll.scrollHeight;
    } else if (anchor) {
      const same = feed.querySelector<HTMLElement>(`[data-anchor="${CSS.escape(anchor.dataset.anchor!)}"]`);
      if (same) scroll.scrollTop += same.getBoundingClientRect().top - offset;
    }
    if (checked !== talk.at) {
      checked = talk.at;
      place.settle();
    }
  }

  /** Marks the quote wherever the page has broken it up, and returns its first piece. */
  function highlight() {
    const node = led && feed.querySelector(`[data-anchor="${CSS.escape(led.item)}"]`);
    if (!node) return;
    const at: { text: Text; offset: number }[] = [], walk = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    let all = "";
    while (walk.nextNode()) {
      const text = walk.currentNode as Text;
      if (!text.parentElement!.closest(".work-text, .prose")) continue;
      for (let offset = 0; offset < text.data.length; offset++) {
        if (!bare(text.data[offset])) continue;
        all += text.data[offset];
        at.push({ text, offset });
      }
    }
    const wanted = bare(led!.quote), from = all.indexOf(wanted);
    if (from < 0) return;
    const pieces = new Map<Text, [number, number]>();
    for (const { text, offset } of at.slice(from, from + wanted.length)) pieces.set(text, [pieces.get(text)?.[0] ?? offset, offset + 1]);
    return [...pieces].map(([text, [start, end]]) => {
      const range = document.createRange(), mark = h("mark", "");
      range.setStart(text, start);
      range.setEnd(text, end);
      range.surroundContents(mark);
      return mark;
    })[0];
  }

  /** Shows a task at the words that led to a question. */
  async function jump(task: string, item: string, quote: string) {
    if (view?.kind !== "task" || view.id !== task) await show({ kind: "task", id: task });
    if (!talk || view?.kind !== "task" || view.id !== task) return;
    led = { item, quote };
    for (const step of steps(talk)) if (step.items.some(({ id }) => id === item)) open.delete(`shut-${step.key}`);
    open.add(item);
    paint();
    const target = feed.querySelector(`[data-anchor="${CSS.escape(item)}"] mark`) ?? feed.querySelector(`[data-anchor="${CSS.escape(item)}"]`);
    if (target) scroll.scrollTop += target.getBoundingClientRect().top - scroll.getBoundingClientRect().top - scroll.clientHeight / 3;
  }

  let shown = "";
  function draw(next: Talk, toEnd = false, left?: Place) {
    if (view?.kind !== "task" || view.id !== next.id) return;
    const key = JSON.stringify(next);
    if (key === shown && !toEnd) return;
    // A menu hangs on its button, and selected text would be lost.
    if (!toEnd && (menuAnchor() && page.contains(menuAnchor()) || !getSelection()!.isCollapsed && feed.contains(getSelection()!.anchorNode))) return;
    shown = key;
    talk = next;
    paint(toEnd, left);
  }

  // How far the user has read

  const over = () => talk?.state === "finished" || talk?.state === "quiet";
  /** What came of a task can be read here too. */
  function resultRead() {
    const result = feed.querySelector<HTMLElement>('[data-step="result"] .work-result');
    return !!result && result.getBoundingClientRect().bottom <= scroll.getBoundingClientRect().bottom + 4;
  }
  function here(): Place | undefined {
    const top = scroll.getBoundingClientRect().top, item = [...feed.querySelectorAll<HTMLElement>("[data-anchor]")].find(node => node.getBoundingClientRect().bottom > top);
    if (!item) return;
    const box = item.getBoundingClientRect();
    return { item: item.dataset.anchor!, into: (top - box.top) / box.height, open: [...open].slice(0, 200) };
  }
  const report = () => view?.kind === "report" ? lists.reports.find(({ id }) => id === view!.id) : undefined;
  const place = follow(scroll, () => {
    if (view?.kind === "task") return talk && over() ? { id: `process:${talk.id}`, version: talk.at, at: extent(scroll), done: atEnd(scroll) || resultRead(), place: here() } : undefined;
    return view?.kind === "report" && version ? { id: `report:${view.id}`, version, at: extent(scroll), done: atEnd(scroll) } : undefined;
  }, async position => {
    await call("ui_reading", position);
    if (view?.kind === "report") await load().then(reportFoot);
  });
  /** What the report on the screen was when it was read. */
  let version = "", checked = "";

  function reportFoot() {
    const now = report();
    if (!now || view?.kind !== "report") return;
    const next = following(lists.reports, now.id);
    const mark = async (seen: boolean) => {
      place.forget();
      take(await call<Lists>("ui_report_seen", { id: now.id, seen }));
      if (seen) reportFoot();
      else close();
    };
    foot.firstElementChild!.replaceChildren(h("div", "acts", !!next && btn("下一份", "pool-btn", () => show({ kind: "report", id: next.id }), "report-next"),
      now.seen ? btn("标为未看", "pool-btn plain", () => mark(false), "report-unseen") : btn("标为已看", "pool-btn plain", () => mark(true), "report-seen")));
  }

  // Opening and closing

  /** `besides` leaves the first page in sight, where there is room for both. */
  async function show(next: NonNullable<typeof view>, besides = false) {
    place.flush();
    view = next;
    version = checked = "";
    led = undefined;
    viewing(undefined);
    shown = drawn = "";
    chosen = undefined;
    open.clear();
    sub.hidden = act.hidden = true;
    feed.replaceChildren();
    const footer = foot.firstElementChild!;
    if (next.kind === "task") {
      const { left: place, ...found } = await call<Talk & { left?: Place | null }>("ui_work", { task_id: next.id, opened: true });
      if (view !== next) return;
      reveal(besides);
      input.value = drafts.get(next.id)?.text ?? "";
      footer.replaceChildren(box);
      viewing(next.id);
      for (const key of place?.open ?? []) open.add(key);
      draw(found, false, place ?? undefined);
      return;
    }
    if (next.kind === "note") {
      const { text, path } = await call<{ text: string; path: string }>("ui_note", { kind: next.id });
      if (view !== next) return;
      title.textContent = next.id === "rules" ? "协作要求" : "用户偏好";
      feed.replaceChildren(text ? markdown(text) : h("p", "quiet", "暂无内容"));
      footer.replaceChildren(h("div", "acts", btn("复制文件路径", "pool-btn plain", () => copy(path, "已复制路径"), "note-path")));
    } else {
      const report = await call<ReturnType<Inbox["read"]> & { left: number | null }>("ui_report", { id: next.id });
      if (view !== next) return;
      title.textContent = lists.reports.find(({ id }) => id === next.id)?.title ?? report.title ?? "报告";
      feed.replaceChildren(h("p", "soft work-when", `${report.source ?? "报告"} · ${when(report.at)}`), markdown(report.text));
      await load();
      version = report.at;
      reportFoot();
      reveal();
      goTo(scroll, report.left);
      place.settle();
      return;
    }
    reveal();
    scroll.scrollTop = 0;
  }

  function reveal(besides = false) {
    closeMenu();
    shell.toggleAttribute("data-beside", besides);
    page.hidden = false;
    shell.dataset.work = "open";
    back.focus({ preventScroll: true });
  }

  function close() {
    leave();
    home();
    void load().catch(() => {});
    document.querySelector<HTMLElement>(`[data-key="work-${CSS.escape(left ?? "")}"], [data-key="report-${CSS.escape(left ?? "")}"]`)?.focus({ preventScroll: true });
  }

  let left: string | undefined;
  /** Takes the page away, for whatever comes in its place. */
  function leave() {
    place.flush();
    closeMenu();
    left = view?.id;
    view = talk = undefined;
    viewing(undefined);
    page.hidden = true;
    delete shell.dataset.work;
    shell.removeAttribute("data-beside");
  }

  let busy = false;
  window.setInterval(() => {
    if (busy || document.hidden) return;
    busy = true;
    const task = view?.kind === "task" ? view.id : undefined;
    // A lost connection is already told at the top of the page.
    Promise.resolve(task ? call<Talk>("ui_work", { task_id: task }).then(next => draw(next)) : page.hidden ? load() : undefined).catch(() => {}).finally(() => { busy = false; });
  }, 1500);

  return { sections, running, load, show, leave, jump, beside };
}
