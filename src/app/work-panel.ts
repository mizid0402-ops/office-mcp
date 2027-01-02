import { marked, type Token } from "marked";
import type { Inbox, Report } from "../server/inbox.js";
import { arranged, bare, guideTitle, hostName, label, makerName, resultText, sceneName, spent, stepNote, steps, stepTitle, type Step } from "../server/talk.js";
import type { TaskPlace } from "../server/component.js";
import type { Layout, RunView, Talk as TaskTalk, TaskRow, WorkItem } from "../server/work.js";
import type { SeatState, SeatView, WorkshopView } from "../server/workshop.js";
import { hasContent, opening, outline, renderMarkdown, summaryHint, type Outline } from "./markdown.js";
import { atEnd, endShown, extent, follow, following, goTo, readNote } from "./reading.js";
import type { Place } from "../server/progress.js";
import type { MenuItem } from "./menu.js";

type Child = Node | string | null | undefined | false | Child[];
type Talk = TaskTalk & { place?: TaskPlace };
type Reading = { /** The part that has been read, if the user left in the middle. */ read: number | null };
export type Lists = { reports: (Report & Reading)[]; tasks: (TaskRow & Reading)[] };
type Item = WorkItem;

interface Tools {
  more: HTMLButtonElement;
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

const doing: Record<string, string> = { plan: "出方案", implement: "编写", search: "检索", handoff: "接手开工" };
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
export function workPanel(page: HTMLElement, shell: HTMLElement, { more, h, btn, call, notice, copy, openMenu, closeMenu, menuAnchor, wire, chevron, read = () => call<Lists>("ui_inbox"), changed, viewing = () => {}, home }: Tools) {
  let lists: Lists = { reports: [], tasks: [] }, known = "", showSeen = false;
  let view: { kind: "task"; id: string } | { kind: "report"; id: string } | { kind: "note"; id: "rules" | "preferences" } | undefined;
  let talk: Talk | undefined, drawn = "", chosen: string | undefined, sending = false;
  let layout: Layout = "outline";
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
  /** How a question to all goes on. Begins with the user's settings, and stays as chosen while the task is open. */
  let ways: { rounds: number; hands_on: boolean; stop_on_consensus: boolean } | undefined;
  const range = h("input", "ways-range"), most = h("span", "ways-most"), hands = h("input", ""), agree = h("input", "");
  range.type = "range";
  range.step = "1";
  range.dataset.key = "ways-rounds";
  range.setAttribute("aria-label", "最多几轮");
  hands.type = agree.type = "checkbox";
  hands.dataset.key = "ways-hands";
  agree.dataset.key = "ways-agree";
  const chooseWays = () => {
    ways = { rounds: Number(range.value), hands_on: hands.checked, stop_on_consensus: agree.checked };
    foots();
  };
  for (const control of [range, hands, agree]) control.addEventListener("input", chooseWays);
  /** Seats that a question to all leaves out, as long as the task is open. */
  const excluded = new Set<string>(), seatsBtn = btn("", "text-btn", pickSeats, "ways-seats");
  seatsBtn.id = "ways-seats";
  const waysBar = h("div", "ways", h("label", "ways-item", most, range), h("label", "ways-item", hands, "副本动手"), h("label", "ways-item", agree, "共识即停"), seatsBtn);
  const act = btn("", "bar-btn work-act", async () => {
    const { tool } = talk!.place!.action!;
    chosen = undefined;
    draw(await call<Talk>(tool, { task_id: talk!.id }), true);
  }, "work-act");
  page.replaceChildren(h("header", "bar", h("div", "col", back, title, sub, act, more)), scroll, beside, foot);

  const time = (start: string) => {
    const node = h("span", "", spent(Date.now() - Date.parse(start)));
    node.dataset.elapsed = start;
    return node;
  };
  const prose = (tokens: Token[]) => h("div", "prose", renderMarkdown(tokens, h));
  const markdown = (text: string) => prose(marked.lexer(text));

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
  /** Who gets the message unless the user picks someone: the one answering now, or else the last one that did. Whoever only joined the conference comes after those that worked on the task. */
  const target = () => {
    const able = talk?.runs.filter(run => run.can_reply) ?? [], handed = able.filter(run => !run.joined), usual = handed.length ? handed : able;
    return able.find(run => run.id === chosen) ?? [...usual].reverse().find(run => run.status === "running") ??
      [...usual].sort((a, b) => (Date.parse(a.ended ?? "") || 0) - (Date.parse(b.ended ?? "") || 0)).at(-1);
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

  /** Set while the message would go to everyone and may go on by itself. */
  const rounds = () => seat()?.id === "all" ? talk?.place?.say?.rounds : undefined;

  function pickTarget() {
    if (menuAnchor() === to) return closeMenu(true);
    const picked = seat();
    if (picked) return openMenu(to, talk!.place!.say!.to.map(({ id, label, note }) => ({ label, sub: [note, id === picked.id && "✓"].filter(Boolean).join(" · "),
      run: () => choose(id) })));
    const current = target();
    openMenu(to, (talk?.runs ?? []).filter(run => run.can_reply).reverse().map(run => ({ label: label(run),
      sub: [sceneName(run.joined ? "conference" : run.scene), run.status === "running" && "回答中", run.id === current?.id && "✓"].filter(Boolean).join(" · "),
      run: () => choose(run.id) })));
  }

  /** Everyone a question to all can go to. */
  const seats = () => talk?.place?.say?.to.filter(({ id }) => id !== "all") ?? [];
  function pickSeats() {
    if (menuAnchor() === seatsBtn) return closeMenu(true);
    openMenu(seatsBtn, seats().map(({ id, label, note }) => ({ label, sub: [note === "待入席" && note, !excluded.has(id) && "✓"].filter(Boolean).join(" · "), run: () => {
      if (!excluded.delete(id)) {
        if (seats().filter(seat => !excluded.has(seat.id)).length < 2) notice("至少保留一个席位");
        else excluded.add(id);
      }
      foots();
      // Several can be changed one after another.
      pickSeats();
    } })));
  }

  async function say() {
    const run = target(), text = input.value.trim(), place = talk?.place?.say, to = seat();
    if (!(to ?? run) || !text || sending || place?.waits || astray() || view?.kind !== "task") return;
    const { id } = view, known = new Set(talk!.runs.map(({ id }) => id));
    sending = send.disabled = true;
    try {
      const next = place && to ? await call<Talk>(place.tool, { task_id: id, to: to.id, text, ...(rounds() ? { ...ways, exclude: seats().map(({ id }) => id).filter(id => excluded.has(id)) } : {}) }) : await call<Talk>("ui_work_say", { run_id: run!.id, text });
      // Whoever was spoken to for the first time has a record now, and stays the one that is chosen, and left out of questions to all if it was.
      if (to?.note === "待入席") {
        const created = next.runs.find(({ id }) => !known.has(id))?.id;
        if (chosen === to.id) chosen = created;
        if (excluded.delete(to.id) && created) excluded.add(created);
      }
      drafts.delete(id);
      // The user may be writing in another task by now.
      if (view?.kind === "task" && view.id === id) {
        input.value = "";
        input.dispatchEvent(new Event("input"));
        draw(next, true);
      }
    } finally {
      sending = false;
      ready();
    }
  }

  const topOf = (node: Element) => node.getBoundingClientRect().top;
  const found = (by: "key" | "anchor", value: string) => feed.querySelector<HTMLElement>(`[data-${by}="${CSS.escape(value)}"]`);
  /** Where the conversation comes out from under the heading of its step. */
  const under = () => topOf(scroll) + feed.querySelector<HTMLElement>(".work-step")!.offsetHeight;
  /** Redraws after a press, with that part where it stood on the screen, or at `least` if it stood higher. */
  function keep(by: "key" | "anchor", value: string, least = -Infinity) {
    const top = Math.max(topOf(found(by, value)!), least);
    paint();
    scroll.scrollTop += topOf(found(by, value)!) - top;
    place.pressed();
  }
  /** `pressed` is the button, where it does not go by the same name. */
  const flip = (key: string, pressed = key) => {
    if (!open.delete(key)) open.add(key);
    keep("key", pressed);
  };

  type Written = Extract<Item, { text: string }>;
  /** The parts of what a model wrote, if it is long enough to be taken apart. */
  const partsOf = (item: Item, tokens?: Token[]) => layout === "outline" && (item.kind === "answer" || item.kind === "reply")
    ? outline(tokens ?? marked.lexer(item.text)) : undefined;
  const partKey = (id: string, index: number) => `part-${id}-${index}`;
  /** A heading with nothing below it has nothing to unfold. */
  const partKeys = (id: string, { rest }: Outline) => rest.flatMap(({ body }, index) => hasContent(body) ? [partKey(id, index)] : []);

  const textKeys = (id: string, parts?: Outline) => [id, ...(parts ? partKeys(id, parts) : [])];
  const setOpen = (keys: string[], expanded: boolean) => {
    for (const key of keys) {
      if (expanded) open.add(key);
      else open.delete(key);
    }
  };

  function headings(id: string, { rest }: Outline) {
    return h("div", "prose", rest.map(({ title, body }, index) => {
      if (!hasContent(body)) return h("div", "part-head", renderMarkdown([title], h));
      const key = partKey(id, index), head = btn("", "part-head", () => flip(key), key);
      head.append(h("span", "part-name", renderMarkdown(title.tokens, h)), chevron());
      head.setAttribute("aria-expanded", String(open.has(key)));
      return h("section", "part", head, open.has(key) && renderMarkdown(body, h));
    }));
  }

  /** How much of a long text shows before it is unfolded. */
  const TASK_LINES = 3, ANSWER_LINES = 6, SUMMARY_LINES = 5;
  function messageText(item: Written, text: string, toggles: Child[] = [], note: Child = null) {
    const { id } = item, task = item.kind === "task", tokens = marked.lexer(text), parts = partsOf(item, tokens);
    const first = parts?.first ?? tokens, preview = opening(first), keys = textKeys(id, parts);
    const summary = layout === "summary" && !task, firstOpen = open.has(id);
    const expanded = keys.every(key => open.has(key));
    const body = prose(firstOpen ? first : preview.head);
    if (!firstOpen) {
      body.classList.add("work-text");
      body.style.setProperty("-webkit-line-clamp", String(task ? TASK_LINES : summary ? SUMMARY_LINES : ANSWER_LINES));
    }
    const block = preview.stopped === "table" ? `表格 · ${preview.rows} 行` : preview.stopped === "code" ? "代码块" : "";
    const hint = task && preview.head.length ? "" : summary ? summaryHint(tokens) || block : block;
    const toggle = btn(expanded ? "收起" : "展开全文", "text-btn primary", () => {
      setOpen(keys, !expanded);
      // Folded up from far below, the message comes back into sight at its beginning.
      keep("anchor", id, expanded ? under() : undefined);
    }, `fold-${id}`);
    toggle.setAttribute("aria-expanded", String(expanded));
    if (!firstOpen && !parts && !preview.truncated && !(task && item.full)) toggle.dataset.fold = id;
    return [body, !firstOpen && !!hint && (summary ? h("div", "work-hint", hint) : btn(`${hint} ›`, "text-btn work-hint", () => {
      open.add(id);
      keep("anchor", id);
    }, `opening-${id}`)), parts && headings(id, parts),
      h("div", "work-foot-line", h("span", "soft", note), h("span", "spacer"), ...toggles, toggle)];
  }

  function speech(item: { id: string }, run: RunView, aside: Child, at: Child, ...children: Child[]) {
    const node = h("article", `work-msg is-${layout}`, h("div", "msg-head", h("div", "msg-who",
      layout === "summary" && modelMark(run), h("b", "", label(run)), h("span", "soft", aside)), h("span", "msg-side", at)), h("div", "", children));
    node.dataset.anchor = item.id;
    return node;
  }
  function modelMark(run: RunView) {
    const { name, tint } = maker(run), mark = h("span", "work-mark", name.slice(0, 1));
    mark.style.setProperty("--maker-tint", tint);
    mark.setAttribute("aria-hidden", "true");
    return mark;
  }

  const access = (run: RunView) => h("span", run.writable ? "work-write" : "", !run.writable ? "只读" : run.paths?.length ? `可改 ${run.paths.join("、")}` : "可改文件");
  const cost = (run: RunView) => run.cost ? ` · ¥${run.cost < 0.01 ? "0.01" : run.cost.toFixed(2)}` : "";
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
    return diffs(run.id, run.changed);
  }
  /** The changes that were read under `id`, file by file; until then, or where there are too many, the names alone. */
  function diffs(id: string, names: readonly string[]): Child {
    const patch = patches.get(id);
    if (!patch?.files.size) return h("ul", "work-files", names.map((file, i) => h("li", "", btn(file, "file", () => copy(file, "已复制路径"), `file-${id}-${i}`))));
    return h("div", "diffs", [...patch.files].map(([file, { lines, plus, minus }]) => {
      const key = `diff-${id}-${file}`, head = btn("", "diff-head", () => flip(key), key);
      head.append(h("span", "diff-name", file), plus > 0 && h("span", "diff-plus", `+${plus}`) || "", minus > 0 && h("span", "diff-minus", `−${minus}`) || "");
      head.setAttribute("aria-expanded", String(open.has(key)));
      return [head, open.has(key) && h("pre", "diff", lines.slice(0, DIFF_LINES).map(line =>
        h("span", line[0] === "+" ? "diff-add" : line[0] === "-" ? "diff-del" : line.startsWith("@@") ? "soft" : "", line || " ")),
        lines.length > DIFF_LINES && h("span", "soft", `还有 ${lines.length - DIFF_LINES} 行`))];
    }));
  }

  const states: Record<SeatState, string> = { none: "", pending: "待采纳", applying: "正在写入", auto_applied: "已自动应用", applied: "已采纳", rolling_back: "正在撤回", rolled_back: "已撤回", discarded: "已丢弃" };

  /** What one model has changed in its copy, and what the user can do with it. */
  function seatRow(shop: WorkshopView, { seat, label: who, state, files, plus, minus, conflicts, reason }: SeatView) {
    const id = `${shop.id}-${seat}`, key = `seat-${id}`, given = { task_id: talk!.id, meeting: shop.id, seat };
    const press = (text: string, tool: string, done: string, cls = "text-btn primary") => btn(text, cls, async () => {
      const next = await call<Talk>(tool, given);
      if (tool === "ui_conference_discard") {
        for (const name of [...open]) if (name === key || name.startsWith(`diff-${id}-`)) open.delete(name);
        patches.delete(id);
      }
      draw(next);
      notice(done);
    }, `${tool}-${id}`);
    const look = btn(open.has(key) ? "收起改动" : "看改动", "text-btn primary", async () => {
      flip(key);
      if (!open.has(key)) return;
      const { patch, large } = await call<{ patch: string; large?: boolean }>("ui_conference_diff", given);
      patches.set(id, { files: split(patch), large });
      paint();
    }, key);
    look.setAttribute("aria-expanded", String(open.has(key)));
    const waits = state === "pending" || state === "rolled_back", inside = state === "applied" || state === "auto_applied";
    // Writing that was cut off. Once the user has looked at the files, the rest can go.
    const broken = (state === "applying" || state === "rolling_back") && !!reason;
    return h("div", "shop-seat", h("div", "shop-line", h("b", "", who), h("span", "soft", `${files.length} 个文件`), h("span", "diff-plus", `+${plus}`), h("span", "diff-minus", `−${minus}`),
      h("span", "spacer"), !shop.running && h("span", `shop-state is-${broken ? "pending" : state}`, broken ? "需核对" : states[state])),
      conflicts.length > 0 && h("p", "shop-note work-write", `与 ${conflicts.join("、")} 改了同一文件`),
      state === "pending" && !!reason && !conflicts.length && h("p", "shop-note soft", `未自动应用：${reason}`),
      broken && h("p", "shop-note work-write", reason),
      !shop.running && state !== "discarded" && h("div", "shop-line", look, waits && press("采纳到项目", "ui_conference_apply", "已采纳到项目"),
        inside && press("撤回", "ui_conference_rollback", "已撤回"), (waits || broken) && press("丢弃", "ui_conference_discard", "已丢弃", "text-btn danger")),
      state !== "discarded" && open.has(key) && diffs(id, files.map(({ path }) => path)));
  }

  function shopCard(shop: WorkshopView, before = false): HTMLElement {
    const given = { task_id: talk!.id, meeting: shop.id }, targets = talk!.place?.handoff?.targets ?? [];
    const pack = async () => {
      const { text } = await call<{ text: string }>("ui_conference_handoff", given);
      await copy(text, "已复制，发给主控即可开工");
    };
    const hand = btn("交给主控", "text-btn primary", () => {
      if (!targets.length) return pack();
      if (menuAnchor() === hand) return closeMenu(true);
      openMenu(hand, [...targets.map(({ provider, model, label, host }) => ({ label: `唤起 ${label} 开工`, sub: host ? "原主控" : "", run: async () => {
        draw(await call<Talk>("ui_conference_wake", { ...given, provider, model }), true);
        notice(`已唤起 ${label} 开工`);
      } })), { label: "复制交接包", sub: "贴给当前窗口", run: pack }]);
    }, `hand-${shop.id}`);
    hand.id = `hand-${shop.id}`;
    return h("section", "shop", h("div", "shop-line", h("b", "shop-title", before ? "之前的讨论" : "会议结果"), h("span", "soft", shop.running ? "进行中" : shop.conclusion), h("span", "spacer"), !shop.running && hand),
      before && h("p", "shop-note soft", shop.words.slice(0, 60)), !!shop.note && h("p", "shop-note soft", shop.note), shop.seats.map(seat => seatRow(shop, seat)));
  }

  /** The office asks the models to answer each other. That is not the user's word, so it only marks where a round begins. */
  function roundLine(item: Extract<Item, { kind: "user" }>) {
    const line = h("div", "work-turn", h("span", "", guideTitle(item)));
    line.dataset.anchor = item.id;
    return line;
  }

  /** The buttons of texts that are still folded. */
  const FOLDS = '[data-key^="fold-"]:not([hidden])';
  const FOLDED = `${FOLDS}[aria-expanded="false"]`;
  function stepNode(step: Step, nodes: HTMLElement[]) {
    const shut = open.has(`shut-${step.key}`), head = btn("", "work-step", () => flip(`shut-${step.key}`, `step-${step.key}`), `step-${step.key}`);
    // What it says depends on which texts are long, and is filled in once they are laid out.
    const all = step.kind !== "result" && btn("", "text-btn", () => {
      const expand = !!node.querySelector(FOLDED), top = under();
      const first = [...node.querySelectorAll<HTMLElement>("[data-anchor]")].find(message => message.getBoundingClientRect().bottom > top);
      const ids = new Set([...node.querySelectorAll<HTMLElement>(FOLDS)].map(fold => fold.dataset.key!.slice("fold-".length)));
      for (const item of step.items) if (ids.has(item.id)) setOpen(textKeys(item.id, partsOf(item)), expand);
      // The heading may be stuck to the top of the screen, so the message below it is what stays.
      if (first) keep("anchor", first.dataset.anchor!, expand ? undefined : top);
      else keep("key", `all-${step.key}`);
    }, `all-${step.key}`);
    const mark = h("span", "work-mark", step.kind === "round" ? String(step.number) : step.kind === "result" ? "✓" : "↳");
    if (step.title) mark.textContent = [...step.title].at(-1)!;
    mark.style.background = step.kind === "result" ? "#3a8a5f" : step.kind === "round" || step.title ? "#5c6f94" : "#98a2b3";
    mark.style.color = "white";
    head.append(mark,
      h("b", "", stepTitle(step)),
      h("span", "soft", step.kind === "result" ? `${hostName(talk!.host)} · ${when(step.items[0].at)}` : stepNote(step)),
      h("span", "spacer"), chevron());
    head.setAttribute("aria-expanded", String(!shut));
    const node = h("section", `work-round is-${step.kind}`, h("div", "work-head", head, all), !shut && h("div", "work-round-body", nodes));
    if (step.kind === "result") node.dataset.step = "result";
    return node;
  }

  /** What the model was told along with the user's words. */
  function brought(item: Extract<Item, { kind: "reply" }>): [Child, Child] {
    const list = item.aside?.brought ?? [], key = `brought-${item.id}`;
    if (!list.length) return [null, null];
    const toggle = btn(open.has(key) ? "收起带入内容" : `带入 ${list.length} 条`, "text-btn primary", () => flip(key), key);
    toggle.setAttribute("aria-expanded", String(open.has(key)));
    return [toggle, open.has(key) && h("div", "work-brought", "发送前带入的内容", h("ul", "", list.map(text => h("li", "", text))))];
  }

  function bubble(item: Item, to?: RunView[]): HTMLElement {
    const host = hostName(talk!.host), // A tool may give its full name, such as "codex-mcp-client".
      hostRun = { provider: (/^(claude|codex|gemini|antigravity)/i.exec(talk!.host ?? "")?.[1] ?? talk!.host ?? "").toLowerCase().replace("antigravity", "gemini"), model: "" }, hostMaker = talk!.host ? maker(hostRun) : { name: "主控", tint: "#5b6472" };
    if (item.kind === "result") {
      const node = h("article", "work-result", markdown(resultText(item.text)));
      node.dataset.anchor = item.id;
      return node;
    }
    const run = runOf(item.run), who = label(run);
    switch (item.kind) {
      case "task": {
        const whole = `${item.id}-whole`, text = open.has(whole) && item.full ? item.full : item.text;
        const node = h("article", "work-task", h("div", "msg-head", h("span", "soft", `${hostMaker.name || host} 发给 ${(to ?? [run]).map(label).join("、")}`), h("span", "msg-side", when(item.at))),
          messageText(item, text || "未记录任务内容", item.full && open.has(item.id) ? [btn(open.has(whole) ? "只看任务" : "完整提示词", "text-btn", () => flip(whole), whole)] : []));
        node.dataset.anchor = item.id;
        return node;
      }
      case "running":
        return speech(item, run, run.reason, time(run.started),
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
        return speech(item, run, run.reason, when(item.at), !!halted && h("p", "work-halt", halted), messageText(item, item.text, [changes(run)], note), files(run));
      }
      case "user": {
        const waits = item.state === "queued" && run.status === "running";
        const note = waits ? `排队中 · ${maker(run).name} 答完后发送` : item.state === "queued" || item.state === "sending" && run.status === "running" && !run.answered ? "正在发送"
          : item.state === "failed" ? `发送失败${item.error ? `：${item.error}` : ""}` : `${when(item.at)} · 发给 ${item.aside?.to ?? who}`;
        const node = h("article", `work-mine${waits ? " waits" : ""}`, h("p", "", item.text), h("div", "work-foot-line", h("span", "soft", note), h("span", "spacer"),
          waits && btn("撤回", "text-btn primary", async () => {
            const { text, task } = await call<{ text: string; task: Talk }>("ui_work_withdraw", { run_id: run.id, message_id: item.id });
            if (view?.kind !== "task" || view.id !== task.id) {
              const draft = drafts.get(task.id);
              drafts.set(task.id, { ...draft, text: [text, draft?.text].filter(Boolean).join("\n") });
              return;
            }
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
        return speech(item, run, null, when(item.at), !!item.error && h("p", "work-halt", item.error),
          messageText(item, item.text, [toggle], `${(item.aside?.round ?? 1) > 1 ? `第 ${item.aside!.round} 轮` : "回复你"}${item.seconds === null ? "" : ` · ${spent(item.seconds * 1000)}`}`), told);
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
    // In a conference there may be someone to write to although no session of the work goes on.
    box.hidden = !run && !seat();
    const limits = rounds();
    waysBar.hidden = !limits;
    if (limits) {
      ways ??= { rounds: limits.value, hands_on: limits.handsOn, stop_on_consensus: limits.consensus };
      range.min = String(limits.min);
      range.max = String(limits.max);
      range.value = String(ways.rounds);
      most.textContent = `最多 ${range.value} 轮`;
      hands.checked = ways.hands_on && !limits.readOnly;
      hands.disabled = !!limits.readOnly;
      hands.parentElement!.title = limits.readOnly ? "会议设置损坏，只讨论、不动手" : "";
      agree.checked = ways.stop_on_consensus;
      const all = seats();
      seatsBtn.hidden = all.length < 2;
      seatsBtn.textContent = `席位 ${all.filter(({ id }) => !excluded.has(id)).length}/${all.length}`;
    }
    act.textContent = talk?.place?.action?.label ?? "";
    act.hidden = !talk?.place?.action;
    ready();
  }

  /** Redraws the conversation without moving what the user is reading, unless it is to `stick` to the end. */
  function paint(stick = false, left?: Place) {
    if (!talk || view?.kind !== "task") return;
    const entering = drawn !== talk.id;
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
    const { stop, workshop } = talk.place ?? {};
    // Stays in sight between two answers as well.
    sub.replaceChildren(h("span", !talk.place?.note && !working && over() ? "work-state is-ended" : "work-state", talk.place?.note ?? standing),
      ...stop ? [btn("停止", "text-btn danger", async () => { draw(await call<Talk>(stop.tool, { task_id: talk!.id })); notice("正在停止"); }, "work-stop")] : [], ...talk.items.some(item => item.kind === "result") ? [btn("查看结论", "text-btn primary", toResult, "work-to-result")] : []);
    sub.hidden = false;
    const answering = talk.items.filter((item): item is Extract<Item, { kind: "user" }> => item.kind === "user" &&
      (item.state === "sending" ? runOf(item.run).status !== "running" || !!runOf(item.run).answered : item.state === "queued" && runOf(item.run).status !== "running"));
    feed.replaceChildren(...steps(talk).map(step => stepNode(step, arranged(step).flatMap(({ item, to, again }) => {
      const office = item.kind === "user" && item.from === "office";
      const nodes = item.kind === "user" && (again || office) ? [...(again ? [] : [roundLine(item)]),
        ...(item.state === "failed" && !talk!.items.some(({ id }) => id === `${item.id}-reply`) ? [missed(item)] : [])] : [bubble(item, to)];
      if (!answering.some(({ id }) => id === item.id)) return nodes;
      const run = runOf((item as Extract<Item, { run: string }>).run);
      return [...nodes, speech({ id: `${item.id}-answering` }, run, null, null, h("p", "soft", office ? "正在互评…" : "正在回答你…"))];
    }))), ...workshop ? [shopCard(workshop), ...(workshop.earlier ?? []).map(shop => shopCard(shop, true))] : []);
    for (const toggle of feed.querySelectorAll<HTMLElement>("[data-fold]")) {
      const article = toggle.closest("article")!, body = article.querySelector(".work-text");
      toggle.hidden = !!body && body.scrollHeight <= body.clientHeight + 1;
      if (toggle.hidden) article.querySelector("div.work-hint")?.setAttribute("hidden", "");
    }
    for (const all of feed.querySelectorAll<HTMLElement>('[data-key^="all-"]')) {
      const round = all.closest(".work-round")!;
      all.textContent = round.querySelector(FOLDED) ? "全部展开" : "全部收起";
      all.hidden = !round.querySelector(FOLDS);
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
    } else place.still();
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
    const said = talk.items.find(({ id }) => id === item);
    if (said) setOpen(textKeys(item, partsOf(said)), true);
    paint();
    const target = feed.querySelector(`[data-anchor="${CSS.escape(item)}"] mark`) ?? feed.querySelector(`[data-anchor="${CSS.escape(item)}"]`);
    if (target) scroll.scrollTop += target.getBoundingClientRect().top - scroll.getBoundingClientRect().top - scroll.clientHeight / 3;
    // Taken there by the page; the user has not scrolled to it.
    place.still();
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
    // Whoever watches the end of work in progress goes on watching it.
    paint(toEnd || !over() && gap() < 40, left);
  }

  // How far the user has read

  const over = () => talk?.state === "finished" || talk?.state === "quiet";
  /** A task is read once the end of what came of it has been on the screen, even with parts of it folded; without that, at the end of the page. */
  function through() {
    if (!talk!.items.some(({ kind }) => kind === "result")) return atEnd(scroll);
    const result = feed.querySelector<HTMLElement>('[data-step="result"] .work-result');
    return endShown(result?.getBoundingClientRect().bottom, under(), scroll.getBoundingClientRect().bottom);
  }
  function here(): Place | undefined {
    const top = scroll.getBoundingClientRect().top, item = [...feed.querySelectorAll<HTMLElement>("[data-anchor]")].find(node => node.getBoundingClientRect().bottom > top);
    if (!item) return;
    const box = item.getBoundingClientRect();
    return { item: item.dataset.anchor!, into: (top - box.top) / box.height, open: [...open].slice(0, 200) };
  }
  const report = () => view?.kind === "report" ? lists.reports.find(({ id }) => id === view!.id) : undefined;
  const place = follow(scroll, () => {
    if (view?.kind === "task") return talk && over() ? { id: `process:${talk.id}`, version: talk.at, at: extent(scroll), done: through(), place: here() } : undefined;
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
    try {
      await turnTo(next, besides);
    } catch (error) {
      // Otherwise the page stays empty, and the first page no longer keeps itself up to date.
      if (view === next) close();
      throw error;
    }
  }

  async function turnTo(next: NonNullable<typeof view>, besides: boolean) {
    place.flush();
    view = next;
    version = checked = "";
    led = undefined;
    viewing(undefined);
    shown = drawn = "";
    chosen = ways = undefined;
    excluded.clear();
    open.clear();
    sub.hidden = act.hidden = true;
    more.hidden = next.kind !== "task";
    feed.replaceChildren();
    const footer = foot.firstElementChild!;
    if (next.kind === "task") {
      const { left: place, ...found } = await call<Talk & { left?: Place | null }>("ui_work", { task_id: next.id, opened: true });
      if (view !== next) return;
      reveal(besides);
      input.value = drafts.get(next.id)?.text ?? "";
      footer.replaceChildren(waysBar, box);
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

  function setLayout(mode?: Layout) {
    mode = mode === "summary" ? "summary" : "outline";
    if (layout === mode) return;
    layout = mode;
    if (view?.kind === "task" && talk?.id === view.id) paint();
  }

  return { sections, running, load, show, leave, jump, beside, setLayout };
}
