import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { stamp, type OfficeDb } from "./db.js";

const MAX_RUNS = 300, MAX_BYTES = 2_000_000;
/** After this long without a word from the host, a task counts as over even though nobody wrote a conclusion. */
const IDLE_MS = 2 * 60 * 60_000;
/** A message may wait this long for the program that should pick it up before the office asks again. */
const PICKUP_MS = 4000;
const GIT_MS = 5000;
/** Minutes without news after which a record is only read again once its files have changed. */
export const LAZY = [15, 30, 60] as const;
export const LAYOUTS = ["outline", "summary"] as const;
export type Layout = (typeof LAYOUTS)[number];

export type RunStatus = "running" | "done" | "failed" | "stopped";
/** run.json, as the skill's own script writes it. Anything may be missing. */
interface RunFile {
  run_id: string; task_id: string; title?: string; scene?: string; provider?: string; model?: string; effort?: string; host?: string;
  reason?: string; project?: string; writable?: boolean; pid?: number; started: string; ended?: string; status: RunStatus;
  error?: string; changed?: string[]; can_reply?: boolean; script?: string; python?: string;
  /** The component that made this record and goes on with it, instead of a script. */
  by?: string; paths?: string[]; cost?: number;
  /** Made when a model joined the conference of a task that it was never handed. Holds nothing but that conversation. */
  joined?: boolean;
}
interface Turn { id: string; time: string; role: "user" | "model"; text: string; seconds?: number; error?: string; from?: string }
type NoteState = "queued" | "sending" | "sent" | "failed" | "cancelled";
interface Note { id: string; time: string; text: string; state: NoteState; error?: string; /** "office" where the office itself wrote it. */ from?: string; /** When a failed one was given up. */ ended?: number }
/** A record that has been without news for a while, as it was last read. */
interface Kept { mark: string; run: RunFile; last: number; notes: Note[]; texts: Map<string, string> }
/** Kept beside a message that a component sent: where it stands in the conversation, and what the model was told along with it. */
export interface Aside {
  /** Heading of the step that holds these messages. */
  part: string;
  /** The same for one message sent to several models, and to whom it went. */
  group: string; to: string;
  /** What was passed on, as the page lists it, and by keys that only the component understands. */
  brought: string[]; keys: string[];
  /** The discussion it belongs to, if that goes on by itself, and which round of it. */
  meeting?: string; round?: number;
}
/** What the script is told about a message besides its words. */
export interface SendOptions {
  /** Written by the office, not by the user. */
  from?: "office";
  /** Where the model works for this message instead of the project, and whether it may change files there. */
  workspace?: string; writable?: boolean;
}

export interface RunView {
  id: string; scene: string | null; provider: string; model: string; reason: string | null; writable: boolean;
  started: string; ended: string | null; status: RunStatus; error: string | null; changed: string[]; can_reply: boolean;
  /** When the task itself was answered. The script may still be passing on messages after that. */
  answered: string | null;
  /** Busy with the task itself or with an earlier message, so that the next one has to wait. */
  busy: boolean;
  /** Made by a component: which one, where the model may write, and what it cost in yuan. */
  by?: string; paths?: string[]; cost?: number;
  /** Only joined the conference, and was never handed the task. */
  joined?: boolean;
}
export type WorkItem =
  | { kind: "task"; id: string; run: string; at: string; text: string; full: string | null }
  | { kind: "answer"; id: string; run: string; at: string; text: string }
  | { kind: "running"; id: string; run: string; at: string }
  | { kind: "user"; id: string; run: string; at: string; text: string; state: NoteState; error: string | null; aside?: Aside; from?: string }
  | { kind: "reply"; id: string; run: string; at: string; text: string; seconds: number | null; error: string | null; aside?: Aside }
  | { kind: "result"; id: string; at: string; text: string };
export interface TaskRow {
  id: string; title: string; host: string | null; project: string | null; started: string; at: string;
  state: "running" | "waiting" | "finished" | "quiet"; seen: boolean; lead: string;
  stages: string[]; working: { provider: string; model: string; scene: string | null; answered: boolean }[]; models: number;
}

export type Talk = ReturnType<Work["read"]>;

/** A single folder or file name, never a path. */
const isName = (name: unknown): name is string => typeof name === "string" && name.length <= 160 && !/[\\/:*?"<>|\0-\x1f]/.test(name) && !/^\.+$/.test(name);
const text = (path: string) => {
  try {
    return statSync(path).size > MAX_BYTES ? "内容过长，请直接打开文件" : readFileSync(path, "utf8").replace(/^\uFEFF/, "").trim();
  } catch {
    return "";
  }
};
const json = <T>(path: string): T | undefined => {
  try {
    return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")) as T;
  } catch {
    // Gone, or being written at this moment; the next look sees it.
    return undefined;
  }
};
const list = (path: string) => {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
};
export const alive = (pid: number | undefined) => {
  if (!pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};
const time = (at: string | undefined) => Date.parse(at ?? "") || 0;
const plainLine = (markdown: string) => markdown.split(/\r?\n/).map(line => line.trim()).filter(line => line && !/^(#|---|\||```|<)/.test(line))[0]
  ?.replace(/^[-*]\s+/, "").replace(/\*\*|`/g, "").slice(0, 120) ?? "";

/**
 * The work that a skill hands out on its own. Its script leaves one folder per call; the office only reads them, and answers
 * with two kinds of files: a message for the model, and a request to stop. Without the office the script does the same work.
 */
export class Work {
  private readonly asked = new Map<string, number>();
  private readonly git = new Map<string, { at: number; files: string[] }>();
  private readonly kept = new Map<string, Kept>();
  private readonly results = new Map<string, { at: string; text: string }>();

  /** How a component starts its own program for a message to one of its records. */
  readonly answerers = new Map<string, (run: string) => ChildProcess>();

  constructor(private readonly db: OfficeDb, readonly folder: string, private readonly now = Date.now) {
    db.sqlite.exec("CREATE TABLE IF NOT EXISTS seen_tasks (id TEXT PRIMARY KEY, at TEXT NOT NULL)");
    db.sqlite.exec("CREATE TABLE IF NOT EXISTS asides (id TEXT PRIMARY KEY, aside_json TEXT NOT NULL)");
  }

  private dir(run: string) {
    return join(this.folder, "runs", run);
  }

  private runs(): RunFile[] {
    const before = this.now() - this.lazy * 60_000;
    return list(join(this.folder, "runs")).filter(isName).sort().slice(-MAX_RUNS).flatMap(name => {
      const old = this.kept.get(name), mark = this.mark(name);
      if (old && old.mark === mark && old.last < before) return [old.run];
      this.kept.delete(name);
      const run = json<RunFile>(join(this.dir(name), "run.json"));
      if (!run || !isName(run.task_id) || !time(run.started)) return [];
      // A program that was killed cannot say so itself.
      const lost = run.status === "running" && !alive(run.pid);
      const found: RunFile = { ...run, run_id: name, ...(lost ? { status: "failed" as const, error: "程序意外结束" } : {}) };
      const notes = this.notes(name), last = this.last(found);
      if (found.status !== "running" && last < before && !notes.some(({ state }) => state === "queued" || state === "sending")) this.kept.set(name, { mark, run: found, last, notes, texts: new Map() });
      return [found];
    });
  }

  get lazy() {
    return Number(this.db.setting("lazy_minutes", "30"));
  }

  set lazy(minutes: number) {
    this.db.setSetting("lazy_minutes", String(minutes));
  }

  get layout(): Layout {
    return this.db.setting("work_layout", "outline") === "summary" ? "summary" : "outline";
  }

  set layout(mode: Layout) {
    this.db.setSetting("work_layout", mode);
  }

  /** Changes whenever the script or the office has written to a record: each message ends with a renamed file in the inbox. */
  private mark(run: string) {
    return ["run.json", "inbox"].map(name => this.written(join(this.dir(run), name))).join();
  }

  private last(run: RunFile) {
    return this.kept.get(run.run_id)?.last ?? Math.max(time(run.started), time(run.ended), time(this.turns(run.run_id).at(-1)?.time),
      ...this.notes(run.run_id).map(note => note.ended ?? 0));
  }

  private text(run: string, name: string) {
    const texts = this.kept.get(run)?.texts, path = join(this.dir(run), name);
    if (!texts) return text(path);
    if (!texts.has(name)) texts.set(name, text(path));
    return texts.get(name)!;
  }

  private find(id: string) {
    const run = isName(id) ? this.runs().find(({ run_id }) => run_id === id) : undefined;
    if (!run) throw new Error("派活记录不存在或已移走");
    return run;
  }

  private notes(run: string): Note[] {
    return list(join(this.dir(run), "inbox")).flatMap(name => {
      const [, id, state = "queued"] = /^([\w-]+)(?:\.(sending|sent|failed|cancelled))?\.json$/.exec(name) ?? [];
      const note = id && json<Omit<Note, "state">>(join(this.dir(run), "inbox", name));
      return note ? [{ ...note, id, state: state as NoteState, ...(state === "failed" ? { ended: this.written(join(this.dir(run), "inbox", name)) } : {}) }] : [];
    }).sort((a, b) => time(a.time) - time(b.time));
  }

  private written(path: string) {
    try {
      return statSync(path).mtimeMs;
    } catch {
      return 0;
    }
  }

  private aside(id: string) {
    const row = this.db.one<{ aside_json: string }>("SELECT aside_json FROM asides WHERE id = ?", id);
    return row ? { aside: JSON.parse(row.aside_json) as Aside } : {};
  }

  private turns(run: string): Turn[] {
    return this.text(run, "turns.jsonl").split("\n").flatMap(line => {
      try {
        return line ? [JSON.parse(line) as Turn] : [];
      } catch {
        return [];
      }
    });
  }

  private answered(run: RunFile) {
    try {
      const at = statSync(join(this.dir(run.run_id), "answer.md")).mtimeMs;
      // Copied or restored files carry a later date than the run itself.
      return new Date(Math.max(time(run.started), run.status === "running" ? at : Math.min(at, time(run.ended) || at))).toISOString();
    } catch {
      return undefined;
    }
  }

  private result(task: string) {
    const path = join(this.folder, "tasks", task, "result.md");
    try {
      const at = statSync(path).mtime.toISOString();
      if (this.results.get(task)?.at !== at || this.now() - time(at) < this.lazy * 60_000) this.results.set(task, { at, text: text(path) });
      return this.results.get(task);
    } catch {
      return undefined;
    }
  }

  private row(id: string, runs: RunFile[], seen: Map<string, string>): TaskRow {
    const working = runs.filter(run => run.status === "running"), result = this.result(id), handed = runs.filter(run => !run.joined);
    // What is said by whoever only joined the conference is news, but does not put the work back in progress.
    const last = Math.max(...runs.map(run => this.last(run))), handedLast = Math.max(...handed.map(run => this.last(run)));
    const over = result && time(result.at) >= Math.max(...handed.map(run => time(run.started)));
    const at = new Date(over ? Math.max(last, time(result.at)) : last).toISOString();
    const state = working.length ? "running" : over ? "finished" : this.now() - handedLast > IDLE_MS ? "quiet" : "waiting";
    const titled = runs.find(run => run.title);
    return { id, title: titled?.title ?? (plainLine(this.text(runs[0].run_id, "task.md")).slice(0, 30) || id),
      host: handed.at(-1)!.host ?? null, project: handed.at(-1)!.project ?? null, started: runs[0].started, at, state, seen: (seen.get(id) ?? "") >= at,
      lead: over ? plainLine(result.text) : "", stages: [...new Set(handed.map(run => run.scene).filter(scene => !!scene))] as string[],
      working: working.map(run => ({ provider: run.provider ?? "", model: run.model ?? run.provider ?? "", scene: run.scene ?? null, answered: !!this.answered(run) })), models: new Set(runs.map(run => run.model)).size };
  }

  private grouped() {
    const tasks = new Map<string, RunFile[]>();
    for (const run of this.runs()) tasks.set(run.task_id, [...tasks.get(run.task_id) ?? [], run]);
    for (const [id, runs] of tasks) {
      runs.sort((a, b) => time(a.started) - time(b.started));
      // The work itself was moved away, or is too long ago.
      if (runs.every(run => run.joined)) tasks.delete(id);
    }
    return tasks;
  }

  private seen() {
    return new Map(this.db.all<{ id: string; at: string }>("SELECT * FROM seen_tasks").map(({ id, at }) => [id, at]));
  }

  list(): TaskRow[] {
    const seen = this.seen();
    return [...this.grouped()].map(([id, runs]) => this.row(id, runs, seen)).sort((a, b) => b.at.localeCompare(a.at));
  }

  setSeen(id: string | undefined, seen = true) {
    for (const task of this.list().filter(task => (id === undefined || task.id === id) && (task.state === "finished" || task.state === "quiet"))) {
      if (seen) this.db.run("INSERT INTO seen_tasks VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET at = excluded.at", task.id, task.at);
      else this.db.run("DELETE FROM seen_tasks WHERE id = ?", task.id);
    }
  }

  /** The files a model has changed so far, as git sees them. The skill only lets it start on a clean tree. */
  private touched(project: string) {
    const known = this.git.get(project);
    if (!known || this.now() - known.at > GIT_MS) {
      this.git.set(project, { at: this.now(), files: known?.files ?? [] });
      execFile("git", ["-c", "core.fsmonitor=false", "-c", "core.quotepath=false", "status", "--porcelain"],
        { cwd: project, timeout: GIT_MS, windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } },
        (error, out) => { if (!error) this.git.set(project, { at: this.now(), files: out.split("\n").filter(Boolean).map(line => line.slice(3)) }); });
    }
    return this.git.get(project)!.files;
  }

  /** Nothing of a task that was kept is shown again. */
  private forget(task: string) {
    for (const [name, { run }] of this.kept) if (run.task_id === task) this.kept.delete(name);
    this.results.delete(task);
  }

  /** `opened` tells that the user has just come to the task, so that nothing kept is shown. */
  read(id: string, opened = false) {
    if (opened) this.forget(id);
    const runs = this.grouped().get(id);
    if (!runs) throw new Error("任务记录不存在或已移走");
    const items: (WorkItem & { order: number })[] = [], views: RunView[] = [];
    const aside = (note: string) => this.aside(note);
    for (const run of runs) {
      const own = run.run_id, notes = this.kept.get(own)?.notes ?? this.notes(own), turns = this.turns(own);
      const answered = run.joined ? run.ended ?? run.started : this.answered(run), running = run.status === "running" && !answered, ended = answered ?? (running ? undefined : run.ended);
      views.push({ id: own, scene: run.scene ?? null, provider: run.provider ?? "", model: run.model ?? run.provider ?? "", reason: run.reason || null,
        writable: !!run.writable, started: run.started, ended: ended ?? null, answered: answered ?? null, status: run.status, error: run.error ?? null,
        changed: run.status === "running" && run.writable && run.project && !run.by ? this.touched(run.project) : run.changed ?? [], can_reply: run.can_reply !== false,
        busy: run.status === "running" || notes.some(note => note.state === "sending" || note.state === "queued"),
        ...(run.by ? { by: run.by, paths: run.paths ?? [], cost: run.cost } : {}), ...(run.joined ? { joined: true } : {}) });
      const brief = this.text(own, "brief.md"), task = this.text(own, "task.md") || brief;
      if (!run.joined) items.push({ kind: "task", id: `${own}-task`, run: own, at: run.started, text: task, full: brief && brief !== task ? brief : null, order: time(run.started) });
      const end = time(ended) || time(run.started);
      if (run.joined) {
        // Neither a task nor an answer to it, only what is said below.
      } else if (running) items.push({ kind: "running", id: `${own}-answer`, run: own, at: run.started, order: this.now() });
      else items.push({ kind: "answer", id: `${own}-answer`, run: own, at: ended ?? run.started, text: this.text(own, "answer.md"), order: end });
      // A message typed while the model was busy belongs after the answer it waited for.
      const after = (at: string) => running ? this.now() + 1 : Math.max(time(at), end + 1);
      const told = new Set<string>();
      // The script notes the message down before the model has answered it.
      const pending = new Set(notes.filter(note => note.state === "sending" && !turns.some(turn => turn.role === "model" && turn.id === note.id)).map(note => note.id));
      // The program ended after it had noted the message down, and never answered.
      const cut = new Map(notes.filter(note => note.state === "failed" && !turns.some(turn => turn.role === "model" && turn.id === note.id)).map(note => [note.id, note.error ?? null]));
      // A component's own program does not write down who a message is from, but the message itself says so.
      const office = new Set([...turns, ...notes].filter(({ from }) => from === "office").map(({ id }) => id)), from = (id: string) => office.has(id) ? { from: "office" } : {};
      for (const turn of turns) {
        if (turn.role === "user") told.add(turn.id);
        items.push(turn.role === "user"
          ? { kind: "user", id: turn.id, run: own, at: turn.time, text: turn.text, state: pending.has(turn.id) ? "sending" : cut.has(turn.id) ? "failed" : "sent", error: cut.get(turn.id) ?? null, ...aside(turn.id), ...from(turn.id), order: after(turn.time) }
          : { kind: "reply", id: `${turn.id}-reply`, run: own, at: turn.time, text: turn.text, seconds: turn.seconds ?? null, error: turn.error ?? null, ...aside(turn.id), order: after(turn.time) + 1 });
      }
      for (const note of notes) {
        if (told.has(note.id) || note.state === "cancelled") continue;
        items.push({ kind: "user", id: note.id, run: own, at: note.time, text: note.text, state: note.state, error: note.error ?? null, ...aside(note.id), ...from(note.id), order: after(note.time) });
      }
    }
    const row = this.row(id, runs, this.seen()), result = this.result(id);
    if (result) items.push({ kind: "result", id: "result", at: result.at, text: result.text, order: time(result.at) });
    items.sort((a, b) => a.order - b.order);
    this.nudge(runs);
    return { ...row, runs: views, items: items.map(({ order, ...item }) => item as WorkItem) };
  }

  /** Leaves a message for a model. One that is still answering gets it right after; any other one answers at once. */
  say(runId: string, words: string) {
    this.send(runId, words);
    return this.read(this.find(runId).task_id);
  }

  /** `context` reaches the model together with the user's words, but is not one of them. */
  send(runId: string, words: string, context?: string, aside?: Aside, id: string = randomUUID(), opts: SendOptions = {}) {
    const run = this.find(runId);
    if (run.can_reply === false) throw new Error("该模型的会话无法继续");
    // A run that is still working may change files, and would pass the message on with that permission.
    if (aside && run.status === "running") throw new Error("该模型正在工作");
    if (run.status !== "running") this.starter(run);
    const inbox = join(this.dir(runId), "inbox"), path = join(inbox, `${id}.json`);
    if (!existsSync(inbox)) throw new Error("该记录不支持插话");
    if (aside) this.keep(id, aside);
    writeFileSync(`${path}.tmp`, JSON.stringify({ id, time: stamp(), text: words, context, ...opts }), "utf8");
    renameSync(`${path}.tmp`, path);
    // Looked at again: the run may have ended in between, and then nobody would pick the message up.
    const now = this.find(runId);
    if (now.status !== "running") this.answer(now);
    return id;
  }

  private keep(id: string, aside: Aside) {
    this.db.run("INSERT INTO asides VALUES (?, ?)", id, JSON.stringify(aside));
  }

  /** Notes down a message that is not going to be sent, so that the user sees why and can send it again. */
  unsent(runId: string, words: string, error: string, aside: Aside, from?: "office") {
    const id = randomUUID(), path = join(this.dir(runId), "inbox", `${id}.failed.json`);
    this.keep(id, aside);
    writeFileSync(`${path}.tmp`, JSON.stringify({ id, time: stamp(), text: words, error, from }), "utf8");
    renameSync(`${path}.tmp`, path);
  }

  /** Renaming settles who was first, the user or the script. */
  withdraw(runId: string, id: string) {
    const run = this.find(runId), path = join(this.dir(runId), "inbox", id);
    const note = this.notes(runId).find(note => note.id === id);
    if (note?.state !== "queued") throw new Error("已发送，无法撤回");
    try {
      renameSync(`${path}.json`, `${path}.cancelled.json`);
    } catch {
      throw new Error("已发送，无法撤回");
    }
    return { text: note.text, task: this.read(run.task_id) };
  }

  stop(runId: string) {
    const run = this.find(runId);
    if (run.status !== "running") throw new Error("该模型已经结束");
    writeFileSync(join(this.dir(runId), "stop"), "", "utf8");
    return this.read(run.task_id);
  }

  /** Takes a message back that nobody has read yet. Tells whether it was still there. */
  takeBack(runId: string, id: string) {
    const path = join(this.dir(runId), "inbox", id);
    try {
      renameSync(`${path}.json`, `${path}.cancelled.json`);
      return true;
    } catch {
      return false;
    }
  }

  /** How far a message has come, by its file alone, so that it is known however long the history is. */
  progress(runId: string, id: string): NoteState | undefined {
    const inbox = join(this.dir(runId), "inbox");
    return (["sent", "failed", "cancelled", "sending"] as const).find(state => existsSync(join(inbox, `${id}.${state}.json`))) ??
      (existsSync(join(inbox, `${id}.json`)) ? "queued" : undefined);
  }

  /** Starts the script again for a message that is still waiting. */
  press(runId: string) {
    this.answer(this.find(runId));
  }

  /** Closes a message whose reply nobody is working on any more. */
  giveUp(runId: string, id: string, error: string) {
    const path = join(this.dir(runId), "inbox", id), note = json<Note>(`${path}.sending.json`);
    if (!note) return;
    writeFileSync(`${path}.failed.json.tmp`, JSON.stringify({ id, time: note.time, text: note.text, error, from: note.from }), "utf8");
    renameSync(`${path}.failed.json.tmp`, `${path}.failed.json`);
    renameSync(`${path}.sending.json`, `${path}.taken`);
  }

  /** Ends the reply that is being given to a message. */
  halt(runId: string, id: string) {
    if (this.notes(runId).some(note => note.id === id && note.state === "sending")) writeFileSync(join(this.dir(runId), "stop"), "", "utf8");
  }

  /** The skill's own script continues the conversation, so its guards apply here too. */
  private command(run: RunFile) {
    const { script = "", python = "python" } = run;
    if (!/[\\/]skills[\\/][^\\/]+[\\/]scripts[\\/][\w-]+\.py$/.test(script) || /(^|[\\/])\.\.([\\/]|$)/.test(script) || !existsSync(script) ||
        !/^python[\d.]*(\.exe)?$/i.test(basename(python.replace(/\\/g, "/")))) throw new Error("找不到派活脚本，无法继续该会话");
    return { script, python };
  }

  /** The script that handed out the latest work of a task, if it can still be used. */
  scriptOf(taskId: string) {
    const run = [...this.grouped().get(taskId) ?? []].reverse().find(run => run.script && !run.by);
    try {
      return run && this.command(run);
    } catch {
      return undefined;
    }
  }

  /** Makes the record of a model that joins a task it was never handed. Its session begins with the first message. */
  seed(taskId: string, { provider, model, title, project }: { provider: string; model: string; title: string; project?: string | null }) {
    const found = this.scriptOf(taskId);
    if (!found) throw new Error("找不到派活脚本，无法邀请该模型");
    const started = stamp(), local = new Date(Date.parse(started) - new Date(started).getTimezoneOffset() * 60_000).toISOString();
    // Folders are sorted by name, together with those of the script, so they have to begin alike.
    const run_id = `${local.slice(0, 19).replace(/[-:]/g, "").replace("T", "-")}-${provider}-conf-${randomBytes(3).toString("hex")}`, path = join(this.dir(run_id), "run.json");
    mkdirSync(join(this.dir(run_id), "inbox"), { recursive: true });
    writeFileSync(`${path}.tmp`, `${JSON.stringify({ version: 1, run_id, task_id: taskId, title, scene: "conference", provider, model, effort: "medium", project, started, ended: started, status: "done",
      session_id: null, can_reply: true, joined: true, ...found }, null, 2)}\n`, "utf8");
    renameSync(`${path}.tmp`, path);
    this.forget(taskId);
    return run_id;
  }

  /** Starts a model that goes on with the work by itself. It leaves a record like any other work of the script. `prepare` writes its files, once nothing speaks against starting it. */
  async wake(taskId: string, { provider, model, title, project, reason }: { provider: string; model: string; title: string; project: string; reason: string }, prepare: () => { briefPath: string; reportPath: string }) {
    const found = this.scriptOf(taskId);
    if (!found) throw new Error("找不到派活脚本，无法唤起");
    if (!existsSync(project) || !statSync(project).isDirectory()) throw new Error(`项目目录不存在：${project}`);
    // Its record takes a moment to appear, and two at once would work on the same files.
    if (this.now() - (this.asked.get(taskId) ?? 0) < PICKUP_MS) throw new Error("刚刚唤起过，请稍候");
    this.asked.set(taskId, this.now());
    // With this set, the script would take the call for one from a model that it started itself.
    const { MULTI_MODEL_ACTIVE: _, ...env } = process.env;
    try {
      const { briefPath, reportPath } = prepare();
      const child = spawn(found.python, [found.script, "handoff", "--provider", provider, "--model", model, "--task-id", taskId, "--title", title, "--reason", reason,
        "--workdir", project, "--brief", briefPath, "--out", reportPath],
      { cwd: project, stdio: "ignore", detached: true, windowsHide: true, env: { ...env, MULTI_MODEL_HOME: this.folder } });
      await new Promise<void>((done, failed) => child.once("spawn", done).once("error", failed));
      child.unref();
    } catch (error) {
      this.asked.delete(taskId);
      throw new Error(`没有唤起：${(error as Error).message}`);
    }
  }

  /** Tells at once if nobody can go on with a record. */
  private starter(run: RunFile): () => ChildProcess {
    if (run.by) {
      const start = this.answerers.get(run.by);
      if (!start) throw new Error("供应商未开启，无法继续该会话");
      return () => start(run.run_id);
    }
    const { script, python } = this.command(run);
    return () => spawn(python, [script, "--reply", run.run_id], { cwd: run.project && existsSync(run.project) ? run.project : undefined,
      stdio: ["ignore", "ignore", "pipe"], windowsHide: true,
      env: { ...process.env, MULTI_MODEL_HOME: this.folder } });
  }

  private answer(run: RunFile) {
    if (this.now() - (this.asked.get(run.run_id) ?? 0) < PICKUP_MS) return;
    this.asked.set(run.run_id, this.now());
    const child = this.starter(run)();
    let errors = "";
    child.stderr!.setEncoding("utf8").on("data", chunk => { errors = (errors + chunk).slice(-2000); });
    const failed = (reason: string) => {
      for (const note of this.notes(run.run_id)) {
        if (note.state !== "queued" && note.state !== "sending") continue;
        const path = join(this.dir(run.run_id), "inbox", note.id);
        try {
          writeFileSync(`${path}.failed.json.tmp`, JSON.stringify({ id: note.id, time: note.time, text: note.text, error: reason, from: note.from }), "utf8");
          renameSync(`${path}.failed.json.tmp`, `${path}.failed.json`);
          renameSync(`${path}.${note.state === "queued" ? "" : "sending."}json`, `${path}.taken`);
        } catch {
          // Settled by the script after all.
        }
      }
    };
    child.on("error", error => failed(error.message));
    child.on("close", code => { if (code !== 0) failed(errors.trim().split("\n").at(-1) || "发送失败"); });
  }

  /** A message that nobody picked up, for instance because the run ended at that very moment. Those of a component are its own affair. */
  private nudge(runs: RunFile[]) {
    for (const run of runs) {
      if (run.status === "running" || this.kept.has(run.run_id)) continue;
      const notes = this.notes(run.run_id);
      if (notes.some(note => note.state === "sending")) continue;
      if (notes.some(note => note.state === "queued" && this.now() - time(note.time) > PICKUP_MS && !this.aside(note.id).aside)) {
        try {
          this.answer(run);
        } catch {
          // Shown as waiting; the user can take it back.
        }
      }
    }
  }
}
