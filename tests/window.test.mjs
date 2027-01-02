import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { OfficeDb } from "../dist/server/db.js";
import { startMaster } from "../dist/server/index.js";
import { OfficeWindow } from "../dist/server/window.js";
import { writeResult, writeRun } from "./work-sample.mjs";

const ago = minutes => new Date(Date.now() - minutes * 60_000).toISOString();
const wait = ms => new Promise(done => setTimeout(done, ms));

/** Undone in reverse: Windows does not delete a folder while a database in it is open. */
const undo = new WeakMap();
function cleanup(t, step) {
  if (!undo.has(t)) {
    undo.set(t, []);
    t.after(async () => { for (const step of undo.get(t).reverse()) await step(); });
  }
  undo.get(t).push(step);
}

async function until(list, count) {
  for (let i = 0; i < 100; i++) {
    const found = await list();
    if (found.length === count) return found;
    await wait(20);
  }
  assert.fail("没有等到");
}

function folder(t) {
  const root = mkdtempSync(resolve("tests", ".window-"));
  cleanup(t, () => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return root;
}

function open(t) {
  const root = folder(t), db = new OfficeDb(join(root, "data"));
  cleanup(t, () => db.close());
  return { root, work: join(root, "work"), reports: join(root, "reports"), window: new OfficeWindow(db, { reportsDir: join(root, "reports"), workDir: join(root, "work") }) };
}

const options = (...texts) => texts.map(text => ({ text, effect: `选${text}的结果` }));

async function office(t, { prepare, ...options } = {}) {
  const root = folder(t);
  prepare?.(root);
  const pipe = process.platform === "win32" ? `\\\\.\\pipe\\office-mcp-test-${randomUUID()}` : join(root, "pipe");
  const master = await startMaster({ dataDir: join(root, "data"), reportsDir: join(root, "reports"), workDir: join(root, "work"), appHtml: resolve("dist/app/window.html"),
    pipe, token: "t", ...options });
  cleanup(t, () => master.close());
  const [near, far] = InMemoryTransport.createLinkedPair(), client = new Client({ name: options.client ?? "codex-mcp-client", version: "1" });
  await master.server.connect(far);
  await client.connect(near);
  const page = (await client.readResource({ uri: "ui://office/app.html" })).contents[0].text;
  const panel_key = /office-panel-key" content="([^"]+)"/.exec(page)[1];
  const call = async (name, input = {}) => {
    const answer = await client.callTool({ name, arguments: { ...input, ...name.startsWith("ui_") ? { panel_key } : {} } });
    if (answer.isError) throw new Error(answer.content[0].text);
    return answer.structuredContent;
  };
  return { root, master, client, call, page };
}

test("窗口不加载组件的代码", () => {
  const seen = new Set(), visit = path => {
    if (seen.has(path)) return;
    seen.add(path);
    for (const [, name] of readFileSync(path, "utf8").matchAll(/^(?:import|export)\b[^;]*?from "(\.[^"]+)"/gm)) visit(resolve(dirname(path), name));
  };
  visit(resolve("dist/server/index.js"));
  const names = [...seen].map(path => path.replace(/.*[\\/]/, ""));
  assert.ok(names.includes("window.js"));
  for (const name of ["conference.js", "providers.js", "steward.js", "supply.js", "engine.js", "endpoint.js", "keys.js", "ccswitch.js"]) assert.ok(!names.includes(name), name);
});

test("默认只有窗口；组件可开启、可关闭，重开后保持", async t => {
  const { root, client, call, master, page } = await office(t);
  const names = async () => (await client.listTools()).tools.map(({ name }) => name).filter(name => name.startsWith("office_")).sort();
  assert.deepEqual(await names(), ["office_ask", "office_note", "office_open", "office_takeover"]);
  assert.match(page, /id="home"/);
  assert.match(client.getInstructions(), /这里不派活/);
  assert.deepEqual(Object.keys(await call("office_open")).sort(), ["asks", "library", "notes", "panel_url", "tasks"]);
  assert.deepEqual((await call("ui_window")).components.map(({ id, on }) => [id, on]), [["conference", false], ["providers", false], ["steward", false]]);
  await assert.rejects(call("ui_component", { id: "other", on: true }), /组件不存在/);

  const on = list => list.filter(({ on }) => on).map(({ id }) => id);
  assert.deepEqual(on((await call("ui_component", { id: "steward", on: true })).components), ["steward"]);
  assert.ok(master.session.running("steward"));
  assert.deepEqual(JSON.parse(readFileSync(join(root, "data", "components.json"), "utf8")).enabled, ["steward"]);
  assert.deepEqual(on((await call("ui_component", { id: "steward", on: false })).components), []);
  await call("ui_component", { id: "steward", on: true });
  await master.close();
  const again = { dataDir: join(root, "data"), reportsDir: join(root, "reports"), workDir: join(root, "work"), appHtml: resolve("dist/app/window.html"),
    pipe: process.platform === "win32" ? `\\\\.\\pipe\\office-mcp-test-${randomUUID()}` : join(root, "pipe2"), token: "t" };
  const second = await startMaster(again);
  cleanup(t, () => second.close());
  assert.ok(second.session.running("steward"));
  await second.session.switchComponent("steward", false);
  assert.throws(() => second.session.running("steward"), /未开启/);
});

test("组件启动失败只停用自己", async t => {
  const { call } = await office(t, { components: ["providers", "steward"], prepare: root => {
    mkdirSync(join(root, "data"), { recursive: true });
    writeFileSync(join(root, "data", "providers"), "");
    writeFileSync(join(root, "data", "providers.json"), "{");
  } });
  const { providers, steward } = Object.fromEntries((await call("ui_window")).components.map(part => [part.id, part]));
  assert.equal(providers.on, false);
  assert.ok(providers.error);
  assert.equal(steward.on, true);
  await call("ui_inbox");
});

test("待决定：主控等到用户的选择，或之后再来取；回答过的不能改", async t => {
  const { call } = await office(t);
  const asked = call("office_ask", { question: "历史重复数据删除还是合并？", options: options("合并", "删除"), urgency: "normal", recommended: 0, advice: "可追溯" });
  const [ask] = await until(async () => (await call("ui_window")).asks, 1);
  assert.deepEqual([ask.question, ask.options, ask.recommended, ask.host], ["历史重复数据删除还是合并？", options("合并", "删除"), 0, "codex-mcp-client"]);
  await wait(50);
  const answered = await call("ui_ask_answer", { ask_id: ask.id, answer: "合并" });
  assert.deepEqual([answered.waiting, answered.asks], [true, []]);
  assert.deepEqual(await asked, { asks: [{ ask_id: ask.id, question: ask.question, status: "answered", answer: "合并" }] });
  await assert.rejects(call("ui_ask_answer", { ask_id: ask.id, answer: "删除" }), /已处理/);

  const [later] = (await call("office_ask", { question: "用哪种？", options: options("A", "B"), urgency: "normal", wait_sec: 0 })).asks;
  assert.equal(later.status, "open");
  assert.equal((await call("ui_ask_answer", { ask_id: later.ask_id, answer: "都不用" })).waiting, false);
  assert.equal((await call("office_ask", { ask_id: later.ask_id })).asks[0].answer, "都不用");
  const [gone] = (await call("office_ask", { question: "还要吗？", options: options("要", "不要"), urgency: "normal", wait_sec: 0 })).asks;
  assert.equal((await call("office_ask", { ask_ids: [gone.ask_id], withdraw: true })).asks[0].status, "withdrawn");
  assert.deepEqual((await call("ui_window")).asks, []);
  await assert.rejects(call("office_ask", { question: "只有问题" }), /options/);
});

test("几个问题一起等：不论先答哪个，全部答完才返回", async t => {
  const { call } = await office(t, { client: "claude-code" });
  for (const question of ["一", "二"]) await call("office_ask", { question, options: options("A", "B"), urgency: "normal", wait_sec: 0 });
  let back = false;
  const last = call("office_ask", { question: "三", options: options("A", "B"), urgency: "normal" }).finally(() => { back = true; });
  const asks = await until(async () => (await call("ui_window")).asks, 3), id = question => asks.find(ask => ask.question === question).id;
  await wait(300);
  for (const question of ["三", "一"]) assert.equal((await call("ui_ask_answer", { ask_id: id(question), answer: question })).waiting, true);
  await wait(400);
  assert.equal(back, false);
  await call("ui_ask_answer", { ask_id: id("二"), answer: "二" });
  assert.deepEqual((await last).asks.map(({ question, answer }) => [question, answer]), [["一", "一"], ["二", "二"], ["三", "三"]]);
});

test("问题的出处：只认记录里的原句，指到那一条和那一轮", async t => {
  const { root, call } = await office(t), work = join(root, "work"), base = { task_id: "a", title: "入账", host: "claude" };
  writeRun(work, "1", { ...base, scene: "plan", provider: "codex", model: "gpt-6.3-astra", started: ago(9), ended: ago(8) }, { task: "出方案", answer: "## 风险\n\n- 历史数据**可能已有重复**，需先清理" });
  writeRun(work, "2", { ...base, scene: "cross-check", provider: "claude", model: "claude-opus-5-6", started: ago(7), ended: ago(6) }, { task: "复核", answer: "同意先清理。" });
  const ask = (question, quote, task_id = "a") => call("office_ask", { question, options: options("A", "B"), urgency: "normal", wait_sec: 0, task_id, quote });
  assert.equal((await ask("一", "历史数据可能已有重复，需先清理")).quote_found, true);
  assert.equal((await ask("二", "同意先清理。")).quote_found, true);
  assert.equal((await ask("三", "没有说过的话")).quote_found, false);
  assert.equal((await ask("四", "同意先清理。", "b")).quote_found, false);
  const sources = (await call("ui_window")).asks.map(({ task, source }) => [task, source]);
  assert.deepEqual(sources, [["入账", { item: "1-answer", from: "GPT · Astra · 第 1 轮 · 出方案" }], ["入账", { item: "2-answer", from: "Claude · Opus 5.6 · 第 2 轮 · 复核" }], ["入账", null], [null, null]]);
  assert.equal((await call("ui_window")).tasks[0].seen, false);
});

test("待决定按紧急度排序；低风险的不放进来，也不影响等其他问题", async t => {
  const { call } = await office(t);
  const ask = (question, urgency, wait_sec = 0) => call("office_ask", { question, options: options("A", "B"), urgency, wait_sec });
  await assert.rejects(ask("没写紧急度"), /urgency/);
  await assert.rejects(call("office_ask", { question: "没写理由", options: options("A", "B"), urgency: "high", recommended: 0 }), /advice/);
  assert.match((await call("office_ask", { question: "只有低风险", options: options("A", "B"), urgency: "low" })).decide, /自行决定/);
  await ask("一", "normal"); await ask("二", "high"); await ask("三", "normal"); await ask("四", "high");
  const low = await ask("五", "low");
  assert.deepEqual(low.asks, []);
  const { asks } = await call("ui_window");
  assert.deepEqual(asks.map(({ question }) => question), ["二", "四", "一", "三"]);
  const last = call("office_ask", { question: "六", options: options("A", "B"), urgency: "low" });
  for (const { id } of asks) await call("ui_ask_answer", { ask_id: id, answer: "A" });
  const settled = await last;
  assert.equal(settled.asks.length, 4);
  assert.match(settled.decide, /自行决定/);
});

test("模型库只列三家能用的型号，multi-model 不在时用备份", t => {
  const { work, window } = open(t), path = join(work, "models.json");
  assert.equal(window.library.read().from, "none");
  mkdirSync(work);
  writeFileSync(path, JSON.stringify({ updated_at: "2026-12-30", tiers: {
    deep: { gpt: { id: "gpt-6.3-astra", status: "verified" }, claude: { id: "claude-fable", status: "placeholder" }, gemini: { id: "gemini-carbon", status: "placeholder" } },
    main: { gpt: { id: "gpt-6.2-sol", status: "verified" }, claude: { id: "claude-opus-5-6", status: "verified" }, gemini: { id: "gemini-4-neon", status: "host_only" }, other: { id: "x", status: "verified" } } } }));
  const { from, updated, makers } = window.library.read();
  assert.deepEqual([from, updated], ["skill", "2026-12-30"]);
  assert.deepEqual(makers.map(({ id, models, own }) => [id, models, own]),
    [["claude", ["claude-opus-5-6"], false], ["gpt", ["gpt-6.3-astra", "gpt-6.2-sol"], false], ["gemini", ["gemini-4-neon"], true]]);
  rmSync(path);
  const off = () => window.library.read().makers.filter(({ off }) => off).map(({ id }) => id), file = join(work, "switches.json");
  assert.deepEqual(off(), []);
  window.library.use("gpt", false);
  window.library.use("claude", false);
  // The names the skill's script uses.
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { off: ["codex", "claude"] });
  assert.deepEqual(off(), ["claude", "gpt"]);
  window.library.use("gpt", true);
  assert.deepEqual(off(), ["claude"]);
  // The script refuses everybody then, and the page says the same.
  writeFileSync(file, "{");
  assert.deepEqual(off(), ["claude", "gpt", "gemini"]);
  rmSync(file);
  assert.throws(() => window.library.use("other", false), /没有这家公司/);
  assert.deepEqual(window.library.read(), { from: "copy", updated, makers });
  writeFileSync(path, "{");
  assert.equal(window.library.read().from, "copy");
});

test("任务结束后存一份报告：结论在最前，再聊时更新同一份，不在待看里重复", t => {
  const { work, reports, window } = open(t), at = new Date();
  const month = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}`, files = () => existsSync(join(reports, month)) ? readdirSync(join(reports, month)) : [];
  // Over before the office kept reports.
  writeRun(work, "0", { task_id: "old", title: "旧任务", started: ago(300), ended: ago(299) }, { answer: "旧" });
  window.db.setSetting("reports_since", ago(200));
  writeRun(work, "1", { task_id: "a", title: "支付: 回调/重复_入账", scene: "plan", host: "claude", provider: "codex", model: "gpt-6.3-astra", started: ago(9), ended: ago(8) },
    { task: "独立出方案", answer: "## 方案\n\n加唯一索引。\n\n```\n# 注释\n```" });
  writeRun(work, "2", { task_id: "a", scene: "plan", host: "claude", provider: "claude", model: "claude-opus-5-6", started: ago(9), ended: ago(7) }, { task: "独立出方案", answer: "用队列。" });
  window.reports.sweep();
  assert.deepEqual(files(), []);
  writeResult(work, "a", "## 结论\n\n采用唯一索引。\n\n## 未验证\n\n- 压力测试");
  window.reports.sweep();
  const [name] = files(), read = () => readFileSync(join(reports, month, name), "utf8");
  assert.match(name, /^\d{8}-\d{4}_支付 回调 重复 入账_多模型\.md$/);
  assert.equal(files().length, 1);
  const text = read();
  assert.match(text, /^# 支付: 回调\/重复_入账\n\n采用唯一索引。\n/);
  assert.match(text, /\n## 1\. 出方案（2 个模型 · 2 分 0 秒）\n\n### Claude Code 发给 GPT · Astra、Claude · Opus 5\.6\n\n独立出方案\n\n### GPT · Astra\n\n##### 方案\n/);
  assert.match(text, /\n# 注释\n/);
  assert.equal(window.work.list().find(({ id }) => id === "a").seen, false);
  assert.deepEqual(window.inbox.list(), []);

  writeRun(work, "2", { task_id: "a", scene: "plan", host: "claude", provider: "claude", model: "claude-opus-5-6", started: ago(9), ended: new Date(Date.now() + 2000).toISOString() }, { task: "独立出方案", answer: "用队列。",
    turns: [{ id: "q", time: ago(1), role: "user", text: "多花多少？" }, { id: "q", time: ago(1), role: "model", text: "两天。", seconds: 3 }] });
  window.reports.sweep();
  assert.equal(files().length, 1);
  assert.match(read(), /### 用户发给 Claude · Opus 5\.6\n\n多花多少？\n\n### Claude · Opus 5\.6 回复\n\n两天。/);
});

test("懒加载默认 30 分钟，只能选三档，重开后保持", async t => {
  const { call, master } = await office(t);
  assert.equal((await call("ui_window")).lazy, 30);
  assert.equal((await call("ui_lazy", { minutes: 15 })).lazy, 15);
  await assert.rejects(call("ui_lazy", { minutes: 20 }));
  assert.equal(master.session.window().db.setting("lazy_minutes", ""), "15");
});

test("任务排版默认分节目录，可在两种模式间切换，重开后保持", async t => {
  const { root, call, master } = await office(t);
  assert.equal((await call("ui_window")).layout, "outline");
  assert.equal((await call("ui_layout", { layout: "summary" })).layout, "summary");
  await assert.rejects(call("ui_layout", { layout: "other" }));
  assert.equal((await call("ui_window")).layout, "summary");
  await master.close();

  const { call: reopened, master: second } = await office(t, { dataDir: join(root, "data") });
  assert.equal((await reopened("ui_window")).layout, "summary");
  assert.equal((await reopened("ui_layout", { layout: "outline" })).layout, "outline");
  second.session.window().db.setSetting("work_layout", "other");
  assert.equal((await reopened("ui_window")).layout, "outline");
});

test("待看清单：报告改写后显示新内容", t => {
  const { reports, window } = open(t), at = new Date(), month = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}`;
  mkdirSync(join(reports, month), { recursive: true });
  const path = join(reports, month, "a.md");
  writeFileSync(path, "# 一\n\n甲");
  assert.equal(window.inbox.list()[0].title, "一");
  writeFileSync(path, "# 二\n\n乙");
  assert.deepEqual(window.inbox.list().map(({ title, lead }) => [title, lead]), [["二", "乙"]]);
});
