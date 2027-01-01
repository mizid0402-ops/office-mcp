import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { ago, office, until, wait } from "./conference-sample.mjs";
import { writeResult } from "./work-sample.mjs";

const asked = talk => talk.items.filter(item => item.kind === "user").map(item => [item.run, item.state, item.error]);

test("重新发送仍属原来的提问：不重复带原话，已答过的一位也不再收到", async t => {
  const { dirs, told, toggle, say, idle, call } = await office(t);
  await toggle();
  writeFileSync(join(dirs.g, "refuse"), "");
  await say("要上队列吗？");
  const lost = (await idle()).items.find(item => item.state === "failed");
  rmSync(join(dirs.g, "refuse"));
  await call("ui_conference_say", { task_id: "a", to: "1", text: lost.text, again: lost.id });
  const talk = await idle(), last = talk.items.filter(item => item.kind === "user").at(-1);
  assert.deepEqual([last.aside.group, last.aside.to, last.state], [lost.aside.group, "全体", "sent"]);
  assert.doesNotMatch(told(dirs.g)[0].context, /要上队列吗？\n\n|用户发给/);
  await say("还有吗？", "2");
  await idle();
  assert.doesNotMatch(told(dirs.c)[1].context, /用户发给/);
});

test("还没被取走的消息，停止或重开后不会自己发出", async t => {
  const { work, dirs, told, toggle, say, idle, call, master, open } = await office(t);
  const slow = name => writeFileSync(join(work, "skills", "sample", "scripts", "dispatch.py"), name);
  const script = readFileSync(join(work, "skills", "sample", "scripts", "dispatch.py"), "utf8");
  // A program that takes its time to begin.
  slow(`import time\ntime.sleep(3)\n`);
  await toggle();
  await say("第一句", "1");
  await call("ui_conference_stop", { task_id: "a" });
  assert.deepEqual(asked(await idle()), [["1", "failed", "已停止"]]);
  await say("第二句", "2");
  await master.close();
  slow(script);
  const second = await open();
  await wait(5000);
  assert.deepEqual(asked(await second.idle()), [["1", "failed", "已停止"], ["2", "failed", "办公室已关闭"]]);
  assert.deepEqual([told(dirs.g), told(dirs.c)], [[], []]);
});

test("脚本中途退出时标为失败，会议继续问下一位", async t => {
  const { work, dirs, told, toggle, say, idle } = await office(t);
  const path = join(work, "skills", "sample", "scripts", "dispatch.py"), script = readFileSync(path, "utf8");
  // Notes the question down, and ends before the answer.
  writeFileSync(path, script.replace("for path in sorted", `if os.path.basename(run) == "1":
    [path] = glob.glob(os.path.join(run, "inbox", "*.json"))
    note = json.load(open(path, encoding="utf-8"))
    os.rename(path, path[:-5] + ".sending.json")
    with open(os.path.join(run, "turns.jsonl"), "a", encoding="utf-8") as f: f.write(json.dumps({**note, "role": "user"}) + "\\n")
    print("程序中断", file=sys.stderr); sys.exit(1)
for path in sorted`));
  await toggle();
  await say("要上队列吗？");
  assert.deepEqual(asked(await idle()), [["1", "failed", "程序中断"], ["2", "sent", null]]);
  assert.match(told(dirs.c)[0].context, /GPT · Astra 没有答成：程序中断/);
});

test("换了一批派活就不再是原来的会议，即使数量相同", async t => {
  const { run, dirs, toggle, read, work } = await office(t);
  run("3", "codex", "gpt-6.2-sol", {}, { answer: "x" });
  await toggle();
  rmSync(join(work, "runs", "3"), { recursive: true });
  assert.equal((await read()).place.action.label, "退出会议");
  run("4", "codex", "gpt-6.2-sol", {}, { answer: "x" });
  assert.equal((await read()).place.action.label, "转为会议");
  assert.ok(existsSync(dirs.g));
});

test("没有收到的发言也进报告；中途写结论不会把一次提问拆成两段", async t => {
  const { root, work, master, dirs, told, toggle, say, idle } = await office(t, { delay: 1 });
  const { window } = { window: master.session.window() };
  window.db.setSetting("reports_since", ago(60));
  await toggle();
  await say("要上队列吗？");
  await until(() => told(dirs.g).length, "not asked");
  writeResult(work, "a", "加唯一索引。");
  await idle();
  const report = () => readFileSync(join(root, "reports", readdirSync(join(root, "reports"), { recursive: true }).find(name => name.endsWith(".md"))), "utf8");
  window.reports.sweep();
  assert.equal(report().match(/## 会议/g).length, 1);
  assert.equal(report().match(/要上队列吗？/g).length, 3);
  writeFileSync(join(dirs.c, "refuse"), "");
  await say("成本呢？", "2");
  await idle();
  window.reports.sweep();
  assert.match(report(), /成本呢？\n\n（Claude · Opus 没有收到：额度已用完）/);
});

test("普通追问仍不能用停止接口打断", async t => {
  const { call, dirs, told } = await office(t, { delay: 1 });
  await call("ui_work_say", { run_id: "1", text: "问" });
  await until(() => told(dirs.g).length, "not asked");
  await assert.rejects(call("ui_work_stop", { run_id: "1" }), /已经结束/);
});

const scriptOf = work => join(work, "skills", "sample", "scripts", "dispatch.py");

test("消息还没被取走时主控开始新一轮，消息撤回而不发出", async t => {
  const { work, run, dirs, told, toggle, say, read } = await office(t);
  const script = readFileSync(scriptOf(work), "utf8");
  writeFileSync(scriptOf(work), "");
  await toggle();
  await say("要上队列吗？");
  run("3", "codex", "gpt-6.2-sol", { started: ago(0), ended: undefined, status: "running", writable: true });
  await until(async () => (await read()).items.filter(item => item.state === "failed").length === 2, "not taken back");
  writeFileSync(scriptOf(work), script);
  await wait(4500);
  assert.deepEqual(asked(await read()).map(([, , error]) => error), ["主控已开始新一轮", "主控已开始新一轮"]);
  assert.deepEqual([told(dirs.g), told(dirs.c)], [[], []]);
});

test("办公室突然中断：没取走的撤回，正在回答的等它答完才能继续", async t => {
  const { work, root, dirs, told, toggle, say, master, open } = await office(t, { delay: 3 });
  const { OfficeDb } = await import("../dist/server/db.js");
  await toggle();
  await say("要上队列吗？", "1");
  await until(() => told(dirs.g).length, "not asked");
  await master.close();
  const note = randomUUID(), turn = { group: randomUUID(), task: "a", run: "2", words: "排队的", to: "全体", note };
  writeFileSync(join(dirs.c, "inbox", `${note}.json`), JSON.stringify({ id: note, time: ago(1), text: "排队的" }));
  const killed = new OfficeDb(join(root, "data"));
  killed.run("INSERT INTO conference_turns (turn_json) VALUES (?)", JSON.stringify(turn));
  killed.close();
  const second = await open(), first = await second.read();
  assert.equal(first.place.say.waits, true);
  await assert.rejects(second.say("抢先问", "2"), /等待回答结束/);
  const talk = await second.idle();
  assert.equal(talk.items.filter(item => item.kind === "reply").length, 1);
  assert.deepEqual(asked(talk).filter(([run]) => run === "2"), [["2", "failed", "办公室已重新启动"]]);
  await wait(4500);
  assert.deepEqual(told(dirs.c), []);
  assert.ok(existsSync(work));
});

test("问答历史过长时会议不会一直忙碌；脚本不在了也能停止", async t => {
  const { work, dirs, toggle, say, idle, read, call } = await office(t);
  writeFileSync(join(dirs.g, "turns.jsonl"), `${JSON.stringify({ id: "x", time: ago(6), role: "user", text: "长".repeat(900_000) })}\n`);
  await toggle();
  await say("要上队列吗？");
  await idle();
  // Takes the message and is gone without a word.
  writeFileSync(scriptOf(work), `import glob, os, sys
run = os.path.join(${JSON.stringify(work)}, "runs", sys.argv[sys.argv.index("--reply") + 1])
for path in glob.glob(os.path.join(run, "inbox", "*.json")):
    if os.path.basename(path).count(".") == 1: os.rename(path, path[:-5] + ".sending.json")
`);
  await wait(4000);
  await say("在吗", "2");
  await until(async () => (await read()).items.at(-1).state === "sending", "not taken");
  await call("ui_conference_stop", { task_id: "a" });
  const talk = await until(async () => { const talk = await read(); return !talk.place.say.waits && talk; }, "still waiting");
  assert.deepEqual(asked(talk).at(-1), ["2", "failed", "已停止"]);
});

test("同一条消息只能重新发送一次", async t => {
  const { dirs, told, toggle, say, idle, call } = await office(t);
  await toggle();
  writeFileSync(join(dirs.g, "refuse"), "");
  await say("要上队列吗？", "1");
  const lost = (await idle()).items.find(item => item.state === "failed"), again = () => call("ui_conference_say", { task_id: "a", to: "1", text: lost.text, again: lost.id });
  rmSync(join(dirs.g, "refuse"));
  await again();
  await idle();
  await assert.rejects(again(), /已重新发送/);
  assert.equal(told(dirs.g).length, 1);
});
