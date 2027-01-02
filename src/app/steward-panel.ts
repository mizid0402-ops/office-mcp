import { marked } from "marked";
import type { Entry, Opened } from "../server/steward.js";
import { renderMarkdown } from "./markdown.js";
import { atEnd, extent, follow, following, goTo, readNote } from "./reading.js";

type Child = Node | string | null | undefined | false | Child[];
interface Tools {
  h<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, ...children: Child[]): HTMLElementTagNameMap[K];
  btn(text: string, cls: string, action: () => unknown, key: string): HTMLButtonElement;
  chevron(): Node;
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
export function stewardPanel(root: HTMLElement, { h, btn, chevron, call, keeping, openTask, leaveTask, changed }: Tools) {
  let entries: Entry[] | undefined, known = "", reading: string | undefined, opened: Opened | undefined;
  const expanded = new Set<string>();
  const list = h("div", "col list-body"), listing = h("div", "scroll steward-list", list), title = h("h1", "bar-title"), feed = h("div", "col"), scroll = h("div", "scroll steward-text", feed), foot = h("div", "steward-foot");
  const back = btn("‹", "bar-btn icon pool-back", close, "steward-back");
  back.setAttribute("aria-label", "返回");
  const reader = h("article", "steward-read", h("header", "bar", h("div", "col", back, title)), scroll, foot), empty = h("p", "quiet steward-empty", "选择一条查看");
  reader.hidden = true;
  root.replaceChildren(listing, empty, reader);

  const hasUnread = () => entries?.some(({ seen }) => !seen) ?? false;

  const row = ({ id, title, lead, source, decided, at, seen, read }: Entry, today: string) => {
    const node = btn("", `row work-row${id === reading ? " on" : ""}`, () => open(id), `steward-${id}`), time = new Date(at), note = readNote(read);
    node.append(h("i", `dot ${seen ? "ring" : "new"}`), h("span", "row-text", h("span", "row-title", title), !seen && h("span", "row-lead", lead),
      h("span", "row-sub", [seen && note ? `重${note}` : note, source, decided && !id.startsWith("ask:") ? `定论 ${decided}` : "", time.toDateString() === today ? clock.format(time) : date.format(time)].filter(Boolean).join(" · "))));
    if (id === reading) node.setAttribute("aria-current", "true");
    return node;
  };

  function draw() {
    const today = new Date().toDateString();
    const section = (seen: boolean, limit: number, key: string, name: string, first: boolean) => {
      const group = (entries ?? []).filter(entry => entry.seen === seen);
      if (!group.length) return null;
      const open = expanded.has(key), label = `${name} ${group.length}`;
      let head: HTMLElement;
      if (group.length > limit) {
        const toggle = btn(label, "nav-line", () => {
          if (open) expanded.delete(key);
          else expanded.add(key);
          draw();
        }, key);
        toggle.append(chevron());
        toggle.setAttribute("aria-expanded", String(open));
        head = h("h2", "steward-label", toggle);
      } else head = h("h2", first ? "section-label" : "section-label later", label);
      return h("section", seen ? "steward-seen" : "", head, (open ? group : group.slice(0, limit)).map(entry => row(entry, today)));
    };
    const unread = section(false, 3, "steward-unread", "待看", true);
    const seen = section(true, 2, "steward-read-list", "已看", !unread);
    const sections = [unread, seen].filter(node => node !== null);
    keeping(list, () => list.replaceChildren(...sections.length ? sections : [h("p", "quiet", "暂无内容")]));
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
  const markAllSeen = async () => take(await call("ui_steward_seen", { seen: true }));

  const place = follow(scroll, () => opened && !opened.id.startsWith("ask:") ? { id: opened.id, version: opened.version, at: extent(scroll), done: atEnd(scroll) } : undefined, async position => {
    await call("ui_reading", position);
    await load();
  });

  function drawFoot() {
    if (!opened) return;
    const { id, task } = opened, next = following(entries ?? [], id), seen = entries?.find(entry => entry.id === id)?.seen;
    const markUnread = async () => {
      place.forget();
      const next = await call<{ entries: Entry[] }>("ui_steward_seen", { id, seen: false });
      // The user may have gone on to another one.
      if (reading === id) close();
      take(next);
    };
    keeping(foot, () => foot.replaceChildren(...[!!next && btn("下一份", "pool-btn", () => open(next.id), "steward-next"),
      !!task && btn("查看过程", "pool-btn plain", () => openTask(task), "steward-task"),
      !id.startsWith("ask:") && !!seen && btn("标为未看", "pool-btn plain", markUnread, "steward-unseen")].filter(node => !!node)));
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

  return { load, hasUnread, markAllSeen, /** Whether it has anything to go by yet. */ ready: () => !!entries, reading: () => !!reading && !reader.hidden, forget: () => { entries = undefined; known = ""; expanded.clear(); if (reading) close(); } };
}
