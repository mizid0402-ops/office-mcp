import { marked } from "marked";
import type { Entry, Opened } from "../server/steward.js";
import { renderMarkdown } from "./markdown.js";
import { atEnd, extent, follow, following, goTo, readNote } from "./reading.js";

type Child = Node | string | null | undefined | false | Child[];
interface Tools {
  h<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, ...children: Child[]): HTMLElementTagNameMap[K];
  btn(text: string, cls: string, action: () => unknown, key: string): HTMLButtonElement;
  call<T>(name: string, args?: Record<string, unknown>): Promise<T>;
  /** Draws a part again without moving the focus. */
  keeping(part: HTMLElement, draw: () => void): void;
  openTask(id: string): Promise<void>;
  /** Takes away the task that stands over the reader. */
  leaveTask(): void;
  /** Whether there is anything to go by, or something is being read, has changed. */
  changed(): void;
}

const clock = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
const date = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric" });

/** Draws the list and the reader into `root`, wherever that stands on the page. */
export function stewardPanel(root: HTMLElement, { h, btn, call, keeping, openTask, leaveTask, changed }: Tools) {
  let entries: Entry[] | undefined, known = "", reading: string | undefined, opened: Opened | undefined;
  const list = h("div", "col list-body"), listing = h("div", "scroll steward-list", list), title = h("h1", "bar-title"), feed = h("div", "col"), scroll = h("div", "scroll steward-text", feed), foot = h("div", "steward-foot");
  const back = btn("‹", "bar-btn icon pool-back", close, "steward-back");
  back.setAttribute("aria-label", "返回");
  const reader = h("article", "steward-read", h("header", "bar", h("div", "col", back, title)), scroll, foot), empty = h("p", "quiet steward-empty", "选择一条查看");
  reader.hidden = true;
  root.replaceChildren(listing, empty, reader);

  const unread = () => entries?.filter(({ seen }) => !seen) ?? [];

  const row = ({ id, title, lead, source, decided, at, seen, read }: Entry, earlier: boolean) => {
    const node = btn("", `row work-row${id === reading ? " on" : ""}`, () => open(id), `steward-${id}`), time = new Date(at);
    node.append(h("i", `dot ${seen ? "ring" : "new"}`), h("span", "row-text", h("span", "row-title", title), !!lead && h("span", "row-lead", lead),
      h("span", "row-sub", [source, decided && !id.startsWith("ask:") ? `定论 ${decided}` : "", readNote(read), earlier ? date.format(time) : clock.format(time)].filter(Boolean).join(" · "))));
    if (id === reading) node.setAttribute("aria-current", "true");
    return node;
  };

  function draw() {
    const now = new Date(), yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1), rest = [...entries ?? []];
    const groups = [["今天", now], ["昨天", yesterday], ["更早", undefined]].map(([name, day]) =>
      ({ name: name as string, entries: day ? rest.filter(({ at }) => new Date(at).toDateString() === (day as Date).toDateString()) : rest.filter(({ at }) => new Date(at) < yesterday) })).filter(({ entries }) => entries.length);
    keeping(list, () => list.replaceChildren(...groups.length ? groups.flatMap(({ name, entries }, index) => [
      h("div", `section-label work-label${index ? " later" : ""}`, h("h2", "", `${name} ${entries.length}`),
        !index && !!unread().length && btn("全部标为已看", "text-btn", async () => take(await call("ui_steward_seen", { seen: true })), "steward-all")),
      ...entries.map(entry => row(entry, name === "更早")),
    ]) : [h("p", "quiet", "暂无内容")]));
  }

  function take(next: { entries: Entry[] }) {
    entries = next.entries;
    // The day is part of it: at midnight today becomes yesterday.
    const key = JSON.stringify([entries, reading, new Date().toDateString()]);
    if (key === known) return;
    known = key;
    draw();
    drawFoot();
    changed();
  }
  const load = async () => take(await call("ui_steward"));

  const place = follow(scroll, () => opened && !opened.id.startsWith("ask:") ? { id: opened.id, version: opened.version, at: extent(scroll), done: atEnd(scroll) } : undefined, async position => {
    await call("ui_reading", position);
    await load();
  });

  function drawFoot() {
    if (!opened) return;
    const { id, task } = opened, next = following(entries ?? [], id), seen = entries?.find(entry => entry.id === id)?.seen;
    const mark = async (seen: boolean) => {
      place.forget();
      const next = await call<{ entries: Entry[] }>("ui_steward_seen", { id, seen });
      if (!seen) close();
      take(next);
    };
    keeping(foot, () => foot.replaceChildren(...[!!next && btn("下一份", "pool-btn", () => open(next.id), "steward-next"),
      !!task && btn("查看过程", "pool-btn plain", () => openTask(task), "steward-task"),
      !id.startsWith("ask:") && (seen ? btn("标为未看", "pool-btn plain", () => mark(false), "steward-unseen") : btn("标为已看", "pool-btn plain", () => mark(true), "steward-seen"))].filter(node => !!node)));
    foot.hidden = !foot.childElementCount;
  }

  async function open(id: string) {
    place.flush();
    const before = reading;
    reading = id;
    let found: Opened;
    try {
      found = await call<Opened>("ui_steward_open", { id });
    } catch (error) {
      if (reading === id) reading = before;
      throw error;
    }
    if (reading !== id) return;
    leaveTask();
    place.flush();
    opened = undefined;
    title.textContent = found.title;
    const time = new Date(found.at), today = time.toDateString() === new Date().toDateString();
    feed.replaceChildren(h("p", "soft work-when", `${found.source} · ${today ? "" : `${date.format(time)} `}${clock.format(time)}`),
      ...found.decisions.length ? [h("section", "card steward-set", h("div", "kicker", "定论"), found.decisions.map(({ question, answer }) =>
        h("div", "steward-decision", question !== found.title && h("div", "row-sub", question), h("div", "", answer))))] : [],
      ...found.text ? [h("div", "prose", renderMarkdown(marked.lexer(found.text), h))] : []);
    await load();
    if (reading !== id) return;
    opened = found;
    drawFoot();
    reader.hidden = false;
    empty.hidden = true;
    root.dataset.reading = "true";
    // The bars above make room first: the place is measured against the height that is left.
    changed();
    goTo(scroll, found.left);
    place.settle();
    if (back.offsetParent) back.focus({ preventScroll: true });
  }

  function close() {
    place.flush();
    const id = reading;
    reading = opened = undefined;
    reader.hidden = true;
    empty.hidden = false;
    delete root.dataset.reading;
    if (entries) take({ entries });
    changed();
    list.querySelector<HTMLElement>(`[data-key="steward-${CSS.escape(id ?? "")}"]`)?.focus({ preventScroll: true });
  }

  return { load, /** Whether it has anything to go by yet. */ ready: () => !!entries, reading: () => !!reading && !reader.hidden, forget: () => { entries = undefined; known = ""; if (reading) close(); } };
}
