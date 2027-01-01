import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { startMaster } from "../dist/server/index.js";
import { acquireDataLock } from "../dist/server/lock.js";
import { pipeCall } from "../dist/server/pipe.js";
import { office as conference } from "./conference-sample.mjs";
import { appHtml, caller, cleanup, folder, pipeName, question, until } from "./office-sample.mjs";

function office(t) {
  const root = folder(t), dataDir = join(root, "data"), pipe = pipeName(root);
  return { dataDir, hostFile: () => JSON.parse(readFileSync(join(dataDir, "office.host.json"), "utf8")),
    async open(clientName, hostName, fields = {}) {
      const master = await startMaster({ dataDir, pipe, reportsDir: root, appHtml, hostName, token: randomBytes(32).toString("hex"), standby: true, standbyPollMs: 50, ...fields });
      let closed = false;
      const close = async () => { if (!closed) { closed = true; await master.close(); } };
      cleanup(t, close);
      const [a, b] = InMemoryTransport.createLinkedPair(), client = new Client({ name: clientName, version: "1" });
      await master.server.connect(b);
      await client.connect(a);
      const call = caller(client);
      return { call, close, ask: text => call("office_ask", question(text)), asks: async () => (await call("office_open")).asks.map(({ question, host }) => [question, host]) };
    } };
}

test("一步交接：新工具接手后内容原样接上，旧工具转为等待，还能接回来", async t => {
  const o = office(t);
  const old = await o.open("antigravity", "Neon");
  await old.ask("旧工具问的");
  const fresh = await o.open("codex", "Codex", { standbyPollMs: 60_000 });
  await assert.rejects(fresh.call("office_open"), /现在由 Neon（antigravity 1） 主控.*office_takeover/);
  const result = await fresh.call("office_takeover");
  assert.deepEqual([result.taken_over, result.previous, result.asks.length], [true, "Neon（antigravity 1）", 1]);
  await fresh.ask("新工具问的");
  // Each question keeps the name of the tool that asked it.
  const both = [["新工具问的", "Codex"], ["旧工具问的", "Neon"]];
  assert.deepEqual((await fresh.asks()).sort(), both);
  await assert.rejects(old.ask("还想问"), /现在由 Codex（codex 1） 主控/);
  assert.equal((await fresh.call("office_takeover")).reason, "already_host");
  assert.equal((await old.call("office_takeover")).taken_over, true);
  assert.deepEqual((await old.asks()).sort(), both);
});

test("会议正在回答时拒绝接手，用户同意打断后可以", async t => {
  const { toggle, say, open } = await conference(t, { delay: 2 });
  await toggle();
  await say("请看", "1");
  const fresh = await open(["conference"], { hostName: "B", standby: true, standbyPollMs: 60_000 });
  await assert.rejects(fresh.master.session.takeover(), /还有模型在回答/);
  assert.equal((await fresh.master.session.takeover(true)).taken_over, true);
  await assert.rejects(say("再问", "1"), /现在由 B/);
  await fresh.idle();
});

test("旧工具关闭后等待中的工具自动接上，正常退出不留交接文件", async t => {
  const o = office(t);
  const old = await o.open("a", "A");
  const waiting = await o.open("b", "B");
  await old.close();
  await until(() => waiting.call("office_open").catch(() => false), "自动接上");
  assert.equal(o.hostFile().name, "B");
  await waiting.close();
  assert.equal(existsSync(join(o.dataDir, "office.host.json")), false);
});

test("只有管道令牌不能要求交接，旧版主控给出手动步骤", async t => {
  const o = office(t);
  const old = await o.open("a", "A");
  const { pipe, token } = o.hostFile();
  await assert.rejects(pipeCall(pipe, token, "handover", { force: true }), /unauthorized/);
  await assert.rejects(pipeCall(pipe, token, "handover", { secret: "x" }), /unauthorized/);
  await old.close();
  const lock = acquireDataLock(o.dataDir);
  cleanup(t, () => lock.release());
  const fresh = await o.open("b", "B");
  await assert.rejects(fresh.call("office_takeover"), /旧版本，不能自动交接/);
});
