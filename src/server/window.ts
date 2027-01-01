import { join } from "node:path";
import { Asks } from "./asks.js";
import type { OfficeDb } from "./db.js";
import { TaskReports } from "./export.js";
import { Inbox } from "./inbox.js";
import { Library } from "./library.js";
import { Progress, type Place } from "./progress.js";
import { Notes } from "./notes.js";
import { locate } from "./talk.js";
import { Work, type TaskRow } from "./work.js";

const SWEEP_MS = 15_000;

export interface WindowFolders {
  reportsDir: string;
  /** Where the files shared by all tasks are kept. */
  notesDir?: string;
  /** Where a skill that hands out work leaves its records. */
  workDir?: string;
}

/** The part of the office that is always there: what the models are doing, what waits for the user, and what is left to read. */
export class OfficeWindow {
  readonly work: Work;
  readonly inbox: Inbox;
  readonly notes: Notes;
  readonly library: Library;
  readonly asks: Asks;
  readonly reports: TaskReports;
  readonly progress: Progress;
  private sweeping?: ReturnType<typeof setInterval>;
  private failure = "";

  constructor(readonly db: OfficeDb, { reportsDir, notesDir = join(db.dataDir, "notes"), workDir = join(db.dataDir, "work") }: WindowFolders) {
    this.work = new Work(db, workDir);
    this.progress = new Progress(db);
    this.asks = new Asks(db);
    this.reports = new TaskReports(db, this.work, this.asks, reportsDir);
    // A task is in the list already, so its report is not listed beside it.
    this.inbox = new Inbox(db, reportsDir, () => this.reports.files());
    this.notes = new Notes(notesDir);
    this.library = new Library(workDir, db.dataDir);
  }

  /** Reports are written whether or not anyone is looking at the page. */
  start() {
    this.save();
    this.sweeping = setInterval(() => this.save(), SWEEP_MS);
    this.sweeping.unref();
  }

  stop() {
    clearInterval(this.sweeping);
  }

  private save() {
    try {
      this.reports.sweep();
      this.failure = "";
    } catch (error) {
      const { message } = error as Error;
      if (message !== this.failure) console.error(`任务没有存入报告目录：${message}`);
      this.failure = message;
    }
  }

  lists() {
    // The same report saved twice is shown once; the list begins with the latest.
    const known = new Set<string>(), reports = this.inbox.list().filter(({ title, lead, size }) => {
      const key = JSON.stringify([title, lead, size]);
      return !known.has(key) && !!known.add(key);
    });
    const read = this.progress.all(), at = (id: string, version: string) => {
      const row = read.get(id);
      return row?.version === version ? row.at : null;
    };
    return { reports: reports.map(report => ({ ...report, read: report.seen ? null : at(`report:${report.id}`, report.at) })),
      // Whoever opens a task from the first page reads how it went, not only what came of it.
      tasks: this.work.list().map(task => ({ ...task, read: task.seen ? null : at(`task:${task.id}`, task.at) ?? at(`process:${task.id}`, task.at) })) };
  }

  /** Notes down how far the user has read, or that they are through. `version` is what they had before them: if it has changed since, this says nothing about the new one. */
  reading(id: string, version: string, at: number, done: boolean, place?: Place) {
    const [, kind, key] = /^(report|task|process):([\s\S]+)$/.exec(id) ?? [];
    const now = kind === "report" ? this.inbox.list().find(({ id }) => id === key) : this.work.list().find(({ id }) => id === key);
    if (!kind || now?.at !== version) return;
    if (done) this.setSeen(`${kind === "process" ? "task" : kind}:${key}`, true);
    // Through with what came of it, the user may still be in the middle of how it went.
    if (at < 1 && (!done || kind === "process")) this.progress.save(id, version, at, place);
    else this.progress.drop(id);
  }

  /** Without an id, everything. */
  setSeen(id: string | undefined, seen: boolean) {
    const [, kind, key] = /^(report|task):([\s\S]+)$/.exec(id ?? "") ?? [];
    if (id !== undefined && !kind) return;
    if (kind !== "report") this.work.setSeen(key, seen);
    if (kind !== "task") this.inbox.setSeen(key, seen);
    for (const entry of this.progress.all().keys()) if (id === undefined ? !entry.startsWith("process:") : entry === id || !seen && entry === `process:${key}`) this.progress.drop(entry);
  }

  brief() {
    return { folder: this.notes.folder, rules: this.notes.brief("rules"), preferences: this.notes.brief("preferences") };
  }

  /** Where a question comes from, as far as the record of its task tells. */
  source(taskId: string | null | undefined, quote: string | null | undefined) {
    if (!taskId || !quote) return undefined;
    try {
      return locate(this.work.read(taskId, false), quote);
    } catch {
      // The record is gone, and the question stands without it.
      return undefined;
    }
  }

  overview(tasks: readonly TaskRow[] = this.work.list()) {
    const names = new Map(tasks.map(task => [task.id, task.title]));
    return { asks: this.asks.list().map(ask => ({ ...ask, task: ask.task_id ? names.get(ask.task_id) ?? null : null, source: this.source(ask.task_id, ask.quote) ?? null })),
      library: this.library.read() };
  }
}
