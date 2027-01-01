import { randomUUID } from "node:crypto";
import { z } from "zod";
import { COMPONENT_API, type Component, type PanelTool, type TaskPlace } from "./component.js";
import type { OfficeDb } from "./db.js";
import type { OfficeHost } from "./host.js";
import { hostName, label, makerName, sceneName } from "./talk.js";
import type { OfficeWindow } from "./window.js";
import type { Aside, RunView, Talk, WorkItem } from "./work.js";

const ID = "conference", PART = "会议", ALL = "all", LOOK_MS = 300;
/** The script ends a reply after this long at the latest, and soon after it was asked to stop. */
const REPLY_MS = 660_000, STOP_MS = 10_000;

type Said = Extract<WorkItem, { kind: "user" }>;
interface State { title: string; stopping: string; run?: string; left: number; done: Promise<void> }
interface Turn { group: string; task: string; run: string; words: string; to: string; /** The message, once it has been handed over. */ note?: string }

/** What a model has to be told, each with a key that tells whether it was told before. */
interface Entry { key: string; label: string; text: string }

const standing = (run: RunView) => run.status === "failed" ? "没有完成" : run.status === "stopped" ? "已停止" : "已完成";
const outcome = (run: RunView) => [run.status === "failed" ? `没有完成：${run.error ?? "回答失败"}` : standing(run),
  run.changed.length ? `改动 ${run.changed.length} 个文件` : "未改文件"].join("，");

/** Everything said in the task that is not in the session of `seat`. */
function entries({ host, runs, items }: Talk, seat: RunView, group: string): Entry[] {
  const found: Entry[] = [], replied = new Set(items.flatMap(item => item.kind === "reply" && !item.error ? [item.id] : []));
  const heard = (item: Said) => item.run === seat.id && replied.has(`${item.id}-reply`);
  const groups = new Set([group, ...items.flatMap(item => item.kind === "user" && item.aside && heard(item) ? [item.aside.group] : [])]);
  const tasks = new Set(items.flatMap(item => item.kind === "task" && item.run === seat.id ? [item.text] : []));
  for (const item of items) {
    if (item.kind === "running") continue;
    if (item.kind === "result") {
      found.push({ key: `result ${item.at}`, label: `${hostName(host)} 的结论`, text: item.text });
      continue;
    }
    const run = runs.find(({ id }) => id === item.run)!, who = label(run), own = run.id === seat.id;
    if (item.kind === "task" && !tasks.has(item.text)) {
      tasks.add(item.text);
      found.push({ key: item.id, label: `${hostName(host)} 发给 ${who} 的任务`, text: item.text });
    } else if (item.kind === "answer" && !own) {
      found.push({ key: item.id, label: `${who} 的回答（${[sceneName(run.scene), outcome(run)].filter(Boolean).join("，")}）`,
        text: [item.text, run.changed.length && `改动的文件：\n${run.changed.map(file => `- ${file}`).join("\n")}`].filter(Boolean).join("\n\n") });
    } else if (item.kind === "user") {
      const key = item.aside?.group ?? item.id;
      if (!heard(item) && !groups.has(key)) {
        groups.add(key);
        found.push({ key, label: `用户发给 ${item.aside?.to ?? who} 的话`, text: item.text });
      }
      if (!own && item.state === "failed" && !items.some(({ id }) => id === `${item.id}-reply`)) {
        found.push({ key: `${item.id}-reply`, label: `${who} 没有答成：${item.error ?? "发送失败"}`, text: "" });
      }
    } else if (item.kind === "reply" && !own) {
      found.push({ key: item.id, label: item.error ? `${who} 没有答成：${item.error}` : `${who} 的回复`, text: item.text });
    }
  }
  return found;
}

/** The user joins the models that worked on a task. They answer one after another, and each is first told what it has not heard yet. */
class Conference {
  private readonly talking = new Map<string, State>();
  private closed = false;

  constructor(private readonly db: OfficeDb, private readonly window: OfficeWindow) {
    db.sqlite.exec(`CREATE TABLE IF NOT EXISTS conferences (task_id TEXT PRIMARY KEY, runs_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS conference_turns (id INTEGER PRIMARY KEY, turn_json TEXT NOT NULL)`);
    // Whoever was still waiting when the office ended was never asked. What the script has taken, it finishes by itself; the next question waits for that.
    for (const { id, turn_json } of db.all<{ id: number; turn_json: string }>("SELECT * FROM conference_turns ORDER BY id")) {
      const turn = JSON.parse(turn_json) as Turn;
      const { note } = turn;
      // Taken back before looking: the script may be picking it up right now.
      const back = !!note && window.work.takeBack(turn.run, note), state = note && !back ? window.work.progress(turn.run, note) : undefined;
      if (state === "sending") this.follow(turn.task, { title: PART, stopping: "", run: turn.run, left: 0, done: Promise.resolve() }, now => this.settle(id, { ...turn, note: note! }, now));
      else if (!state) this.skip(id, turn, "办公室已重新启动");
      else this.forget(id);
    }
  }

  /** One seat for each model of the library, held by its latest session. */
  private seats({ runs }: Talk) {
    const { makers } = this.window.library.read(), seats = new Map<string, RunView>();
    for (const run of runs) {
      const maker = makers.find(({ name, own }) => !own && name === makerName(run));
      // A run may carry the short name of its model, such as "opus".
      const model = maker?.models.find(id => id === run.model || id.split("-").includes(run.model));
      const seat = run.by ? `${run.provider} ${run.model}` : model;
      if (seat && run.can_reply && run.answered) seats.set(seat, run);
    }
    return [...seats.values()];
  }

  /** A new round of work ends the conference, since its models must not hear each other. */
  private open(talk: Talk) {
    const row = this.db.one<{ runs_json: string }>("SELECT runs_json FROM conferences WHERE task_id = ?", talk.id);
    if (!row) return false;
    const known = new Set(JSON.parse(row.runs_json) as string[]);
    return talk.runs.every(({ id }) => known.has(id));
  }

  private working = (talk: Talk) => talk.runs.some(run => run.status === "running");

  place(talk: Talk): TaskPlace | undefined {
    const seats = this.seats(talk), now = this.talking.get(talk.id);
    if (this.working(talk) || seats.length < 2) return undefined;
    if (!this.open(talk)) return now || talk.runs.some(run => run.busy) ? undefined : { action: { label: "转为会议", tool: "ui_conference" } };
    const speaking = seats.find(run => run.id === now?.run);
    return { action: { label: "退出会议", tool: "ui_conference" },
      note: [PART, speaking ? `${label(speaking)} 回答中` : seats.map(label).join("、"), now?.left ? `${now.left} 位等待` : ""].filter(Boolean).join(" · "),
      say: { tool: "ui_conference_say", waits: !!now, to: [{ id: ALL, label: "全体", note: "依次回答" }, ...seats.map(run => ({ id: run.id, label: label(run), note: standing(run) }))] },
      ...(now && !now.stopping ? { stop: { tool: "ui_conference_stop" } } : {}) };
  }

  private read = (task: string) => this.window.work.read(task, false);

  /** Enters the conference, or leaves it. */
  toggle(task: string) {
    const talk = this.read(task), place = this.place(talk);
    if (!place) throw new Error("本轮结束后才能转为会议");
    if (this.open(talk)) {
      this.stop(task);
      this.db.run("DELETE FROM conferences WHERE task_id = ?", task);
    } else this.db.run("INSERT INTO conferences VALUES (?, ?) ON CONFLICT(task_id) DO UPDATE SET runs_json = excluded.runs_json", task, JSON.stringify(talk.runs.map(({ id }) => id)));
  }

  /** `again` names a message that did not arrive; it is sent once more as part of the same question. */
  say(task: string, to: string, words: string, again?: string) {
    const talk = this.read(task), place = this.place(talk);
    if (!place?.say) throw new Error("会议已结束，请重新转为会议");
    if (place.say.waits) throw new Error("请等待回答结束后再发送");
    const seats = this.seats(talk).filter(run => to === ALL || run.id === to);
    if (!seats.length) throw new Error("该模型不在会议中");
    const first = again ? talk.items.find((item): item is Said => item.id === again && item.kind === "user")?.aside : undefined;
    if (again && (!first || talk.items.filter((item): item is Said => item.kind === "user" && item.run === to && item.aside?.group === first.group).at(-1)?.id !== again ||
      this.window.work.progress(to, again) !== "failed")) throw new Error("该消息已重新发送");
    const group = first?.group ?? randomUUID(), turns = seats.map((run): [number, Turn] => {
      const turn = { group, task, run: run.id, words, to: first?.to ?? (to === ALL ? "全体" : label(run)) };
      return [Number(this.db.run("INSERT INTO conference_turns (turn_json) VALUES (?)", JSON.stringify(turn)).lastInsertRowid), turn];
    });
    this.follow(task, { title: talk.title, stopping: "", left: turns.length, done: Promise.resolve() }, state => this.ask(turns, state));
  }

  /** Nothing else is said in the task until `work` is over. */
  private follow(task: string, state: State, work: (state: State) => Promise<void>) {
    this.talking.set(task, state);
    state.done = work(state).catch(error => console.error(error)).finally(() => this.talking.delete(task));
  }

  private live(task: string) {
    try {
      return this.open(this.read(task));
    } catch {
      // The record was moved away.
      return false;
    }
  }

  private async ask(turns: [number, Turn][], state: State) {
    for (const [id, turn] of turns) {
      if (!state.stopping && !this.live(turn.task)) state.stopping = "主控已开始新一轮";
      state.left--;
      if (state.stopping) {
        this.skip(id, turn, state.stopping);
        continue;
      }
      state.run = turn.run;
      // Written down first: should the office end right now, the message is found again.
      const note = randomUUID(), sent = { ...turn, note };
      this.db.run("UPDATE conference_turns SET turn_json = ? WHERE id = ?", JSON.stringify(sent), id);
      try {
        this.send(this.read(turn.task), sent);
      } catch (error) {
        this.skip(id, turn, (error as Error).message);
        continue;
      }
      await this.settle(id, sent, state);
    }
  }

  /** Waits until a message is answered, has failed, or is not worth waiting for any longer. */
  private async settle(id: number, turn: Turn & { note: string }, state: State) {
    const { work } = this.window, { run, note } = turn, began = Date.now();
    let asked = 0;
    for (;;) {
      await new Promise(done => setTimeout(done, LOOK_MS));
      const now = work.progress(run, note), late = Date.now() - began > REPLY_MS ? "回答超时" : "";
      const over = state.stopping || late || (now === "queued" && !this.live(turn.task) ? "主控已开始新一轮" : "");
      if (over && now === "queued" && work.takeBack(run, note)) return this.skip(id, turn, over);
      if (now === "sent" || now === "failed") return this.forget(id);
      // An office that closes lets the model finish, and looks again when it opens.
      if (this.closed) return;
      if (now === "queued") {
        try {
          work.press(run);
        } catch (error) {
          // The record could not be read at this moment; the next look tries again.
          console.error(error);
        }
      }
      if (state.stopping) {
        asked ||= Date.now();
        work.halt(run, note);
      }
      if (asked && Date.now() - asked > STOP_MS || late) {
        work.giveUp(run, note, state.stopping || late);
        return this.forget(id);
      }
    }
  }

  private send(talk: Talk, { group, run, words, to, note }: Turn & { note: string }) {
    const seat = talk.runs.find(({ id }) => id === run)!;
    const told = new Set(talk.items.flatMap(item => item.kind === "reply" && item.run === run && !item.error ? item.aside?.keys ?? [] : []));
    const fresh = entries(talk, seat, group).filter(({ key }) => !told.has(key));
    const context = [`会议由用户主持，参与者：${this.seats(talk).map(label).join("、")}，你是 ${label(seat)}。只讨论，不改文件。以下是你还没有看过的记录。`,
      ...fresh.length ? fresh.map(entry => `【${entry.label}】\n${entry.text}`.trim()) : ["没有新的记录。"]].join("\n\n");
    return this.window.work.send(run, words, context, { part: PART, group, to, brought: fresh.map(entry => entry.label), keys: fresh.map(entry => entry.key) } satisfies Aside, note);
  }

  private skip(id: number, { group, run, words, to }: Turn, reason: string) {
    try {
      this.window.work.unsent(run, words, reason, { part: PART, group, to, brought: [], keys: [] });
    } catch (error) {
      // The record may have been moved away meanwhile.
      console.error(error);
    }
    this.forget(id);
  }

  private forget(id: number) {
    this.db.run("DELETE FROM conference_turns WHERE id = ?", id);
  }

  stop(task: string) {
    const now = this.talking.get(task);
    if (now) now.stopping = "已停止";
  }

  busy() {
    return [...this.talking.values()].map(({ title }) => title);
  }

  async close() {
    this.closed = true;
    for (const now of this.talking.values()) now.stopping ||= "办公室已关闭";
    await Promise.all([...this.talking.values()].map(({ done }) => done));
  }
}

function panel(host: OfficeHost) {
  const tools = new Map<string, PanelTool>(), now = () => host.running<Conference>(ID);
  const task = z.object({ task_id: z.string().min(1) });
  const add = <S extends z.ZodObject>(name: string, description: string, schema: S, run: (input: z.output<S>) => void) => {
    tools.set(name, { description, schema, run: input => {
      const given = input as unknown as z.output<S> & { task_id: string };
      run(given);
      return host.placed!(host.window().work.read(given.task_id));
    } });
  };
  add("ui_conference", "转为会议，或退出会议。", task, a => now().toggle(a.task_id));
  add("ui_conference_say", "在会议中发言。", task.extend({ to: z.string().min(1), text: z.string().trim().min(1).max(20_000, "消息过长"), again: z.uuid().optional() }), a => now().say(a.task_id, a.to, a.text, a.again));
  add("ui_conference_stop", "停止当前回答，不再继续提问。", task, a => now().stop(a.task_id));
  return tools;
}

export const conference: Component<Conference> = {
  id: ID, name: "会议", about: "把任务转为多方会谈", api: COMPONENT_API,
  start: ({ db, window }) => new Conference(db, window),
  stop: running => running.close(),
  tools: () => new Map(),
  panel,
  task: (running, talk) => running.place(talk),
  busy: running => running.busy(),
};
