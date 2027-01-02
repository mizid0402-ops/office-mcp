import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { OfficeDb } from "../dist/server/db.js";
import { steward } from "../dist/server/steward.js";
import { OfficeWindow } from "../dist/server/window.js";
import { writeResult, writeRun } from "./work-sample.mjs";

const ago = minutes => new Date(Date.now() - minutes * 60_000).toISOString();

function open(t) {
  const root = mkdtempSync(resolve("tests", ".steward-")), db = new OfficeDb(join(root, "data")), now = new Date();
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const work = join(root, "work"), month = join(root, "reports", `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`);
  mkdirSync(month, { recursive: true });
  const window = new OfficeWindow(db, { reportsDir: join(root, "reports"), workDir: work });
  window.db.setSetting("reports_since", ago(60));
  window.inbox.list();
  const part = steward.start({ window }), panel = steward.panel({ running: () => part });
  const call = (name, input = {}) => panel.get(name).run(panel.get(name).schema.parse(input));
  const decide = (question, answer, task_id) => window.asks.answer(window.asks.put({ question, options: [{ text: answer }], task_id, host: "claude" }), answer);
  return { work, month, window, call, decide, list: () => call("ui_steward").entries };
}

test("工作管家：没有条目时清单为空，标为已看后只有已看条目", t => {
  const { month, call, list } = open(t);
  assert.deepEqual(call("ui_steward"), { entries: [] });
  writeFileSync(join(month, "单份报告.md"), "# 单份报告\n\n正文");
  const [report] = list();
  assert.deepEqual(list().map(({ seen }) => seen), [false]);
  const seen = call("ui_steward_seen", { seen: true }).entries;
  assert.deepEqual(seen.map(({ id, seen }) => [id, seen]), [[report.id, true]]);
  assert.deepEqual(list(), seen);
});

test("工作管家：同一任务的结论、选择和报告合成一条，报告里写上定论", t => {
  const { work, month, window, call, decide, list } = open(t);
  writeRun(work, "1", { task_id: "a", title: "登录页", host: "claude", provider: "codex", model: "gpt-6.2-sol", started: ago(9), ended: ago(8) }, { answer: "完成" });
  decide("保留旧入口？", "保留\n一个月", "a");
  assert.deepEqual(list().map(({ id, lead, decided }) => [id.split(":")[0], lead, decided]), [["ask", "已定：保留\n一个月", 1]]);
  writeResult(work, "a", "## 结论\n\n通过。");
  window.reports.sweep();
  const [entry, ...rest] = list();
  assert.deepEqual([entry.id, entry.lead, entry.decided, entry.seen, rest.length], ["task:a", "通过。", 1, false, 0]);
  const text = () => readFileSync(join(month, readdirSync(month)[0]), "utf8");
  assert.match(text(), /^# 登录页\n\n通过。\n\n## 定论\n\n- 保留旧入口？：保留 一个月\n\n---\n/);

  // A choice made later belongs into the same report.
  while (new Date().toISOString() <= entry.at);
  decide("补测试？", "补", "a");
  window.reports.sweep();
  assert.match(text(), /- 补测试？：补\n/);
  assert.equal(readdirSync(month).length, 1);

  const opened = call("ui_steward_open", { id: "task:a" });
  assert.deepEqual([opened.decisions.length, opened.text.trim(), opened.task], [2, "通过。", "a"]);
  assert.equal(window.work.list()[0].seen, false);
  window.reading("task:a", opened.version, 1, true);
  assert.equal(window.work.list()[0].seen, true);
  assert.equal(call("ui_steward_seen", { id: "task:a", seen: false }).entries[0].seen, false);
});

test("工作管家：其他会话的报告按文件名标来源，重复保存的只显示一份，已看状态与首页一致", t => {
  const { month, window, call, list, decide } = open(t);
  for (const name of ["20270101-0100_盘点_主控.md", "office-盘点-1.md"]) writeFileSync(join(month, name), "# 盘点\n\n只做减法。\n");
  writeFileSync(join(month, "20270101-0200_盘点_主控.md"), "# 盘点\n\n只做减法。\n\n另有一处改动。\n");
  decide("换数据库？", "不换");
  assert.equal(list().length, 3);
  assert.equal(window.lists().reports.length, 2);
  const report = list().find(({ id }) => id.includes("0200"));
  assert.deepEqual([report.source, report.seen], ["主控", false]);
  assert.match(call("ui_steward_open", { id: report.id }).text, /另有一处改动/);
  window.reading(report.id, report.at, 1, true);
  assert.equal(window.inbox.list().find(({ id }) => `report:${id}` === report.id).seen, true);
  assert.ok(call("ui_steward_seen", { seen: true }).entries.every(({ seen }) => seen));
  const ask = list().find(({ id }) => id.startsWith("ask:"));
  assert.deepEqual([ask.title, ask.lead, ask.source], ["换数据库？", "已定：不换", "Claude Code"]);
  assert.equal(call("ui_steward_open", { id: ask.id }).task, null);
  assert.throws(() => call("ui_steward_open", { id: "report:../x.md" }), /不存在/);
  assert.ok(existsSync(month));
});

test("阅读进度：看了一半留在待看，看完才算已看；内容改过后从头看", t => {
  const { work, month, window, call, list } = open(t);
  const path = join(month, "20270101-0300_方案_主控.md");
  writeFileSync(path, "# 方案\n\n先做对齐。\n");
  writeRun(work, "1", { task_id: "a", title: "登录页", host: "claude", provider: "codex", model: "gpt-6.2-sol", started: ago(9), ended: ago(8) }, { answer: "完成" });
  writeResult(work, "a", "通过。");
  const report = list().find(({ id }) => id.startsWith("report:")).id, entry = id => list().find(one => one.id === id);
  const read = (id, at, done, version = entry(id.replace("process:", "task:")).at, place) => window.reading(id, version, at, done, place);

  // Opening alone says nothing.
  const { version, left } = call("ui_steward_open", { id: report });
  assert.deepEqual([left, entry(report).seen, entry(report).read], [null, false, null]);
  read(report, 0.6, false, version);
  assert.deepEqual([entry(report).seen, entry(report).read, window.lists().reports[0].read], [false, 0.6, 0.6]);
  assert.equal(call("ui_steward_open", { id: report }).left, 0.6);

  // What was read before the change does not count for what stands there now.
  writeFileSync(path, "# 方案\n\n先做对齐，再做进度。\n");
  utimesSync(path, new Date(), new Date(Date.now() + 5000));
  assert.deepEqual([entry(report).read, call("ui_steward_open", { id: report }).left], [null, null]);
  read(report, 1, true, version);
  assert.equal(entry(report).seen, false);
  read(report, 1, true);
  assert.deepEqual([entry(report).seen, entry(report).read], [true, null]);

  // The process of a task has a place of its own.
  const place = { item: "1-answer", into: 0.5, open: ["1-answer"] };
  read("process:a", 0.3, false, undefined, place);
  assert.deepEqual([entry("task:a").seen, entry("task:a").read, call("ui_steward_open", { id: "task:a" }).left], [false, null, null]);
  assert.equal(window.lists().tasks[0].read, 0.3);
  read("task:a", 0.7, false);
  assert.equal(entry("task:a").read, 0.7);
  read("task:a", 1, true);
  assert.deepEqual([entry("task:a").seen, window.progress.place("process:a")], [true, place]);
  call("ui_steward_seen", { id: "task:a", seen: false });
  assert.deepEqual([entry("task:a").seen, entry("task:a").read, window.progress.place("process:a")], [false, null, null]);
  window.reading("report:../x.md", "x", 0.5, false);
  assert.equal(window.progress.all().size, 0);
});

test("重读已看报告和任务时保留条目自身的进度，再读到底后清空", t => {
  const { work, month, window, call, list } = open(t);
  writeFileSync(join(month, "20270101-0300_方案_主控.md"), "# 方案\n\n先做对齐。\n");
  writeRun(work, "1", { task_id: "a", title: "登录页", host: "claude", provider: "codex", model: "gpt-6.2-sol", started: ago(9), ended: ago(8) }, { answer: "完成" });
  writeResult(work, "a", "通过。");

  for (const { id } of list()) {
    const opened = () => call("ui_steward_open", { id });
    const entry = () => list().find(one => one.id === id);
    const { version } = opened(), isTask = id === "task:a";
    window.reading(id, version, 1, true);
    if (isTask) window.reading("process:a", version, 0.3, false);
    assert.deepEqual([entry().seen, entry().read, opened().left], [true, null, null]);

    window.reading(id, version, 0.5, false);
    assert.deepEqual([entry().seen, entry().read, opened().left], [true, 0.5, 0.5]);
    const home = window.lists(), [row] = isTask ? home.tasks : home.reports;
    assert.deepEqual([row.seen, row.read], [true, null]);

    window.reading(id, version, 1, true);
    assert.deepEqual([entry().seen, entry().read, opened().left], [true, null, null]);
    assert.equal(window.progress.all().has(id), false);
    if (isTask) assert.equal(window.progress.at("process:a", version), 0.3);
  }
});
