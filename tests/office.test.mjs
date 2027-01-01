import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { OfficeDb } from "../dist/server/db.js";
import { startMaster } from "../dist/server/index.js";
import { acquireDataLock } from "../dist/server/lock.js";
import { pipeCall, startPipe } from "../dist/server/pipe.js";
import { appHtml, caller, cleanup, folder, pipeName, question, until } from "./office-sample.mjs";
import { writeResult, writeRun } from "./work-sample.mjs";

const ago = minutes => new Date(Date.now() - minutes * 60_000).toISOString();
const settings = root => ({ dataDir: join(root, "data"), reportsDir: join(root, "reports"), workDir: join(root, "work"), appHtml, token: "t", pipe: pipeName(root) });

async function master(t, options) {
  const found = await startMaster(options);
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await found.close(); } };
  cleanup(t, close);
  return { ...found, close, asks: () => found.session.window().asks.list().map(ask => ask.question) };
}

/** The office as a program starts it, holding the data itself. */
async function program(t, args, more = {}) {
  const { OFFICE_REPORTS_DIR: _, ...env } = process.env;
  const transport = new StdioClientTransport({ command: process.execPath, stderr: "ignore", args: [resolve("dist/server/index.js"), "--no-service", "--no-web", ...args], env: { ...env, ...more } });
  const client = new Client({ name: "test", version: "1" });
  cleanup(t, () => client.close().catch(() => {}));
  await client.connect(transport);
  return { client, transport, call: caller(client) };
}

test("同一管道只能有一个办公室，后来的启动失败，原来的照常使用", async t => {
  const first = settings(folder(t)), second = { ...settings(folder(t)), pipe: first.pipe };
  const { session } = await master(t, first);
  await assert.rejects(startMaster(second), { code: "EADDRINUSE" });
  // What failed has let go of its data.
  await master(t, { ...second, pipe: pipeName(second.reportsDir.replace(/reports$/, "")) });
  assert.ok(session.window());
});

test("数据目录只由一个进程使用，正常关闭后可立即重开，内容都在", async t => {
  const options = settings(folder(t)), second = { ...options, pipe: pipeName(folder(t)) };
  const first = await master(t, options);
  first.session.window().asks.put({ ...question("关闭前的问题"), urgent: false, host: null });
  await assert.rejects(startMaster(second), { message: `数据目录已被另一个办公室进程占用：${options.dataDir}` });
  assert.deepEqual(first.asks(), ["关闭前的问题"]);
  await first.close();
  assert.deepEqual((await master(t, second)).asks(), ["关闭前的问题"]);

  const empty = settings(folder(t)), lock = acquireDataLock(empty.dataDir);
  cleanup(t, () => lock.release());
  await assert.rejects(startMaster(empty), /已被另一个办公室进程占用/);
  assert.equal(existsSync(join(empty.dataDir, "office.sqlite")), false);
});

test("进程被强制结束后，同一数据目录可立即启动", async t => {
  const options = settings(folder(t));
  const { call, transport } = await program(t, ["--data-dir", options.dataDir, "--pipe", options.pipe, "--work-dir", options.workDir]);
  await call("office_ask", question("结束前的问题"));
  const restart = { ...options, pipe: pipeName(folder(t)) };
  await assert.rejects(startMaster(restart), /已被另一个办公室进程占用/);
  // On Windows this ends the process the hard way, like taskkill /F.
  process.kill(transport.pid, "SIGKILL");
  await until(() => transport.pid === null, "进程结束");
  assert.deepEqual((await master(t, restart)).asks(), ["结束前的问题"]);
});

test("以前的启动参数仍可使用，旧话题的数据原样保留", async t => {
  const options = settings(folder(t)), file = join(options.dataDir, "office.sqlite");
  mkdirSync(options.dataDir, { recursive: true });
  const before = new DatabaseSync(file);
  before.exec("CREATE TABLE topics (id TEXT PRIMARY KEY, title TEXT); INSERT INTO topics VALUES ('t1', '以前的话题'); CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  before.close();
  writeFileSync(join(options.dataDir, "components.json"), JSON.stringify({ enabled: ["meeting", "steward"] }));
  const { client, call } = await program(t, ["--data-dir", options.dataDir, "--pipe", options.pipe, "--work-dir", options.workDir, "--app-html", resolve("dist/app/app.html"),
    "--fake-runner", "--seats-config", join(options.dataDir, "none.json"), "--workdir", options.dataDir, "--components", "meeting"]);
  await call("office_ask", question("新的问题"));
  const page = (await client.readResource({ uri: "ui://office/app.html" })).contents[0].text;
  const panel_key = /office-panel-key" content="([^"]+)"/.exec(page)[1];
  assert.deepEqual((await call("ui_window", { panel_key })).components.filter(({ on }) => on).map(({ id }) => id), ["steward"]);
  await client.close();
  const after = new DatabaseSync(file, { readOnly: true });
  cleanup(t, () => after.close());
  assert.equal(after.prepare("SELECT title FROM topics").get().title, "以前的话题");
});

test("报告目录按命令行、环境变量、数据目录的顺序取用", async t => {
  await Promise.all([{}, { env: true }, { env: true, flag: true }].map(async ({ env, flag }) => {
    const root = folder(t), options = settings(root), other = join(root, "env-reports");
    // Only what ended since the office keeps reports gets one.
    const db = new OfficeDb(options.dataDir);
    db.setSetting("reports_since", ago(60));
    db.close();
    writeRun(options.workDir, "1", { task_id: "a", title: "登录页", started: ago(9), ended: ago(8) }, { answer: "完成" });
    writeResult(options.workDir, "a", "## 结论\n\n通过。");
    await program(t, ["--data-dir", options.dataDir, "--pipe", options.pipe, "--work-dir", options.workDir, ...flag ? ["--reports-dir", options.reportsDir] : []],
      env ? { OFFICE_REPORTS_DIR: other } : {});
    const expected = flag ? options.reportsDir : env ? other : join(options.dataDir, "reports");
    await until(() => existsSync(expected) && readdirSync(expected, { recursive: true }).some(name => String(name).endsWith(".md")), `报告写入 ${expected}`);
    if (flag) assert.equal(existsSync(other), false);
  }));
});

test("管道任一端断开都不影响后面的调用", async t => {
  const pipe = pipeName(folder(t)), names = ["net.server.socket", "net.client.socket"], sockets = {};
  for (const name of names) {
    const note = ({ socket }) => { sockets[name] = socket; };
    channel(name).subscribe(note);
    cleanup(t, () => channel(name).unsubscribe(note));
  }
  let side = names[0];
  cleanup(t, await startPipe(pipe, "t", () => {
    sockets[side]?.destroy(new Error("断开"));
    return "正常";
  }));
  await assert.rejects(pipeCall(pipe, "t", "read", {}), /Named Pipe 已关闭|ECONNRESET/);
  side = names[1];
  await assert.rejects(pipeCall(pipe, "t", "read", {}), /断开/);
  side = "";
  assert.equal(await pipeCall(pipe, "t", "read", {}), "正常");
});

test("页面是单个文件，没有写死的颜色，也没有乱码", () => {
  assert.deepEqual(readdirSync(resolve("dist/app")), ["window.html"]);
  const page = readFileSync(appHtml, "utf8"), styles = [...page.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map(([, css]) => css);
  assert.doesNotMatch(page, /<script\b[^>]*\bsrc=|<link\b[^>]*\brel=["']?stylesheet/i);
  assert.match(styles.join(""), /--color-background-primary/);
  for (const css of styles) assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(/i);
  for (const dir of ["src/server", "src/app", "dist/server", "dist/app"]) {
    for (const name of readdirSync(dir).filter(name => /\.(?:ts|js|html)$/.test(name))) assert.doesNotMatch(readFileSync(join(dir, name), "utf8"), /\?{4,}/, name);
  }
});
