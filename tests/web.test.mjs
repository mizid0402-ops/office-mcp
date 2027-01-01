import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { startMaster } from "../dist/server/index.js";
import { panelPort } from "../dist/server/web.js";
import { appHtml, cleanup, folder, pipeName } from "./office-sample.mjs";
import { writeResult, writeRun, writeScript } from "./work-sample.mjs";

function request(url, { method = "GET", headers = {}, body } = {}) {
  return new Promise((done, reject) => {
    const call = httpRequest(url, { method, headers }, async response => {
      let text = "";
      for await (const chunk of response) text += chunk;
      done({ status: response.statusCode, text, headers: response.headers });
    });
    call.on("error", reject);
    call.end(body);
  });
}

function office(t) {
  const root = folder(t, "web"), dataDir = join(root, "data"), pipe = pipeName(root);
  const open = async (hostName, webPort) => {
    const master = await startMaster({ dataDir, pipe, reportsDir: root, workDir: join(root, "work"), notesDir: join(root, "notes"), appHtml, hostName, webPort,
      token: randomBytes(32).toString("hex"), standby: true, standbyPollMs: 60_000 });
    cleanup(t, () => master.close());
    master.session.connected({ name: hostName, version: "1" });
    return { session: master.session, hostFile: () => JSON.parse(readFileSync(join(dataDir, "office.host.json"), "utf8")) };
  };
  return Object.assign(open, { root });
}

const frame = { "sec-fetch-site": "same-origin", "sec-fetch-dest": "iframe" };
const caller = url => {
  const origin = url.slice(0, -1);
  return (name, input, headers = {}) => request(`${url}call`, { method: "POST",
    headers: { origin, "content-type": "application/json", ...headers }, body: JSON.stringify({ name, arguments: input }) });
};

test("网页面板只给本机页面用，操作仍要面板密钥", async t => {
  const { session } = await office(t)("A", 0);
  const url = session.panelUrl();
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  assert.match((await request(url)).text, /<iframe/);
  const page = await request(`${url}app.html`, { headers: frame });
  const panel_key = /office-panel-key" content="([^"]+)"/.exec(page.text)[1];
  assert.equal(page.headers["content-security-policy"], "frame-ancestors 'self'");
  for (const headers of [{}, { ...frame, "sec-fetch-site": "cross-site" }, { ...frame, "sec-fetch-dest": "empty" }]) {
    const refused = await request(`${url}app.html`, { headers });
    assert.equal(refused.status, 403);
    assert.doesNotMatch(refused.text, new RegExp(panel_key));
  }
  assert.equal((await request(url, { headers: { host: "evil.example.com" } })).status, 403);

  const call = caller(url);
  assert.equal((await call("ui_window", { panel_key }, { origin: "https://evil.example.com" })).status, 403);
  assert.equal((await call("ui_window", { panel_key }, { "content-type": "text/plain" })).status, 403);
  assert.match((await call("ui_window", {})).text, /仅限用户在面板中执行/);
  assert.match((await call("office_open", { panel_key })).text, /unknown_method/);
  const switched = JSON.parse((await call("ui_component", { panel_key, id: "steward", on: true })).text).structuredContent;
  assert.deepEqual(switched.components.filter(({ on }) => on).map(({ id }) => id), ["steward"]);
  assert.ok(session.running("steward"));
});

test("换主控后网页地址和密钥不变，等待中的工具会给出地址", async t => {
  const open = office(t);
  const port = 48_100 + Math.floor(Math.random() * 800);
  const a = await open("A", port);
  const url = a.session.panelUrl();
  const key = async () => /office-panel-key" content="([^"]+)"/.exec((await request(`${url}app.html`, { headers: frame })).text)[1];
  const panel_key = await key();
  assert.equal(a.hostFile().panel_url, url);
  const b = await open("B", port);
  assert.throws(() => b.session.window(), new RegExp(`浏览器打开 ${url}`));
  await b.session.takeover();
  assert.equal(b.session.panelUrl(), url);
  assert.equal(a.session.panelUrl(), undefined);
  assert.equal(await key(), panel_key);
  assert.equal(JSON.parse((await caller(url)("ui_window", { panel_key })).text).structuredContent.asks.length, 0);
  assert.equal(b.hostFile().name, "B");
});

test("端口被占用时顺延，同一数据目录的默认端口固定", async t => {
  const first = await office(t)("A", 0);
  const port = Number(new URL(first.session.panelUrl()).port);
  const second = await office(t)("B", port);
  assert.notEqual(second.session.panelUrl(), first.session.panelUrl());
  assert.equal(panelPort("x/data"), panelPort("x/data"));
});

/** The page's own calls, as a browser makes them. */
async function page(session) {
  const url = session.panelUrl(), call = caller(url);
  const panel_key = /office-panel-key" content="([^"]+)"/.exec((await request(`${url}app.html`, { headers: frame })).text)[1];
  const raw = async (name, input) => call(name, input);
  return { raw, call: async (name, input = {}) => {
    const answer = await call(name, { panel_key, ...input });
    assert.equal(answer.status, 200, answer.text);
    return JSON.parse(answer.text).structuredContent;
  } };
}
const ago = minutes => new Date(Date.now() - minutes * 60_000).toISOString();

test("窗口：任务和报告进待看，看过的可标回未看，共用文件可读", async t => {
  const open = office(t), work = join(open.root, "work"), now = new Date();
  writeRun(work, "1", { task_id: "a", title: "登录页", started: ago(9), ended: ago(8) }, { answer: "完成" });
  writeResult(work, "a", "## 结论\n\n通过。");
  const { call } = await page((await open("A", 0)).session);
  // Reports from before the first look are not news.
  await call("ui_inbox");
  const month = join(open.root, `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`);
  mkdirSync(month);
  writeFileSync(join(month, "r.md"), "---\ntitle: 复核报告\n---\n\n两处需修改。\n");
  mkdirSync(join(open.root, "notes"));
  writeFileSync(join(open.root, "notes", "协作要求.md"), "# 协作要求\n\n## 先跑测试\n");
  const seen = ({ tasks, reports }) => [tasks[0].seen, reports[0].seen];
  const first = await call("ui_inbox"), [{ id }] = first.reports;
  assert.deepEqual([first.tasks[0].title, first.reports[0].title, ...seen(first)], ["登录页", "复核报告", false, false]);
  assert.deepEqual((await call("ui_work", { task_id: "a" })).items.map(item => item.kind), ["task", "answer", "result"]);
  const { at: version } = await call("ui_report", { id });
  await call("ui_reading", { id: "task:a", version: first.tasks[0].at, at: 1, done: true });
  await call("ui_reading", { id: `report:${id}`, version, at: 1, done: true });
  assert.deepEqual(seen(await call("ui_inbox")), [true, true]);
  assert.deepEqual(seen(await call("ui_report_seen", { id, seen: false })), [true, false]);
  assert.deepEqual(seen(await call("ui_report_seen", { seen: true })), [true, true]);
  assert.match((await call("ui_note", { kind: "rules" })).text, /先跑测试/);
});

test("窗口：回答中的消息可撤回，答完的立即回答，停止只留请求", async t => {
  const open = office(t), work = join(open.root, "work"), script = writeScript(open.root);
  const python = process.platform === "win32" ? "python" : "python3";
  const dir = writeRun(work, "1", { task_id: "a", started: ago(5), status: "running", script, python });
  writeRun(work, "2", { task_id: "b", started: ago(5), ended: ago(4), script, python }, { answer: "完成" });
  const { call } = await page((await open("A", 0)).session);
  const queued = (await call("ui_work_say", { run_id: "1", text: "问" })).items.at(-1);
  assert.equal(queued.state, "queued");
  assert.equal((await call("ui_work_withdraw", { run_id: "1", message_id: queued.id })).text, "问");
  await call("ui_work_stop", { run_id: "1" });
  assert.ok(existsSync(join(dir, "stop")));
  assert.equal((await call("ui_work_say", { run_id: "2", text: "再问" })).items.at(-1).text, "再问");
});

test("窗口的每个操作都要面板密钥", async t => {
  const { raw } = await page((await office(t)("A", 0)).session);
  for (const [name, input] of Object.entries({ ui_inbox: {}, ui_work: { task_id: "a" }, ui_work_say: { run_id: "1", text: "问" }, ui_work_stop: { run_id: "1" },
    ui_work_withdraw: { run_id: "1", message_id: randomUUID() }, ui_report: { id: "r" }, ui_report_seen: { seen: true }, ui_note: { kind: "rules" } })) {
    for (const key of [{}, { panel_key: "x" }]) assert.match((await raw(name, { ...input, ...key })).text, /仅限用户在面板中执行/, name);
  }
});
