import { z } from "zod";
import type { Decision } from "./asks.js";
import { COMPONENT_API, type Component, type PanelTool } from "./component.js";
import type { OfficeHost } from "./host.js";
import type { Report } from "./inbox.js";
import { hostName, resultText } from "./talk.js";
import type { OfficeWindow } from "./window.js";

const ID = "steward";

/** One matter to read: a task with all that was decided in it, a report from elsewhere, or a decision that belongs to neither. */
export interface Entry { id: string; title: string; lead: string; source: string; at: string; seen: boolean; decided: number; /** The part that has been read, if the user left in the middle. */ read: number | null }
export interface Opened { id: string; title: string; source: string; at: string; decisions: { question: string; answer: string }[]; text: string; /** The task behind it. */ task: string | null; /** Goes back with how far the user has read. */ version: string; left: number | null }

const settled = ({ question, answer }: Decision) => ({ question, answer });
const latest = (first: string, ...rest: string[]) => rest.reduce((a, b) => a > b ? a : b, first);

/** "20270101-0310_标题_来源.md" names its author last. */
const author = ({ id, source }: Report) => source ?? /^\d{8}-\d{4}_.*_([^_]+)\.md$/i.exec(id.slice(id.indexOf("/") + 1))?.[1] ?? "报告";

/** Brings together what the window already keeps. It has no records of its own, so switching it off loses nothing. */
class Steward {
  constructor(private readonly window: OfficeWindow) {}

  private parts() {
    const { reports, tasks } = this.window.lists(), over = tasks.filter(({ state }) => state === "finished" || state === "quiet");
    const ended = new Set(over.map(({ id }) => id)), of = new Map<string, Decision[]>(), loose: Decision[] = [];
    for (const decision of this.window.asks.decided()) {
      const task = decision.task_id;
      if (task && ended.has(task)) of.set(task, [...of.get(task) ?? [], decision]);
      else loose.push(decision);
    }
    return { tasks, over, of, loose, reports };
  }

  list(): Entry[] {
    const { tasks, over, of, loose, reports } = this.parts();
    const progress = this.window.progress.all(), read = (id: string, version: string) => {
      const row = progress.get(id);
      return row?.version === version ? row.at : null;
    };
    return [
      ...over.map(task => {
        const id = `task:${task.id}`, decided = of.get(task.id) ?? [];
        return { id, title: task.title, lead: task.state === "finished" ? task.lead : decided.length ? `已定：${decided.at(-1)!.answer}` : task.lead,
          source: "办公室", at: latest(task.at, ...decided.map(({ at }) => at)), seen: task.seen, decided: decided.length, read: read(id, task.at) };
      }),
      ...reports.map(report => {
        const id = `report:${report.id}`;
        return { id, title: report.title, lead: report.lead, source: author(report), at: report.at, seen: report.seen, decided: 0, read: read(id, report.at) };
      }),
      // The user made it, so it is no news.
      ...loose.map(({ id, task_id, question, answer, host, at }) =>
        ({ id: `ask:${id}`, title: question, lead: `已定：${answer}`, source: tasks.find(({ id }) => id === task_id)?.title ?? hostName(host), at, seen: true, decided: 1, read: null })),
    ].sort((a, b) => b.at.localeCompare(a.at));
  }

  open(id: string): Opened {
    const entry = this.list().find(entry => entry.id === id);
    if (!entry) throw new Error("内容不存在或已移走");
    const { title, source, at } = entry, [, kind, key] = /^(\w+):([\s\S]*)$/.exec(id)!, { of, loose, tasks } = this.parts();
    if (kind === "report") return { id, title, source, at, decisions: [], text: this.window.inbox.read(key).text, task: null, version: at, left: this.window.progress.at(id, at) };
    if (kind === "ask") {
      const decision = loose.find(({ id }) => id === key)!;
      return { id, title, source, at, decisions: [settled(decision)], text: "", task: tasks.find(({ id }) => id === decision.task_id)?.id ?? null, version: at, left: null };
    }
    const result = this.window.work.read(key, false).items.find(item => item.kind === "result");
    const version = tasks.find(({ id }) => id === key)!.at;
    return { id, title, source, at, decisions: (of.get(key) ?? []).map(settled), text: result ? resultText(result.text) : "本任务没有写结论。", task: key, version, left: this.window.progress.at(id, version) };
  }

  setSeen(id: string | undefined, seen: boolean) {
    this.window.setSeen(id, seen);
  }
}

export const steward: Component<Steward> = {
  id: ID,
  name: "工作管家",
  about: "统一查看定论和报告",
  api: COMPONENT_API,
  place: "tab",
  start: ({ window }) => new Steward(window),
  stop: async () => {},
  tools: () => new Map(),
  panel(host: OfficeHost) {
    const tools = new Map<string, PanelTool>(), id = z.string().min(1), own = () => host.running<Steward>(ID);
    tools.set("ui_steward", { description: "读取工作管家的清单。", schema: z.object({}), run: () => ({ entries: own().list() }) });
    tools.set("ui_steward_open", { description: "读取清单中的一条。", schema: z.object({ id }), run: input => own().open(input.id as string) });
    tools.set("ui_steward_seen", { description: "标记已看或未看，不填 id 为全部。", schema: z.object({ id: id.optional(), seen: z.boolean() }), run: input => {
      own().setSeen(input.id as string | undefined, input.seen as boolean);
      return { entries: own().list() };
    } });
    return tools;
  },
};
