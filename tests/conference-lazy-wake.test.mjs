import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import test from "node:test";
import { taskReport } from "../dist/server/export.js";
import { sceneName, stepTitle, steps } from "../dist/server/talk.js";
import { ago, office, until } from "./conference-sample.mjs";
import { writeResult } from "./work-sample.mjs";

const AGREE = { text: "没有异议。\n\n【表态】一致" }, MORE = { text: "还差一点。\n【表态】有补充：要写测试" };
const GEMINI = "lazy:gemini:gemini-4-carbon";

/** Stands for the skill's script. Replies go by what was planned for the maker; a handoff notes down how it was called and leaves a record of its own. */
const script = folder => `import json, os, sys, glob, datetime
work = ${JSON.stringify(folder)}
now = datetime.datetime.now(datetime.timezone.utc).isoformat()
def put(path, value):
    with open(path + ".tmp", "w", encoding="utf-8") as f: json.dump(value, f, ensure_ascii=False)
    os.replace(path + ".tmp", path)
if sys.argv[1] == "handoff":
    given = dict(zip(sys.argv[2::2], sys.argv[3::2]))
    run = os.path.join(work, "runs", "9-handoff")
    os.makedirs(os.path.join(run, "inbox"))
    with open(os.path.join(run, "answer.md"), "w", encoding="utf-8") as f: f.write("已合入")
    put(os.path.join(run, "run.json"), {"version": 1, "run_id": "9-handoff", "task_id": given["--task-id"], "scene": "handoff", "provider": given["--provider"], "model": given["--model"],
        "project": given["--workdir"], "host": "claude", "started": now, "ended": now, "status": "done", "can_reply": True, "changed": []})
    put(os.path.join(work, "woken.json"), {"given": given, "cwd": os.getcwd(), "home": os.environ["MULTI_MODEL_HOME"], "active": "MULTI_MODEL_ACTIVE" in os.environ})
    sys.exit(0)
run = os.path.join(work, "runs", sys.argv[sys.argv.index("--reply") + 1])
with open(os.path.join(run, "run.json"), encoding="utf-8") as f: provider = json.load(f)["provider"]
with open(os.path.join(work, "plan.json"), encoding="utf-8") as f: plan = json.load(f).get(provider, ${JSON.stringify(AGREE)})
for path in sorted(glob.glob(os.path.join(run, "inbox", "*.json"))):
    if os.path.basename(path).count(".") != 1: continue
    taken = path[:-5] + ".sending.json"
    os.rename(path, taken)
    with open(taken, encoding="utf-8") as f: note = json.load(f)
    with open(os.path.join(run, "told"), "a", encoding="utf-8") as f: f.write(json.dumps(note, ensure_ascii=False) + "\\n")
    for name, text in plan.get("files", {}).items():
        with open(os.path.join(note["workspace"], name), "w", encoding="utf-8", newline="") as f: f.write(text)
    with open(os.path.join(run, "turns.jsonl"), "a", encoding="utf-8") as f:
        f.write(json.dumps({"id": note["id"], "time": note["time"], "role": "user", "text": note["text"], **({"from": note["from"]} if "from" in note else {})}, ensure_ascii=False) + "\\n")
        f.write(json.dumps({"id": note["id"], "time": now, "role": "model", "text": plan["text"], "seconds": 0}, ensure_ascii=False) + "\\n")
    os.rename(taken, path[:-5] + ".sent.json")
`;

/** GPT and Claude have worked on the task, Gemini has not. With `project` the task belongs to one under git. */
async function lazy(t, { plan = {}, project = false, settings, host = "claude" } = {}) {
  const it = await office(t), { root, work, run, call, master } = it, home = join(root, "project");
  writeFileSync(join(work, "models.json"), JSON.stringify({ tiers: {
    deep: { gpt: { id: "gpt-6.3-astra", status: "verified" }, gemini: { id: "gemini-4-neon", status: "host_only" } },
    main: { gpt: { id: "gpt-6.2-sol", status: "verified" }, claude: { id: "claude-opus-5-6", status: "verified" }, gemini: { id: "gemini-4-carbon", status: "verified" } } } }));
  writeFileSync(join(work, "skills", "sample", "scripts", "dispatch.py"), script(work));
  writeFileSync(join(work, "plan.json"), JSON.stringify(plan));
  if (settings) writeFileSync(join(work, "settings.json"), JSON.stringify(settings));
  if (project) {
    mkdirSync(home);
    const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: home });
    git("init", "-q");
    git("config", "core.autocrlf", "false");
    writeFileSync(join(home, "pay.ts"), "一\n二\n");
    git("add", ".");
    git("commit", "-qm", "first");
    run("2", "claude", "opus", { ended: ago(7), project: home, host }, { answer: "上消息队列" });
  }
  const runs = () => readdirSync(join(work, "runs")).sort(), woken = join(work, "woken.json");
  const all = (more = {}) => call("ui_conference_say", { task_id: "a", to: "all", text: "要上队列吗？", ...more });
  /** A discussion that is over, without anyone having been asked. */
  const over = async (words = "要上队列吗？") => {
    const { workshop } = master.session.running("conference"), id = workshop.open("a", words, [{ id: "1", label: "GPT" }, { id: "2", label: "Claude" }], 2, false);
    await workshop.finish(id, "第 1 轮达成共识", false);
    return id;
  };
  const wake = (meeting, provider, model) => call("ui_conference_wake", { task_id: "a", meeting, provider, model });
  return { ...it, home, runs, all, over, wake, woken, called: async () => JSON.parse(await until(() => existsSync(woken) && readFileSync(woken, "utf8"), "not woken")) };
}

test("模型库给出每家的主力型号和脚本里的名字", async t => {
  const { work, master } = await office(t), read = () => master.session.window().library.read().makers.map(({ script, main }) => [script, main]);
  // Only its own tool may use Gemini here.
  assert.deepEqual(read(), [["claude", "claude-opus-5-6"], ["codex", "gpt-6.2-sol"], ["gemini", null]]);
  writeFileSync(join(work, "models.json"), JSON.stringify({ tiers: { deep: { gpt: { id: "gpt-6.3-astra" }, gemini: { id: "gemini-4-carbon" } }, main: { gpt: { id: "gpt-7", status: "placeholder" }, gemini: { id: "gemini-4-neon", status: "host_only" } } } }));
  assert.deepEqual(read(), [["claude", null], ["codex", "gpt-6.3-astra"], ["gemini", "gemini-4-carbon"]]);
});

test("不在场的主力以待入席出现；查看和转为会议都不写记录", async t => {
  const { work, read, toggle, runs } = await lazy(t);
  await read();
  const { place } = await toggle();
  assert.deepEqual(place.say.to.map(({ id, label, note }) => [id, label, note]),
    [["all", "全体", "依次回答"], ["1", "GPT · Astra", "已完成"], ["2", "Claude · Opus", "已完成"], [GEMINI, "Gemini · Carbon 4", "待入席"]]);
  assert.deepEqual((await read()).runs.map(({ id }) => id), ["1", "2"]);
  assert.deepEqual(runs(), ["1", "2"]);
  writeFileSync(join(work, "switches.json"), JSON.stringify({ off: ["gemini"] }));
  assert.deepEqual((await read()).place.say.to.map(({ id }) => id), ["all", "1", "2"]);
});

test("只有一个模型的任务也能转为会议；找不到派活脚本时不行", async t => {
  const { run, call } = await lazy(t), one = { task_id: "solo" };
  run("3", "codex", "gpt-6.3-astra", one, { answer: "加唯一索引" });
  assert.equal((await call("ui_work", one)).place.action.label, "转为会议");
  assert.deepEqual((await call("ui_conference", one)).place.say.to.map(({ id }) => id), ["all", "3", "lazy:claude:claude-opus-5-6", GEMINI]);
  run("3", "codex", "gpt-6.3-astra", { ...one, script: undefined }, { answer: "加唯一索引" });
  assert.equal("place" in await call("ui_work", one), false);
});

test("单独问待入席的一位时才落地会话，会议不中断，之后沿用同一会话", async t => {
  const { work, read, toggle, say, idle, runs, told } = await lazy(t);
  await toggle();
  await say("成本多少？", GEMINI);
  const talk = await idle(), [id] = runs().filter(name => !["1", "2"].includes(name)), dir = join(work, "runs", id);
  assert.match(id, /^\d{8}-\d{6}-gemini-conf-\w+$/);
  const file = JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
  assert.deepEqual([file.task_id, file.title, file.provider, file.model, file.session_id, file.joined, file.status, file.ended], ["a", "支付回调", "gemini", "gemini-4-carbon", null, true, "done", file.started]);
  assert.equal(basename(file.script), "dispatch.py");
  assert.equal(talk.place.action.label, "退出会议");
  assert.deepEqual(talk.place.say.to.map(seat => seat.id), ["all", "1", "2", id]);
  // Nobody handed it a task, so there is only what was said.
  assert.deepEqual(talk.items.filter(item => item.run === id).map(({ kind }) => kind), ["user", "reply"]);
  const [{ context }] = told(dir);
  for (const part of ["加唯一索引", "上消息队列", "你是 Gemini · Carbon 4"]) assert.ok(context.includes(part), part);
  await say("还有吗？", id);
  await idle();
  assert.equal(told(dir).length, 2);
  assert.equal(runs().length, 3);
  assert.equal((await read()).place.action.label, "退出会议");
});

test("发给全体时可以排除个别席位，被排除的不落地；不能全部排除", async t => {
  const { toggle, all, idle, runs, told, dirs } = await lazy(t);
  await toggle();
  await assert.rejects(all({ exclude: ["1", "2", GEMINI] }), /至少保留一个席位/);
  await all({ exclude: ["2", GEMINI] });
  const talk = await idle();
  assert.deepEqual([told(dirs.g).length, told(dirs.c).length, runs()], [1, 0, ["1", "2"]]);
  assert.doesNotMatch(told(dirs.g)[0].context, /Gemini/);
  assert.equal(talk.place.say.to.at(-1).id, GEMINI);
  await all();
  const asked = (await idle()).items.filter(item => item.kind === "user" && item.state === "sent");
  assert.deepEqual([asked.length, runs().length], [4, 3]);
});

test("按需入席不改变任务的完成状态、阶段和主控，报告里也没有多出一轮", async t => {
  const { work, toggle, say, idle } = await lazy(t);
  writeResult(work, "a", "加唯一索引。");
  await toggle();
  await say("成本多少？", GEMINI);
  const talk = await idle(), report = taskReport(talk);
  assert.deepEqual([talk.state, talk.stages, talk.host], ["finished", ["plan"], "claude"]);
  assert.deepEqual(steps(talk).map(stepTitle).sort(), ["会议", "出方案", "结论"].sort());
  assert.equal(report.match(/^## \d+\. /gm).length, 1);
  assert.doesNotMatch(report, /未记录任务内容/);
  assert.match(report, /### Gemini · Carbon 4 回复/);
});

test("退出会议后，入席的模型显示为会议入席，不当作出方案", async t => {
  const { work, run, call } = await lazy(t), one = { task_id: "solo" };
  run("3", "codex", "gpt-6.3-astra", one, { answer: "加唯一索引" });
  await call("ui_conference", one);
  await call("ui_conference_say", { ...one, to: GEMINI, text: "成本多少？" });
  await until(async () => !(await call("ui_work", one)).place.say.waits, "still answering");
  const talk = await call("ui_conference", one), { id, scene } = talk.runs.find(({ joined }) => joined);
  assert.equal(talk.place.action.label, "转为会议");
  assert.deepEqual([scene, sceneName(scene), talk.stages], ["conference", "会议入席", ["plan"]]);
  assert.equal(JSON.parse(readFileSync(join(work, "runs", id, "run.json"), "utf8")).scene, "conference");
  assert.deepEqual(steps(talk).map(stepTitle), ["出方案", "会议"]);
});

test("懒席位同样动手、互评和达成共识，小改动自动采纳并可撤回", async t => {
  const { toggle, all, idle, call, home } = await lazy(t, { project: true, plan: { gemini: { ...AGREE, files: { "pay.ts": "一\n二\n三\n" } } } });
  await toggle();
  await all({ rounds: 3, hands_on: true });
  const { workshop } = (await idle()).place, [seat] = workshop.seats, pay = () => readFileSync(join(home, "pay.ts"), "utf8");
  // The others had agreed before the change, so they are asked once more.
  assert.equal(workshop.conclusion, "第 2 轮达成共识，提前结束");
  assert.deepEqual([workshop.seats.length, seat.label, seat.state, pay()], [1, "Gemini · Carbon 4", "auto_applied", "一\n二\n三\n"]);
  await call("ui_conference_rollback", { task_id: "a", meeting: workshop.id, seat: seat.seat });
  assert.equal(pay(), "一\n二\n");
});

test("一键唤起：原主控排第一，命令、环境和任务书正确，会议随之结束", async t => {
  const { home, work, toggle, over, wake, called, read } = await lazy(t, { project: true, host: "antigravity" });
  const { place } = await toggle(), meeting = await over();
  assert.deepEqual(place.handoff.targets, [{ provider: "gemini", model: "gemini-4-carbon", label: "Gemini · Carbon 4", host: true },
    { provider: "claude", model: "claude-opus-5-6", label: "Claude · Opus 5.6" }, { provider: "codex", model: "gpt-6.2-sol", label: "GPT · Sol" },
    { provider: "codex", model: "gpt-6.3-astra", label: "GPT · Astra" }]);
  process.env.MULTI_MODEL_ACTIVE = "1";
  t.after(() => { delete process.env.MULTI_MODEL_ACTIVE; });
  const talk = await wake(meeting, "claude", "claude-opus-5-6");
  assert.equal(talk.place.action.label, "转为会议");
  await assert.rejects(wake(meeting, "claude", "claude-opus-5-6"), /刚刚唤起过/);
  const { given, cwd, home: folder, active } = await called(), brief = readFileSync(given["--brief"], "utf8");
  assert.deepEqual([given["--provider"], given["--model"], given["--task-id"], given["--title"], given["--workdir"], folder, active], ["claude", "claude-opus-5-6", "a", "支付回调", home, work, false]);
  assert.equal(cwd, home);
  const [, nonce] = new RegExp(`handoff-brief-${meeting}-(\\w+)\\.md$`).exec(given["--brief"]);
  assert.equal(given["--out"], join(work, "tasks", "a", `handoff-report-${meeting}-${nonce}.md`));
  const doc = join(work, "tasks", "a", `handoff-doc-${meeting}-${nonce}.md`);
  assert.ok(brief.includes(doc) && brief.includes("先检查待采纳的 patch"));
  for (const path of [doc, join(work, "tasks", "a", "conference-handoff.md")]) assert.match(readFileSync(path, "utf8"), /第 1 轮达成共识/);
  // What it does shows in the same task.
  const last = steps(await read()).filter(({ kind }) => kind === "round").at(-1);
  assert.equal(stepTitle(last), "接手开工");
});

test("同家开启的型号全部列出，主力排在同家首位，其余的也能唤起", async t => {
  const { work, over, wake, called, read } = await lazy(t, { project: true, host: "codex" }), gpt = (id, status = "verified") => ({ gpt: { id, status } });
  writeFileSync(join(work, "models.json"), JSON.stringify({ tiers: { deep: gpt("gpt-6.3-astra"), light: gpt("gpt-6.2-luna"), search: gpt("gpt-6.2-terra"), own: gpt("gpt-7", "host_only"), next: gpt("gpt-8", "placeholder"),
    main: { ...gpt("gpt-6.2-sol"), claude: { id: "claude-opus-5-6", status: "verified" } } } }));
  const meeting = await over(), { targets } = (await read()).place.handoff;
  assert.deepEqual(targets.map(({ model, host }) => [model, !!host]),
    [["gpt-6.2-sol", true], ["gpt-6.3-astra", false], ["gpt-6.2-luna", false], ["gpt-6.2-terra", false], ["claude-opus-5-6", false]]);
  for (const model of ["gpt-7", "gpt-8"]) await assert.rejects(wake(meeting, "codex", model), /不在模型库中/);
  await wake(meeting, "codex", "gpt-6.2-terra");
  assert.equal((await called()).given["--model"], "gpt-6.2-terra");
});

test("只能唤起模型库里已开启的型号；没有项目目录时不提供", async t => {
  await t.test("型号", async t => {
    const { work, over, wake, woken, read } = await lazy(t, { project: true }), meeting = await over();
    for (const [provider, model] of [["codex", "evil"], ["gemini", "gemini-4-neon"], ["claude", "gpt-6.2-sol"], ["other", "gpt-6.2-sol"]]) await assert.rejects(wake(meeting, provider, model), /不在模型库中/);
    writeFileSync(join(work, "switches.json"), JSON.stringify({ off: ["gemini"] }));
    assert.deepEqual((await read()).place.handoff.targets.map(({ model }) => model), ["claude-opus-5-6", "gpt-6.2-sol", "gpt-6.3-astra"]);
    await assert.rejects(wake(meeting, "gemini", "gemini-4-carbon"), /未开启/);
    await assert.rejects(wake("none", "codex", "gpt-6.2-sol"), /已清理/);
    assert.equal(existsSync(woken), false);
  });
  await t.test("项目目录", async t => {
    const { toggle, over, wake } = await lazy(t);
    assert.equal("handoff" in (await toggle()).place, false);
    await assert.rejects(wake(await over(), "codex", "gpt-6.2-sol"), /没有项目目录/);
  });
});

test("项目目录不在了或程序起不来时说明原因，会议和已有交接文档不变，之后可以马上再唤起", async t => {
  const { home, work, run, call, read, toggle, over, wake, called } = await lazy(t, { project: true }), earlier = await over("上一场"), meeting = await over("这一场");
  await call("ui_conference_handoff", { task_id: "a", meeting: earlier });
  await toggle();
  const doc = () => readFileSync(join(work, "tasks", "a", "conference-handoff.md"), "utf8"), before = doc();
  const same = async () => assert.deepEqual([doc(), (await read()).place.action.label], [before, "退出会议"]);
  run("2", "claude", "opus", { ended: ago(7), project: join(home, "gone") }, { answer: "x" });
  await assert.rejects(wake(meeting, "codex", "gpt-6.2-sol"), /项目目录不存在/);
  await same();
  run("2", "claude", "opus", { ended: ago(7), project: join(home, "pay.ts") }, { answer: "x" });
  await assert.rejects(wake(meeting, "codex", "gpt-6.2-sol"), /项目目录不存在/);
  await same();
  run("2", "claude", "opus", { ended: ago(7), project: home, python: "python9.99" }, { answer: "x" });
  await assert.rejects(wake(meeting, "codex", "gpt-6.2-sol"), /没有唤起/);
  await same();
  run("2", "claude", "opus", { ended: ago(7), project: home }, { answer: "x" });
  assert.equal((await wake(meeting, "codex", "gpt-6.2-sol")).place.action.label, "转为会议");
  assert.match(doc(), /这一场/);
  await called();
});

test("刚唤起过时另一场讨论的唤起被拒绝，交接文档和会议不变", async t => {
  const { work, toggle, over, wake, called, read } = await lazy(t, { project: true }), first = await over("第一场"), second = await over("第二场"), folder = join(work, "tasks", "a");
  const docs = () => readdirSync(folder).sort().map(name => [name, readFileSync(join(folder, name), "utf8")]);
  await wake(first, "codex", "gpt-6.2-sol");
  await called();
  const before = docs();
  await toggle();
  await assert.rejects(wake(second, "claude", "claude-opus-5-6"), /刚刚唤起过/);
  assert.deepEqual(docs(), before);
  assert.match(readFileSync(join(folder, "conference-handoff.md"), "utf8"), /第一场/);
  assert.equal((await read()).place.action.label, "退出会议");
});

test("自动唤起默认不触发；打开后只在达成共识时唤起原主控一次", async t => {
  const talked = async (t, { exclude = [], ...options }) => {
    const it = await lazy(t, { project: true, ...options });
    await it.toggle();
    await it.all({ rounds: 2, hands_on: false, exclude });
    await it.idle();
    return it;
  };
  await t.test("默认", async t => {
    const { woken, read } = await talked(t, {});
    const { place } = await read();
    assert.deepEqual([place.workshop.conclusion, place.action.label, existsSync(woken)], ["第 1 轮达成共识，提前结束", "退出会议", false]);
  });
  await t.test("达成共识", async t => {
    const { called } = await talked(t, { settings: { auto_handoff: true } }), { given } = await called();
    assert.deepEqual([given["--provider"], given["--model"]], ["claude", "claude-opus-5-6"]);
  });
  await t.test("只有一席", async t => {
    const { woken, read } = await talked(t, { settings: { auto_handoff: true }, exclude: ["1", GEMINI] });
    const { place } = await read();
    assert.deepEqual([place.workshop.conclusion, place.action.label, existsSync(woken)], ["第 1 轮达成共识，提前结束", "退出会议", false]);
  });
  await t.test("没有共识", async t => {
    const { woken, read } = await talked(t, { settings: { auto_handoff: true }, plan: { codex: MORE } });
    const { place } = await read();
    assert.deepEqual([place.workshop.conclusion, place.action.label, existsSync(woken)], ["2 轮结束，未达成共识", "退出会议", false]);
  });
});
