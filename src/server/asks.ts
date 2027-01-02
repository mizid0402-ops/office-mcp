import { randomUUID } from "node:crypto";
import { stamp, type OfficeDb } from "./db.js";

const LOOK_MS = 250;

interface Row {
  id: string; task_id: string | null; question: string; options_json: string; recommended: number | null; host: string | null;
  at: string; status: "open" | "answered" | "withdrawn"; answer: string | null; answered_at: string | null;
  quote: string | null; urgent: number; advice: string | null;
}

/** What can be chosen, and what comes of it. */
export interface Option { text: string; effect?: string }

export interface Ask {
  id: string; task_id: string | null; question: string; options: Option[]; recommended: number | null; host: string | null; at: string;
  /** Why, and when not. What is recommended is never shown without it. */
  advice: string | null;
  /** The words that led to the question, as they stand in the record of the task. */
  quote: string | null;
}

/** What the user has settled. */
export interface Decision { id: string; task_id: string | null; question: string; answer: string; host: string | null; at: string }

/** Questions that the tool in charge puts to the user. It waits here for the answer, or comes back for it later. */
export class Asks {
  private readonly waiting = new Map<string, number>();

  constructor(private readonly db: OfficeDb) {
    db.sqlite.exec(`CREATE TABLE IF NOT EXISTS asks (id TEXT PRIMARY KEY, task_id TEXT, question TEXT NOT NULL, options_json TEXT NOT NULL,
      recommended INTEGER, host TEXT, at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', answer TEXT, answered_at TEXT, quote TEXT, urgent INTEGER NOT NULL DEFAULT 0, advice TEXT)`);
    const columns = new Set(db.all<{ name: string }>("PRAGMA table_info(asks)").map(({ name }) => name));
    if (!columns.has("quote")) db.sqlite.exec("ALTER TABLE asks ADD COLUMN quote TEXT");
    if (!columns.has("advice")) db.sqlite.exec("ALTER TABLE asks ADD COLUMN advice TEXT");
    if (!columns.has("urgent")) db.sqlite.exec("ALTER TABLE asks ADD COLUMN urgent INTEGER NOT NULL DEFAULT 0");
  }

  private row(id: string) {
    const row = this.db.one<Row>("SELECT * FROM asks WHERE id = ?", id);
    if (!row) throw new Error("问题不存在");
    return row;
  }

  /** The most urgent first. The order is all the user sees of it. */
  list(): Ask[] {
    return this.db.all<Row>("SELECT * FROM asks WHERE status = 'open' ORDER BY urgent DESC, at, rowid").map(({ id, task_id, question, options_json, recommended, host, at, quote, advice }) =>
      ({ quote, advice, id, task_id, question, options: (JSON.parse(options_json) as (string | Option)[]).map(option => typeof option === "string" ? { text: option } : option), recommended, host, at }));
  }

  /** In the order the user settled them; all of them, or those of one task. */
  decided(task?: string): Decision[] {
    return this.db.all<Row>(`SELECT * FROM asks WHERE status = 'answered'${task === undefined ? "" : " AND task_id = ?"} ORDER BY answered_at, rowid`, ...task === undefined ? [] : [task])
      .map(({ id, task_id, question, answer, host, answered_at }) => ({ id, task_id, question, answer: answer!, host, at: answered_at! }));
  }

  put(ask: { question: string; options: Option[]; recommended?: number; advice?: string; task_id?: string; quote?: string; urgent?: boolean; host: string | null }) {
    if (ask.recommended !== undefined && ask.recommended >= ask.options.length) throw new Error("recommended 超出选项范围");
    if (ask.recommended !== undefined && !ask.advice) throw new Error("填写 recommended 时，请在 advice 里写明理由和什么情况下应选另一项");
    const id = randomUUID();
    this.db.run("INSERT INTO asks (id, task_id, question, options_json, recommended, host, at, quote, urgent, advice) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id, ask.task_id ?? null, ask.question, JSON.stringify(ask.options), ask.recommended ?? null, ask.host, stamp(), ask.quote ?? null, Number(ask.urgent ?? false), ask.advice ?? null);
    return id;
  }

  /** Comes back once the user has settled all of them, or when the time is up. The tool may ask again with the same ids. */
  async wait(ids: readonly string[], seconds: number): Promise<{ ask_id: string; question: string; status: Row["status"]; answer: string | null }[]> {
    const open = () => ids.some(id => this.row(id).status === "open");
    open();
    for (const id of ids) this.waiting.set(id, (this.waiting.get(id) ?? 0) + 1);
    try {
      for (const end = Date.now() + seconds * 1000; open() && Date.now() < end;) await new Promise(done => setTimeout(done, LOOK_MS));
    } finally {
      for (const id of ids) {
        const others = this.waiting.get(id)! - 1;
        if (others) this.waiting.set(id, others);
        else this.waiting.delete(id);
      }
    }
    return ids.map(id => this.row(id)).map(({ id, question, status, answer }) => ({ ask_id: id, question, status, answer }));
  }

  /** Tells whether someone is there to act on the answer right away. */
  answer(id: string, answer: string) {
    if (this.row(id).status !== "open") throw new Error("该问题已处理");
    this.db.run("UPDATE asks SET status = 'answered', answer = ?, answered_at = ? WHERE id = ?", answer, stamp(), id);
    return { waiting: (this.waiting.get(id) ?? 0) > 0 };
  }

  withdraw(id: string) {
    if (this.row(id).status === "open") this.db.run("UPDATE asks SET status = 'withdrawn' WHERE id = ?", id);
    return { ask_id: id, status: this.row(id).status };
  }
}
