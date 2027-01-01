import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { startMaster } from "../dist/server/index.js";
import { serviceEnv } from "../dist/server/launch.js";
import { appHtml, caller, cleanup, folder, pipeName, question } from "./office-sample.mjs";

const entry = resolve("dist/server/index.js");

function office(t) {
  const root = folder(t, "service"), dataDir = join(root, "data"), pipe = pipeName(root);
  const port = 48_100 + Math.floor(Math.random() * 800);
  const hostFile = () => JSON.parse(readFileSync(join(dataDir, "office.host.json"), "utf8"));
  const clients = [];
  cleanup(t, async () => {
    for (const client of clients) await client.close().catch(() => {});
    try { if (hostFile().service) process.kill(hostFile().pid); } catch { /* Already stopped. */ }
    await delay(300);
  });
  return { root, dataDir, pipe, port, hostFile, async open(name, ...flags) {
    const client = new Client({ name: name.toLowerCase(), version: "1" });
    clients.push(client);
    await client.connect(new StdioClientTransport({ command: process.execPath, stderr: "ignore", args: [entry, "--data-dir", dataDir,
      "--pipe", pipe, "--web-port", String(port), "--host-name", name, "--work-dir", join(root, "work"), "--reports-dir", join(root, "reports"), ...flags] }));
    const call = caller(client);
    return { client, call, ask: text => call("office_ask", question(text)).then(({ asks: [{ ask_id }] }) => ask_id),
      questions: async ids => (await call("office_ask", { ask_ids: ids, wait_sec: 0 })).asks.map(ask => ask.question) };
  } };
}

test("两个工具同时用同一个办公室：不抢主控、不丢问题，工具关掉后网页还在", async t => {
  const o = office(t);
  const [a, b] = await Promise.all([o.open("Claude"), o.open("Antigravity")]);
  const [first, second] = await Promise.all([a.call("office_open"), b.call("office_open")]);
  assert.equal(first.panel_url, second.panel_url);
  const { pid, service } = o.hostFile();
  assert.equal(service, true);

  await Promise.all([a, b].flatMap(({ ask }, i) => Array.from({ length: 10 }, (_, n) => ask(`${i}-${n}`))));
  const { asks } = await b.call("office_open");
  assert.equal(new Set(asks.map(ask => ask.question)).size, 20);
  for (const ask of asks) assert.equal(ask.host, ask.question.startsWith("0-") ? "Claude" : "Antigravity");
  assert.equal((await b.call("office_takeover")).reason, "shared");

  const page = await b.client.readResource({ uri: "ui://office/app.html" });
  const panel_key = /office-panel-key" content="([^"]+)"/.exec(page.contents[0].text)[1];
  await a.client.close();
  await b.client.close();
  await delay(500);
  const response = await fetch(`${first.panel_url}call`, { method: "POST",
    headers: { origin: first.panel_url.slice(0, -1), "content-type": "application/json" },
    body: JSON.stringify({ name: "ui_window", arguments: { panel_key } }) });
  assert.equal((await response.json()).structuredContent.asks.length, 20);
  assert.equal(o.hostFile().pid, pid);
});

test("Claude 里只留网页，不再往对话里嵌面板；其他工具和不开网页时照旧", async t => {
  const o = office(t);
  let clientOf;
  const panelOf = async (name, ...flags) => {
    const { client } = await o.open(name, ...flags);
    clientOf = client;
    return (await client.listTools()).tools.find(x => x.name === "office_open")._meta?.ui?.resourceUri;
  };
  assert.equal(await panelOf("claude-code"), undefined);
  assert.match(clientOf.getInstructions(), /进办公室/);
  assert.equal(await panelOf("antigravity"), "ui://office/app.html");
  assert.equal(await panelOf("claude-code", "--no-web"), "ui://office/app.html");
});

test("服务没了会自动重开，没做完的调用不会重复", async t => {
  const o = office(t);
  const a = await o.open("Claude");
  const first = await a.ask("第一个");
  const { pid } = o.hostFile();
  process.kill(pid, "SIGKILL");
  if (process.platform !== "win32") rmSync(o.pipe);
  await delay(300);
  const second = await a.ask("第二个");
  assert.notEqual(o.hostFile().pid, pid);
  assert.deepEqual(await a.questions([first, second]), ["第一个", "第二个"]);
  assert.equal((await a.call("office_open")).asks.length, 2);
});

test("数据由旧方式的进程占着时说明原因，用户同意后交给服务", async t => {
  const o = office(t);
  const old = await o.open("Old", "--no-service", "--no-web");
  const id = await old.ask("旧的");
  const a = await o.open("Claude");
  await assert.rejects(a.call("office_open"), /由 Old/);
  const taken = await a.call("office_takeover");
  assert.equal(taken.taken_over, true);
  assert.match(taken.previous, /^Old/);
  assert.equal(o.hostFile().service, true);
  assert.deepEqual(await a.questions([id]), ["旧的"]);
  await assert.rejects(old.call("office_takeover"), /独立服务统一管理/);
});

test("服务启动不了时退回本进程", async t => {
  const o = office(t);
  let launches = 0;
  const master = await startMaster({ dataDir: o.dataDir, pipe: o.pipe, token: "t", reportsDir: o.root, appHtml, hostName: "Claude", standby: true, launch: async () => { launches++; } });
  cleanup(t, () => master.close());
  for (let i = 0; i < 2; i++) assert.deepEqual((await master.session.call("office_open", {}, () => master.session.window().overview())).asks, []);
  assert.equal(launches, 1);
});

test("服务不沿用启动它的那个对话的环境", () => {
  const env = { PATH: "p", ANTHROPIC_API_KEY: "k", CLAUDE_CODE_OAUTH_TOKEN: "x", CLAUDE_CODE_GIT_BASH_PATH: "g" };
  assert.deepEqual(serviceEnv(env), env);
  assert.deepEqual(serviceEnv({ ...env, CLAUDECODE: "1" }), { PATH: "p", ANTHROPIC_API_KEY: "k", CLAUDE_CODE_GIT_BASH_PATH: "g" });
});
