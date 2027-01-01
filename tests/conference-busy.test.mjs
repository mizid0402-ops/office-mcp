import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { ago, office, until } from "./conference-sample.mjs";

test("普通追问还在回答时不能转为会议", async t => {
  const { call, dirs, told, read, toggle } = await office(t, { delay: 2 });
  await call("ui_work_say", { run_id: "1", text: "问" });
  await until(() => told(dirs.g).length, "not asked");
  assert.equal("place" in await read() && (await read()).place !== undefined, false);
  await assert.rejects(toggle(), /本轮结束后/);
  await until(async () => (await read()).place, "never offered");
  await toggle();
});

test("历史过长、读不到回复时，已答复的消息不显示进行中，也不能重发", async t => {
  const { dirs, toggle, say, idle, call } = await office(t);
  const { steps, stepNote } = await import("../dist/server/talk.js");
  writeFileSync(join(dirs.g, "turns.jsonl"), `${JSON.stringify({ id: randomUUID(), time: ago(6), role: "user", text: "长".repeat(900_000) })}\n`);
  await toggle();
  await say("要上队列吗？", "1");
  const talk = await idle(), said = talk.items.find(item => item.kind === "user" && item.text === "要上队列吗？");
  assert.equal(said.state, "sent");
  assert.equal(stepNote(steps(talk).find(step => step.title === "会议")), "1 个模型");
  await assert.rejects(call("ui_conference_say", { task_id: "a", to: "1", text: said.text, again: said.id }), /已重新发送/);
});
