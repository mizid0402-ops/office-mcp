import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { stanceOf } from "../dist/server/conference.js";
import { taskReport } from "../dist/server/export.js";
import { guideTitle, stepNote, steps } from "../dist/server/talk.js";
import { withProjectLock } from "../dist/server/workshop.js";
import { ago, office, until, wait } from "./conference-sample.mjs";

const AGREE = "没有异议。\n\n【表态】一致", MORE = "还差一点。\n【表态】有补充：要写测试";

/** Stands for the skill's script: gives the answers of `plan.json` one after another, and changes files where it was told to work. */
const script = folder => `import json, os, sys, glob, time, datetime
run = os.path.join(${JSON.stringify(folder)}, "runs", sys.argv[sys.argv.index("--reply") + 1])
for path in sorted(glob.glob(os.path.join(run, "inbox", "*.json"))):
    if path.count(".") - run.count(".") != 1: continue
    taken = path[:-5] + ".sending.json"
    os.rename(path, taken)
    with open(taken, encoding="utf-8") as f: note = json.load(f)
    with open(os.path.join(run, "plan.json"), encoding="utf-8") as f: plan = json.load(f)
    told = os.path.join(run, "told")
    step = plan[min(len(open(told, encoding="utf-8").readlines()) if os.path.exists(told) else 0, len(plan) - 1)]
    with open(told, "a", encoding="utf-8") as f: f.write(json.dumps(note, ensure_ascii=False) + "\\n")
    for name, text in step.get("files", {}).items():
        with open(os.path.join(note["workspace"], name), "w", encoding="utf-8", newline="") as f: f.write(text)
    until = time.time() + step.get("delay", 0)
    while time.time() < until and not os.path.exists(os.path.join(run, "stop")): time.sleep(0.05)
    error = {"error": step["error"]} if "error" in step else {}
    now = datetime.datetime.now(datetime.timezone.utc).isoformat()
    with open(os.path.join(run, "turns.jsonl"), "a", encoding="utf-8") as f:
        f.write(json.dumps({"id": note["id"], "time": note["time"], "role": "user", "text": note["text"], **({"from": note["from"]} if "from" in note else {})}, ensure_ascii=False) + "\\n")
        f.write(json.dumps({"id": note["id"], "time": now, "role": "model", "text": step.get("text", ""), "seconds": 0, **error}, ensure_ascii=False) + "\\n")
    os.rename(taken, path[:-5] + (".failed.json" if error else ".sent.json"))
`;

/** A conference whose two models answer as planned. With `project` they belong to one under git. */
async function meeting(t, { g, c, project = false, settings }) {
  const it = await office(t), { root, work, dirs, run, call } = it, home = join(root, "project");
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: home, encoding: "utf8" });
  if (project) {
    mkdirSync(home);
    git("init", "-q");
    git("config", "core.autocrlf", "false");
    writeFileSync(join(home, "pay.ts"), "一\n二\n");
    git("add", ".");
    git("commit", "-qm", "first");
    run("2", "claude", "opus", { ended: ago(7), project: home }, { answer: "上消息队列" });
  }
  writeFileSync(join(work, "skills", "sample", "scripts", "dispatch.py"), script(work));
  if (settings) writeFileSync(join(work, "settings.json"), JSON.stringify(settings));
  writeFileSync(join(dirs.g, "plan.json"), JSON.stringify(g));
  writeFileSync(join(dirs.c, "plan.json"), JSON.stringify(c));
  await it.toggle();
  const all = (more = {}) => call("ui_conference_say", { task_id: "a", to: "all", text: "要上队列吗？", rounds: 3, hands_on: false, ...more });
  const act = (name, more) => call(`ui_conference_${name}`, { task_id: "a", ...more });
  // Messages to one model within four seconds wait for each other, so each further round takes that long.
  return { ...it, home, git, all, act, over: it.idle, sent: () => [it.told(dirs.g).length, it.told(dirs.c).length] };
}

test("只有最后一行逐字写明一致才算一致", () => {
  for (const text of ["【表态】一致", "好。\n【表态】一致。\n\n", "  【表态】一致！ ", "【表态】一致!"]) assert.equal(stanceOf(text).kind, "agree", text);
  for (const text of ["", "一致", "【表态】基本一致", "【表态】一致，但要加测试", "【表态】一致\n以上。", "**【表态】一致**", "我的【表态】一致"]) assert.equal(stanceOf(text).kind, "none", text);
  assert.deepEqual(stanceOf("x\n【表态】有补充：加测试"), { kind: "more", text: "加测试" });
  assert.deepEqual(stanceOf("【表态】有分歧: 太复杂"), { kind: "differ", text: "太复杂" });
  assert.deepEqual(stanceOf("【表态】需用户定：预算"), { kind: "user", text: "预算" });
});

test("默认轮数和开关取自设置；只问一位时仍是一轮", async t => {
  const { read, sent, call, dirs, told, idle } = await meeting(t, { g: [{ text: AGREE }], c: [{ text: AGREE }], settings: { default_rounds: 2, max_rounds: 4, stop_on_consensus: false, hands_on: false } });
  assert.deepEqual((await read()).place.say.rounds, { min: 1, max: 4, value: 2, handsOn: false, consensus: false });
  await call("ui_conference_say", { task_id: "a", to: "1", text: "成本？", rounds: 3, hands_on: true });
  const talk = await idle();
  assert.deepEqual(sent(), [1, 0]);
  assert.equal("workshop" in talk.place, false);
  assert.equal("workspace" in told(dirs.g)[0], false);
});

test("第 2 轮起由办公室引导互评，全员连续一致就提前结束", async t => {
  const { all, over, sent, told, dirs } = await meeting(t, { g: [{ text: MORE }, { text: AGREE }], c: [{ text: AGREE }] });
  const started = await all();
  assert.equal(started.place.workshop.running, true);
  assert.match(started.place.note, /第 1\/3 轮/);
  const talk = await over();
  // Claude agreed in the first round and GPT in the second, with nothing new in between.
  assert.deepEqual(sent(), [2, 1]);
  assert.equal(talk.place.workshop.conclusion, "第 2 轮达成共识，提前结束");
  const [first, second] = told(dirs.g);
  assert.equal(first.text, "要上队列吗？");
  assert.match(first.context, /【表态】一致/);
  assert.equal("from" in first, false);
  assert.equal(second.from, "office");
  assert.match(second.text, /^第 2 轮 · 互评引导\n/);
  assert.match(second.context, /【Claude · Opus 的回复】\n没有异议/);
  assert.doesNotMatch(second.context, /用户发给|互评引导/);
  const guided = talk.items.filter(item => item.kind === "user" && item.from === "office");
  assert.deepEqual(guided.map(item => [item.run, guideTitle(item), item.state]), [["1", "第 2 轮 · 互评引导", "sent"]]);
  const [step] = steps(talk).filter(({ title }) => title === "会议");
  assert.equal(stepNote(step), "2 个模型");
  const report = taskReport(talk);
  assert.match(report, /### 第 2 轮 · 互评引导\n\n### GPT · Astra 回复/);
  assert.doesNotMatch(report, /请直接回应/);
  assert.equal(report.match(/### 用户发给/g).length, 1);
});

test("没有答成的不算一致；关闭共识即停时跑满轮数", async t => {
  await t.test("没有答成", async t => {
    const { all, over, sent } = await meeting(t, { g: [{ text: AGREE }], c: [{ error: "额度已用完" }] });
    await all({ rounds: 2 });
    const talk = await over();
    assert.deepEqual(sent(), [2, 2]);
    assert.equal(talk.place.workshop.conclusion, "2 轮结束，未达成共识");
  });
  await t.test("关闭共识即停", async t => {
    const { all, over, sent } = await meeting(t, { g: [{ text: AGREE }], c: [{ text: AGREE }] });
    await all({ rounds: 2, stop_on_consensus: false });
    const talk = await over();
    assert.deepEqual(sent(), [2, 2]);
    assert.equal(talk.place.workshop.conclusion, "2 轮结束，已达成共识");
  });
});

test("停止后不再问下一位，也没有下一轮", async t => {
  const { all, over, sent, call, told, dirs } = await meeting(t, { g: [{ text: MORE }, { text: MORE, delay: 20 }], c: [{ text: MORE }] });
  await all();
  await until(() => told(dirs.g).length === 2, "no second round");
  await call("ui_conference_stop", { task_id: "a" });
  const talk = await over();
  await wait(1000);
  assert.deepEqual(sent(), [2, 1]);
  assert.equal(talk.place.workshop.conclusion, "第 2 轮中止：已停止");
});

test("办公室重开后不会接着跑剩下的轮次", async t => {
  const { all, sent, told, dirs, master, open } = await meeting(t, { g: [{ text: MORE, delay: 1 }], c: [{ text: MORE }] });
  await all();
  await until(() => told(dirs.g).length, "not asked");
  const { db } = master.session.window(), [{ meeting_json }] = db.all("SELECT meeting_json FROM conference_meetings");
  await master.close();
  // A program that is killed has no time to write down that it is over.
  const { OfficeDb } = await import("../dist/server/db.js"), killed = new OfficeDb(db.dataDir);
  killed.run("UPDATE conference_meetings SET meeting_json = ?", meeting_json);
  killed.close();
  const talk = await (await open()).idle();
  await wait(5000);
  assert.deepEqual(sent(), [1, 0]);
  assert.match(talk.place.workshop.conclusion, /已重新启动，剩余轮次没有继续/);
});

test("动手时各在自己的副本里，改动转给下一位；小改达成一致后写入项目并可撤回", async t => {
  const { all, over, act, told, dirs, home, root, git } = await meeting(t, { project: true, g: [{ text: AGREE, files: { "pay.ts": "一\n二\n三\n" } }], c: [{ text: AGREE }] });
  await all({ hands_on: true });
  const talk = await over(), [g] = told(dirs.g), [c] = told(dirs.c), { workshop } = talk.place, [seat] = workshop.seats;
  assert.deepEqual([g.writable, c.writable], [true, true]);
  assert.notEqual(g.workspace, c.workspace);
  for (const { workspace } of [g, c]) assert.ok(workspace.startsWith(join(root, "data", "workshop")));
  assert.match(c.context, /【GPT · Astra 在自己副本里的改动】\n- pay\.ts（\+1 −0）[\s\S]*\n\+三/);
  assert.equal(workshop.conclusion, "第 1 轮达成共识，提前结束");
  assert.deepEqual([seat.seat, seat.state, seat.plus, seat.minus], ["1", "auto_applied", 1, 0]);
  const pay = () => readFileSync(join(home, "pay.ts"), "utf8"), one = { meeting: workshop.id, seat: "1" };
  assert.equal(pay(), "一\n二\n三\n");
  assert.match((await act("diff", one)).patch, /\n\+三\n/);
  assert.equal((await act("rollback", one)).place.workshop.seats[0].state, "rolled_back");
  assert.equal(pay(), "一\n二\n");
  assert.equal(git("status", "--porcelain"), "");
  assert.equal((await act("apply", one)).place.workshop.seats[0].state, "applied");
  await act("rollback", one);
  assert.equal((await act("discard", one)).place.workshop.seats[0].state, "discarded");
  const { path, text } = await act("handoff", { meeting: workshop.id });
  assert.ok(existsSync(path) && text.includes(path));
  await assert.rejects(act("apply", { meeting: "none", seat: "1" }), /已清理/);
});

test("提出新改动后重新计数，别人看过并同意才算共识", async t => {
  const { all, over, sent, home, told, dirs } = await meeting(t, { project: true, settings: { auto_apply_small: false },
    g: [{ text: AGREE }], c: [{ text: AGREE, files: { "pay.ts": "一\n" } }, { text: AGREE }] });
  await all({ hands_on: true });
  const talk = await over();
  assert.deepEqual(sent(), [2, 1]);
  assert.equal(talk.place.workshop.conclusion, "第 2 轮达成共识，提前结束");
  assert.equal(talk.place.workshop.seats[0].state, "pending");
  assert.equal(readFileSync(join(home, "pay.ts"), "utf8"), "一\n二\n");
  assert.match(told(dirs.g)[1].text, /可以在自己的副本里修改/);
});

test("设置损坏时页面要求动手也只讨论", async t => {
  t.mock.method(console, "error", () => {});
  const { all, over, read, told, dirs, home } = await meeting(t, { project: true, settings: { hands_on: "是" }, g: [{ text: AGREE }], c: [{ text: AGREE }] });
  assert.deepEqual((await read()).place.say.rounds, { min: 1, max: 5, value: 3, handsOn: false, consensus: true, readOnly: true });
  await all({ hands_on: true });
  const talk = await over();
  for (const dir of [dirs.g, dirs.c]) assert.deepEqual(["workspace" in told(dir)[0], "writable" in told(dir)[0]], [false, false]);
  assert.deepEqual(talk.place.workshop.seats, []);
  assert.equal(readFileSync(join(home, "pay.ts"), "utf8"), "一\n二\n");
});

test("没有副本的席位，第 2 轮引导不说可以改文件", async t => {
  const { all, over, told, dirs, home } = await meeting(t, { project: true, g: [{ text: MORE }, { text: AGREE }], c: [{ text: AGREE }] });
  rmSync(join(home, ".git"), { recursive: true });
  // Above it, git would find the repository of the office itself.
  writeFileSync(join(home, ".git"), "gitdir: nowhere");
  await all({ hands_on: true, rounds: 2 });
  await over();
  const second = told(dirs.g)[1];
  assert.match(second.text, /^第 2 轮 · 互评引导\n/);
  assert.doesNotMatch(second.text, /自己的副本/);
  assert.equal("workspace" in second, false);
});

test("整理改动时停止，不再自动写入项目", async t => {
  const { all, over, call, read, home } = await meeting(t, { project: true, g: [{ text: AGREE, files: { "pay.ts": "一\n二\n三\n" } }], c: [{ text: AGREE }] });
  await withProjectLock(home, async () => {
    await all({ hands_on: true });
    await until(async () => /整理改动/.test((await read()).place.note), "not tidying");
    await call("ui_conference_stop", { task_id: "a" });
  });
  const [seat] = (await over()).place.workshop.seats;
  assert.equal(seat.state, "pending");
  assert.match(seat.reason, /已停止/);
  assert.equal(readFileSync(join(home, "pay.ts"), "utf8"), "一\n二\n");
});

test("没有答成的一位留下的改动只等用户采纳", async t => {
  const { all, over, act, home } = await meeting(t, { project: true, g: [{ text: AGREE }], c: [{ error: "额度已用完", files: { "pay.ts": "一\n" } }] });
  await all({ hands_on: true, rounds: 2 });
  const { workshop } = (await over()).place, [seat] = workshop.seats, pay = () => readFileSync(join(home, "pay.ts"), "utf8");
  assert.deepEqual([seat.seat, seat.state, seat.reason, pay()], ["2", "pending", "产生这份改动的回答没有完成", "一\n二\n"]);
  await act("apply", { meeting: workshop.id, seat: "2" });
  assert.equal(pay(), "一\n");
});

test("办公室关闭期间答完的改动，重开后补收集，不续跑也不写入项目", async t => {
  const { all, sent, told, dirs, master, open, home } = await meeting(t, { project: true, g: [{ text: AGREE, files: { "pay.ts": "一\n二\n三\n" }, delay: 2 }], c: [{ text: AGREE }] });
  await all({ hands_on: true });
  await until(() => told(dirs.g).length, "not asked");
  await master.close();
  await until(() => readdirSync(join(dirs.g, "inbox")).some(name => name.endsWith(".sent.json")), "not answered");
  const { workshop } = (await (await open()).idle()).place, [seat] = workshop.seats;
  assert.deepEqual([seat.seat, seat.state, seat.plus], ["1", "pending", 1]);
  assert.match(workshop.conclusion, /办公室已关闭/);
  await wait(4500);
  assert.deepEqual(sent(), [1, 0]);
  assert.equal(readFileSync(join(home, "pay.ts"), "utf8"), "一\n二\n");
});
