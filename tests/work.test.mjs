import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { OfficeDb } from "../dist/server/db.js";
import { Work } from "../dist/server/work.js";
import { writeResult, writeRun, writeScript } from "./work-sample.mjs";

const python = process.platform === "win32" ? "python" : "python3";
const ago = minutes => new Date(Date.now() - minutes * 60_000).toISOString();
async function until(check, message) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await new Promise(done => setTimeout(done, 50));
  }
  assert.fail(message);
}
function setup(t) {
  const folder = mkdtempSync(join(tmpdir(), "office-work-")), db = new OfficeDb(join(folder, "data"));
  t.after(() => { db.close(); rmSync(folder, { recursive: true, force: true, maxRetries: 5 }); });
  return { folder, work: new Work(db, folder) };
}

test("without records there is nothing to show", t => {
  const { work } = setup(t);
  assert.deepEqual(work.list(), []);
  assert.throws(() => work.read("x"), /不存在/);
});

test("a task reads as a conversation in the order things were said", t => {
  const { folder, work } = setup(t);
  writeRun(folder, "1", { task_id: "a", title: "标题", scene: "plan", provider: "codex", model: "gpt-6.3-astra", host: "claude", started: ago(10), ended: ago(8) },
    { task: "出方案", brief: "固定部分\n出方案", answer: "方案一" });
  // The message was typed at minute 9, before the answer, and read after it.
  writeRun(folder, "2", { task_id: "a", scene: "implement", provider: "codex", model: "gpt-6.2-sol", writable: true, started: ago(7), ended: ago(3), changed: ["a.ts"] },
    { task: "编写", answer: "完成", turns: [{ id: "m", time: ago(5), role: "user", text: "问" }, { id: "m", time: ago(2), role: "model", text: "答", seconds: 4 }] });
  writeResult(folder, "a", "## 结论\n\n加索引。");
  const talk = work.read("a");
  assert.deepEqual(talk.items.map(item => [item.kind, item.text]), [["task", "出方案"], ["answer", "方案一"], ["task", "编写"], ["answer", "完成"],
    ["user", "问"], ["reply", "答"], ["result", "## 结论\n\n加索引。"]]);
  assert.equal(talk.items[0].full, "固定部分\n出方案");
  assert.equal(talk.title, "标题");
  assert.equal(talk.lead, "加索引。");
  assert.deepEqual(talk.stages, ["plan", "implement"]);
});

test("finished work waits to be read; new work on it makes it unread again", t => {
  const { folder, work } = setup(t);
  writeRun(folder, "1", { task_id: "a", started: ago(10), ended: ago(8) }, { answer: "x" });
  assert.equal(work.list()[0].state, "waiting");
  writeResult(folder, "a", "好");
  assert.deepEqual(work.list().map(task => [task.state, task.seen]), [["finished", false]]);
  work.read("a");
  assert.equal(work.list()[0].seen, false);
  work.setSeen("a");
  assert.equal(work.list()[0].seen, true);
  const later = new Date(Date.now() + 5000);
  utimesSync(join(folder, "tasks", "a", "result.md"), later, later);
  assert.equal(work.list()[0].seen, false);
  work.setSeen(undefined);
  assert.equal(work.list()[0].seen, true);
});

test("a task nobody concluded is listed after two hours, and a dead program is not running", t => {
  const { folder, work } = setup(t);
  writeRun(folder, "1", { task_id: "old", started: ago(200), ended: ago(190) });
  writeRun(folder, "2", { task_id: "dead", started: ago(1), status: "running", pid: 2 ** 22 + 12345 });
  const states = Object.fromEntries(work.list().map(task => [task.id, task.state]));
  assert.deepEqual(states, { old: "quiet", dead: "waiting" });
  assert.equal(work.read("dead").runs[0].status, "failed");
});

test("a model that joins the conference is news, but does not put work back in progress that nobody concluded", async t => {
  const { folder, work } = setup(t);
  writeRun(folder, "1", { task_id: "a", started: ago(200), ended: ago(190), script: writeScript(folder), python }, { answer: "方案" });
  work.setSeen("a");
  assert.deepEqual(work.list().map(task => [task.state, task.seen]), [["quiet", true]]);
  const run = work.seed("a", { provider: "gemini", model: "gemini-4-carbon", title: "标题" });
  assert.equal(work.say(run, "成本多少？").state, "quiet");
  await until(() => work.read("a").items.some(item => item.kind === "reply"), "no reply");
  const [task] = work.list();
  assert.deepEqual([task.state, task.seen], ["quiet", false]);
  assert.ok(Date.parse(task.at) > Date.parse(ago(5)));
});

test("a message to a model that is still answering waits and can be taken back", t => {
  const { folder, work } = setup(t);
  const script = writeScript(folder);
  const dir = writeRun(folder, "1", { task_id: "a", started: ago(1), status: "running", script, python });
  const [id] = work.say("1", "停一下").items.filter(item => item.kind === "user").map(item => item.id);
  assert.equal(work.read("a").items.at(-1).state, "queued");
  assert.equal(existsSync(join(dir, "calls")), false);
  assert.equal(work.withdraw("1", id).text, "停一下");
  assert.deepEqual(work.read("a").items.map(item => item.kind), ["task", "running"]);
  assert.throws(() => work.withdraw("1", id), /无法撤回/);
});

test("what the script has taken cannot be taken back", t => {
  const { folder, work } = setup(t);
  const dir = writeRun(folder, "1", { task_id: "a", started: ago(1), status: "running", script: writeScript(folder), python });
  const { id } = work.say("1", "问").items.at(-1);
  renameSync(join(dir, "inbox", `${id}.json`), join(dir, "inbox", `${id}.sending.json`));
  assert.throws(() => work.withdraw("1", id), /无法撤回/);
  assert.equal(work.read("a").items.at(-1).state, "sending");
});

test("a model that has answered replies at once, even while another one works", async t => {
  const { folder, work } = setup(t);
  const script = writeScript(folder);
  const dir = writeRun(folder, "1", { task_id: "a", started: ago(5), ended: ago(4), script, python }, { answer: "方案" });
  writeRun(folder, "2", { task_id: "a", started: ago(1), status: "running", script, python });
  work.say("1", "为什么");
  await until(() => work.read("a").items.some(item => item.kind === "reply"), "no reply");
  assert.deepEqual(work.read("a").items.filter(item => item.run === "1").map(item => item.text), ["任务", "方案", "为什么", "已收到：为什么"]);
  assert.equal(work.read("a").state, "running");
  assert.equal(readFileSync(join(dir, "calls"), "utf8").trim(), "--reply 1");
});

test("a failed reply says why and keeps the message", async t => {
  const { folder, work } = setup(t);
  writeRun(folder, "1", { task_id: "a", started: ago(5), ended: ago(4), script: writeScript(folder, { fail: true }), python }, { answer: "x" });
  work.say("1", "问");
  await until(() => work.read("a").items.at(-1).state === "failed", "not failed");
  const last = work.read("a").items.at(-1);
  assert.equal(last.text, "问");
  assert.match(last.error, /会话不存在/);
});

test("only a script inside a skill is started, and ids are names, not paths", t => {
  const { folder, work } = setup(t);
  const evil = join(folder, "evil.py");
  writeFileSync(evil, "");
  const dir = writeRun(folder, "1", { task_id: "a", started: ago(5), ended: ago(4), script: evil, python }, { answer: "x" });
  assert.throws(() => work.say("1", "问"), /派活脚本/);
  const script = writeScript(folder);
  writeRun(folder, "2", { task_id: "a", started: ago(5), ended: ago(4), script, python: "/bin/sh" }, { answer: "x" });
  assert.throws(() => work.say("2", "问"), /派活脚本/);
  assert.deepEqual(readdirSync(join(dir, "inbox")), []);
  for (const id of ["../runs/1", "..", "a/b", "a\\b"]) assert.throws(() => work.stop(id), /不存在/);
  writeRun(folder, "3", { task_id: "../x", started: ago(5) });
  assert.deepEqual(work.list().map(task => task.id), ["a"]);
});

test("stop leaves a request, and only for a model that is running", t => {
  const { folder, work } = setup(t);
  const dir = writeRun(folder, "1", { task_id: "a", started: ago(1), status: "running" });
  work.stop("1");
  assert.ok(existsSync(join(dir, "stop")));
  writeRun(folder, "2", { task_id: "a", started: ago(3), ended: ago(2) });
  assert.throws(() => work.stop("2"), /已经结束/);
});

test("the answer shows while the script still passes on messages, and the first title stays", t => {
  const { folder, work } = setup(t);
  writeRun(folder, "1", { task_id: "a", title: "任务名", started: ago(9), status: "running" }, { answer: "写完了", notes: { "m.sending": { time: ago(5), text: "问" }, n: { time: ago(4), text: "再问" } } });
  writeRun(folder, "2", { task_id: "a", title: "另一个名字", started: ago(1), ended: ago(1), status: "failed", error: "没有派发" });
  const talk = work.read("a");
  assert.equal(talk.title, "任务名");
  assert.deepEqual(talk.items.filter(item => item.run === "1").map(item => [item.kind, item.text, item.state]),
    [["task", "任务", undefined], ["answer", "写完了", undefined], ["user", "问", "sending"], ["user", "再问", "queued"]]);
  assert.equal(talk.state, "running");
  assert.equal(talk.working[0].answered, true);
});

test("the script looks for its records in the folder the office reads", async t => {
  const { folder, work } = setup(t);
  const script = writeScript(folder);
  writeFileSync(script, `import os\nopen(${JSON.stringify(join(folder, "home"))}, "w", encoding="utf-8").write(os.environ["MULTI_MODEL_HOME"])\n`);
  writeRun(folder, "1", { task_id: "a", started: ago(5), ended: ago(4), script, python }, { answer: "x" });
  work.say("1", "问");
  await until(() => existsSync(join(folder, "home")) && readFileSync(join(folder, "home"), "utf8"), "not started");
  assert.equal(readFileSync(join(folder, "home"), "utf8"), folder);
});

test("a message noted down before its reply is still being answered", t => {
  const { folder, work } = setup(t);
  const turn = { id: "m", time: ago(5), role: "user", text: "问" }, notes = { "m.sending": { time: ago(5), text: "问" } };
  writeRun(folder, "1", { task_id: "a", started: ago(9), status: "running" }, { answer: "写完了", turns: [turn], notes });
  assert.deepEqual(work.read("a").items.slice(2).map(item => [item.kind, item.state]), [["user", "sending"]]);
  writeRun(folder, "1", { task_id: "a", started: ago(9), status: "running" }, { answer: "写完了", turns: [turn, { ...turn, role: "model", text: "答" }], notes });
  assert.deepEqual(work.read("a").items.slice(2).map(item => [item.kind, item.state]), [["user", "sent"], ["reply", undefined]]);
});

test("changed files stay listed while messages are passed on after the answer", async t => {
  const { folder, work } = setup(t), project = join(folder, "project");
  execFileSync("git", ["init", "-q", project]);
  writeFileSync(join(project, "a.ts"), "1");
  writeRun(folder, "1", { task_id: "a", started: ago(9), status: "running", writable: true, project }, { answer: "写完了" });
  await until(() => work.read("a").runs[0].changed.includes("a.ts"), "the changed file is not listed");
});

test("a follow-up is the latest thing that happened to a task", t => {
  const { folder, work } = setup(t);
  writeRun(folder, "1", { task_id: "a", started: ago(300), ended: ago(299) }, { answer: "x" });
  writeResult(folder, "a", "好");
  utimesSync(join(folder, "tasks", "a", "result.md"), new Date(ago(298)), new Date(ago(298)));
  work.setSeen("a");
  assert.equal(work.list()[0].seen, true);
  const at = ago(5);
  writeRun(folder, "1", { task_id: "a", started: ago(300), ended: ago(299) }, { answer: "x", turns: [{ id: "m", time: ago(6), role: "user", text: "问" }, { id: "m", time: at, role: "model", text: "答" }] });
  assert.deepEqual(work.list().map(task => [task.at, task.state, task.seen]), [[at, "finished", false]]);
});

test("a failure counts from the moment it happened, not from when the message was written", t => {
  const { folder, work } = setup(t);
  const dir = writeRun(folder, "1", { task_id: "a", started: ago(9), ended: ago(8) }, { answer: "x", turns: [{ id: "m", time: ago(6), role: "user", text: "问" }], notes: { "m.failed": { time: ago(6), text: "问", error: "中断" } } });
  utimesSync(join(dir, "inbox", "m.failed.json"), new Date(ago(2)), new Date(ago(2)));
  assert.ok(Math.abs(Date.parse(work.list()[0].at) - Date.parse(ago(2))) < 2000);
});

test("a task without news is read again only once something has changed", t => {
  const { folder, work } = setup(t), write = (name, text) => writeFileSync(join(folder, "runs", "1", name), text);
  writeRun(folder, "1", { task_id: "a", title: "旧任务", started: ago(50), ended: ago(40) }, { task: "任务一", answer: "回答一" });
  const shown = () => work.read("a", false).items.map(item => item.text);
  assert.deepEqual(shown(), ["任务一", "回答一"]);
  // Nothing tells that this file has changed, so this shows what was kept.
  write("answer.md", "回答二");
  assert.deepEqual(shown(), ["任务一", "回答一"]);
  assert.equal(work.read("a", true, true).items[1].text, "回答二");
  write("answer.md", "回答三");
  assert.deepEqual(shown(), ["任务一", "回答二"]);
  work.lazy = 60;
  assert.deepEqual(shown(), ["任务一", "回答三"]);
  work.lazy = 15;
  assert.deepEqual(shown(), ["任务一", "回答三"]);

  // What was given later shows up by itself: an answer to a message, and a conclusion.
  writeFileSync(join(folder, "runs", "1", "turns.jsonl"), [{ id: "q", time: ago(20), role: "user", text: "问" }, { id: "q", time: ago(19), role: "model", text: "答" }].map(turn => JSON.stringify(turn)).join("\n"));
  write("inbox/q.sent.json", JSON.stringify({ id: "q", time: ago(20), text: "问" }));
  assert.deepEqual(shown(), ["任务一", "回答三", "问", "答"]);
  assert.equal(work.list()[0].at, work.read("a", false).items.at(-1).at);
  writeResult(folder, "a", "结论");
  assert.deepEqual([work.list()[0].state, work.list()[0].lead], ["finished", "结论"]);
  writeRun(folder, "2", { task_id: "a", started: ago(0), status: "running" });
  assert.equal(work.list()[0].state, "running");
  rmSync(join(folder, "runs", "1"), { recursive: true });
  assert.deepEqual(work.read("a", false).runs.map(({ id }) => id), ["2"]);
});

test("a message to a task without news is still noticed, and answered", async t => {
  const { folder, work } = setup(t), script = writeScript(folder);
  writeRun(folder, "1", { task_id: "a", started: ago(50), ended: ago(40), script, python }, { answer: "x" });
  work.list();
  assert.equal(work.say("1", "还在吗？").runs[0].busy, true);
  for (let i = 0; i < 100 && work.read("a").runs[0].busy; i++) await new Promise(done => setTimeout(done, 50));
  assert.equal(work.read("a").items.at(-1).text, "已收到：还在吗？");
});
