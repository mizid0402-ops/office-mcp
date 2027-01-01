import assert from "node:assert/strict";
import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { taskReport } from "../dist/server/export.js";
import { ago, office, until } from "./conference-sample.mjs";
import { writeResult } from "./work-sample.mjs";

test("关闭会议时，任务页和工具与没有它时一样", async t => {
  const { client, read, master, call } = await office(t, { components: [] });
  const names = async () => (await client.listTools()).tools.map(({ name }) => name);
  assert.equal("place" in await read(), false);
  assert.ok(!(await names()).some(name => name.includes("conference")));
  await assert.rejects(call("ui_conference", { task_id: "a" }));
  await master.session.switchComponent("conference", true);
  assert.deepEqual((await read()).place, { action: { label: "转为会议", tool: "ui_conference" } });
});

test("开启会议后，AI 能用的工具不变", async t => {
  const { client } = await office(t);
  const tools = (await client.listTools()).tools;
  assert.deepEqual(tools.map(({ name }) => name).filter(name => name.startsWith("office_")).sort(), ["office_ask", "office_note", "office_open", "office_takeover"]);
  for (const tool of tools.filter(({ name }) => name.includes("conference"))) assert.deepEqual(tool._meta.ui.visibility, ["app"]);
});

test("独立作答没结束时不能转为会议；新一轮开始即离开会议", async t => {
  const { run, read, toggle, say } = await office(t);
  run("3", "codex", "gpt-6.2-sol", { started: ago(1), ended: undefined, status: "running" });
  assert.equal("place" in await read(), false);
  await assert.rejects(toggle(), /本轮结束后/);
  // The answer is there, but the script may still hand on messages with the permissions of the work itself.
  run("3", "codex", "gpt-6.2-sol", { started: ago(1), ended: undefined, status: "running" }, { answer: "写完了" });
  assert.equal("place" in await read(), false);
  run("3", "codex", "gpt-6.2-sol", { started: ago(1), ended: ago(0) }, { answer: "写完了" });
  assert.equal((await toggle()).place.action.label, "退出会议");
  run("4", "claude", "opus", { scene: "code-review", started: ago(0), ended: undefined, status: "running" });
  assert.equal("place" in await read(), false);
  await assert.rejects(say("在吗"), /会议已结束/);
  run("4", "claude", "opus", { scene: "code-review", started: ago(0), ended: ago(0) }, { answer: "通过" });
  assert.equal((await read()).place.action.label, "转为会议");
});

test("发给全体时依次回答，后一位看得到前一位刚说的话，旧内容不重复带", async t => {
  const { dirs, told, toggle, say, idle } = await office(t);
  await toggle();
  assert.equal((await say("要上队列吗？")).place.say.waits, true);
  const talk = await idle();
  const [g] = told(dirs.g), [c] = told(dirs.c);
  // The user's words travel on their own; what comes with them is kept apart.
  assert.deepEqual([g.text, c.text], ["要上队列吗？", "要上队列吗？"]);
  assert.match(g.context, /【Claude · Opus 的回答（出方案，已完成，改动 1 个文件）】\n上消息队列\n\n改动的文件：\n- pay\.ts/);
  assert.doesNotMatch(g.context, /加唯一索引|独立出方案|要上队列/);
  assert.match(c.context, /加唯一索引/);
  assert.match(c.context, /【GPT · Astra 的回复】\n已收到：要上队列吗？/);
  assert.deepEqual(talk.items.filter(item => item.kind === "user").map(item => [item.text, item.state, item.aside.to]), [["要上队列吗？", "sent", "全体"], ["要上队列吗？", "sent", "全体"]]);

  await say("为什么？");
  await idle();
  const again = told(dirs.g)[1].context;
  assert.match(again, /【Claude · Opus 的回复】\n已收到：要上队列吗？/);
  assert.doesNotMatch(again, /上消息队列|加唯一索引/);
  const last = told(dirs.c)[1].context;
  assert.match(last, /已收到：为什么？/);
  assert.doesNotMatch(last, /要上队列吗|加唯一索引/);
});

test("只发给一位时其他人不回答，但下次会看到", async t => {
  const { dirs, told, toggle, say, idle } = await office(t);
  await toggle();
  await say("成本多少？", "2");
  const talk = await idle();
  assert.equal(talk.items.at(-2).aside.to, "Claude · Opus");
  assert.deepEqual(told(dirs.g), []);
  await say("你同意吗？", "1");
  await idle();
  assert.match(told(dirs.g)[0].context, /【用户发给 Claude · Opus 的话】\n成本多少？\n\n【Claude · Opus 的回复】\n已收到：成本多少？/);
  await assert.rejects(say("在吗", "9"), /不在会议中/);
});

test("一位没有答成时继续问下一位，并告诉它；没看到的下次重新带", async t => {
  const { dirs, told, toggle, say, idle } = await office(t);
  await toggle();
  writeFileSync(join(dirs.g, "refuse"), "");
  await say("要上队列吗？");
  const talk = await idle();
  assert.match(told(dirs.c)[0].context, /【GPT · Astra 没有答成：额度已用完】/);
  assert.deepEqual(talk.items.filter(item => item.kind === "user").map(item => item.state), ["failed", "sent"]);
  rmSync(join(dirs.g, "refuse"));
  await say("现在呢？");
  await idle();
  const { context } = told(dirs.g)[0];
  assert.match(context, /上消息队列/);
  assert.match(context, /【用户发给 全体 的话】\n要上队列吗？/);
});

test("停止后不再问下一位，并可重新发送", async t => {
  const { dirs, told, toggle, say, idle, call } = await office(t, { delay: 20 });
  await toggle();
  await say("要上队列吗？");
  await until(() => told(dirs.g).length, "not asked");
  await call("ui_conference_stop", { task_id: "a" });
  const talk = await idle(), { items } = talk;
  assert.equal(items.find(item => item.kind === "reply").error, "用户已停止");
  const skipped = items.filter(item => item.kind === "user").at(-1);
  assert.deepEqual([skipped.run, skipped.state, skipped.error], ["2", "failed", "已停止"]);
  assert.deepEqual(told(dirs.c), []);
  assert.equal(talk.place.say.waits, false);
});

test("回答途中不能关闭会议；办公室重开后，没问到的标为未发送", async t => {
  const { dirs, told, toggle, say, master, open, root } = await office(t, { delay: 2 });
  await toggle();
  await say("要上队列吗？");
  await until(() => told(dirs.g).length, "not asked");
  await assert.rejects(master.session.switchComponent("conference", false), /正在使用/);
  const { db } = master.session.window(), rows = db.all("SELECT * FROM conference_turns ORDER BY id");
  assert.deepEqual(rows.map(row => !!JSON.parse(row.turn_json).note), [true, false]);
  await master.close();
  // A program that is killed has no time to settle what was waiting.
  const { OfficeDb } = await import("../dist/server/db.js"), killed = new OfficeDb(join(root, "data"));
  killed.run("INSERT INTO conference_turns (turn_json) VALUES (?)", rows[1].turn_json);
  killed.close();
  const second = await open(), talk = await second.idle();
  assert.deepEqual(talk.items.filter(item => item.kind === "user" && item.run === "2").map(item => item.error), ["办公室已关闭", "办公室已重新启动"]);
  assert.equal(talk.place.action.label, "退出会议");
  assert.deepEqual(told(dirs.c), []);
});

test("参与者只取模型库可用的型号，每个型号用最近一次会话", async t => {
  const { run, toggle } = await office(t);
  run("3", "gemini", "gemini-4-neon", {}, { answer: "x" });
  run("4", "codex", "gpt-6-luna", {}, { answer: "x" });
  run("5", "codex", "gpt-6.3-astra", { scene: "code-review", started: ago(5), ended: ago(4) }, { answer: "x" });
  run("6", "codex", "gpt-6.2-sol", { started: ago(5), ended: ago(4) }, { answer: "x" });
  run("7", "claude", "claude-opus-5-6", { started: ago(3), ended: ago(2), can_reply: false }, { answer: "x" });
  const { place } = await toggle();
  assert.deepEqual(place.say.to.map(({ id, label }) => [id, label]), [["all", "全体"], ["5", "GPT · Astra"], ["2", "Claude · Opus"], ["6", "GPT · Sol"]]);
});

test("只有一位能参加时不出现；退出后回到单独提问", async t => {
  const { run, toggle, read } = await office(t);
  await toggle();
  assert.deepEqual((await toggle()).place, { action: { label: "转为会议", tool: "ui_conference" } });
  run("2", "claude", "opus", { can_reply: false }, { answer: "x" });
  assert.equal("place" in await read(), false);
});

test("会议写进同一份报告，原话只写一次，关闭组件后仍然如此", async t => {
  const { root, work, master, dirs, toggle, say, idle } = await office(t);
  const reports = () => readdirSync(join(root, "reports"), { recursive: true }).filter(name => name.endsWith(".md"));
  const { window } = { window: master.session.window() };
  window.db.setSetting("reports_since", ago(60));
  writeResult(work, "a", "加唯一索引。");
  window.reports.sweep();
  const [file] = reports();
  assert.doesNotMatch(readFileSync(join(root, "reports", file), "utf8"), /会议/);
  await toggle();
  writeFileSync(join(dirs.c, "refuse"), "");
  await say("要上队列吗？");
  await idle();
  await master.session.switchComponent("conference", false);
  window.reports.sweep();
  assert.deepEqual(reports(), [file]);
  const text = readFileSync(join(root, "reports", file), "utf8");
  assert.match(text, /\n## 会议（2 个模型）\n\n### 用户发给 全体\n\n要上队列吗？\n\n### GPT · Astra 回复\n\n已收到：要上队列吗？\n\n（Claude · Opus 没有收到：额度已用完）/);
  assert.equal(text, taskReport(window.work.read("a", false)));
});
