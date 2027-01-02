import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Asks, Decision } from "./asks.js";
import { stamp, type OfficeDb } from "./db.js";
import { arranged, guideTitle, hostName, label, resultText, stepNote, steps, stepTitle } from "./talk.js";
import type { TaskRow, Work } from "./work.js";

/** What goes into the name of a file whose author the reading list shows. */
const SOURCE = "多模型";

const two = (value: number) => String(value).padStart(2, "0");
const plainName = (title: string) => title.replace(/[\\/:*?"<>|_\0-\x1f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 40).replace(/[. ]+$/, "") || "任务";

const oneLine = (text: string) => text.replace(/\s*\r?\n\s*/g, " ").trim();

/** Headings inside a message move below the heading of the message itself. */
function nested(markdown: string, below: number) {
  let code = false;
  return markdown.split("\n").map(line => {
    if (/^\s*(```|~~~)/.test(line)) code = !code;
    return code ? line : line.replace(/^(#{1,6})(?=\s)/, marks => "#".repeat(Math.min(6, marks.length + below)));
  }).join("\n");
}

/** One task as a report: what came of it first, then everything that was said. */
export function taskReport(talk: ReturnType<Work["read"]>, decided: readonly Decision[] = []) {
  const host = hostName(talk.host), result = talk.items.find(item => item.kind === "result");
  // A reading list takes the first paragraph for its summary.
  const parts = [`# ${talk.title}`, result ? resultText(result.text) : "本任务没有写结论。",
    ...decided.length ? ["## 定论", decided.map(({ question, answer }) => `- ${oneLine(question)}：${oneLine(answer)}`).join("\n")] : [], "---"];
  for (const step of steps(talk)) {
    if (step.kind === "result") continue;
    const note = stepNote(step);
    parts.push(`## ${step.kind === "round" ? `${step.number}. ` : ""}${stepTitle(step)}${note ? `（${note}）` : ""}`);
    for (const { item, to, again } of arranged(step)) {
      if (item.kind === "result" || item.kind === "running") continue;
      const run = talk.runs.find(run => run.id === item.run)!, who = label(run);
      if (item.kind === "task") parts.push(`### ${host} 发给 ${(to ?? [run]).map(label).join("、")}`, nested(item.text || "未记录任务内容", 3));
      else if (item.kind === "user") {
        if (item.from === "office") parts.push(...again ? [] : [`### ${guideTitle(item)}`]);
        else if (!again) parts.push(`### 用户发给 ${item.aside?.to ?? who}`, item.text);
        if (item.state === "failed") parts.push(item.aside ? `（${who} 没有收到：${item.error ?? "发送失败"}）` : "（发送失败）");
      }
      else {
        const halted = item.kind === "reply" ? item.error : run.status === "failed" ? run.error || "回答失败" : run.status === "stopped" ? "已停止" : null;
        parts.push(`### ${who}${item.kind === "reply" ? " 回复" : ""}`, ...(halted ? [`（${halted}）`] : []), ...(item.text ? [nested(item.text, 3)] : []));
        if (item.kind === "answer" && run.changed.length) parts.push(`改动的文件：\n\n${run.changed.map(file => `- \`${file}\``).join("\n")}`);
      }
    }
  }
  return `${parts.map(part => part.trim()).join("\n\n")}\n`;
}

interface Row { task_id: string; file: string; at: string }

/** Finished tasks go to the reports folder, one file each, written again when a task goes on. */
export class TaskReports {
  constructor(private readonly db: OfficeDb, private readonly work: Work, private readonly asks: Asks, private readonly folder: string) {
    db.sqlite.exec("CREATE TABLE IF NOT EXISTS task_reports (task_id TEXT PRIMARY KEY, file TEXT NOT NULL, at TEXT NOT NULL)");
    // What was over before the office kept reports stays as it is.
    if (!db.setting("reports_since", "")) db.setSetting("reports_since", stamp());
  }

  /** The reports as the reading list names them. */
  files(): Set<string> {
    return new Set(this.db.all<Row>("SELECT * FROM task_reports").map(({ file }) => file));
  }

  sweep(tasks: readonly TaskRow[] = this.work.list()) {
    const since = this.db.setting("reports_since", ""), known = new Map(this.db.all<Row>("SELECT * FROM task_reports").map(row => [row.task_id, row]));
    const decided = new Map<string, Decision[]>();
    for (const decision of this.asks.decided()) if (decision.task_id) decided.set(decision.task_id, [...decided.get(decision.task_id) ?? [], decision]);
    for (const task of tasks) {
      const row = known.get(task.id), settled = decided.get(task.id) ?? [], last = settled.at(-1)?.at ?? "", at = last > task.at ? last : task.at;
      if (task.state !== "finished" && task.state !== "quiet" || (row ? at <= row.at : task.at <= since)) continue;
      const file = row?.file ?? this.name(task);
      const path = join(this.folder, file);
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(`${path}.tmp`, taskReport(this.work.read(task.id, false), settled), "utf8");
      renameSync(`${path}.tmp`, path);
      this.db.run("INSERT INTO task_reports VALUES (?, ?, ?) ON CONFLICT(task_id) DO UPDATE SET at = excluded.at", task.id, file, at);
    }
  }

  /** Under the day the task ended, since reading lists look at recent months only. */
  private name(task: TaskRow) {
    const at = new Date(task.at), month = `${at.getFullYear()}-${two(at.getMonth() + 1)}`;
    const start = `${month}/${month.replace("-", "")}${two(at.getDate())}-${two(at.getHours())}${two(at.getMinutes())}_${plainName(task.title)}`;
    for (let n = 1; ; n++) {
      const file = `${start}${n > 1 ? `-${n}` : ""}_${SOURCE}.md`;
      if (!existsSync(join(this.folder, file))) return file;
    }
  }
}
