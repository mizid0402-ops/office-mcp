import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { startMaster } from "../dist/server/index.js";
import { writeRun, writeScript } from "./work-sample.mjs";

const python = process.platform === "win32" ? "python" : "python3";
export const ago = minutes => new Date(Date.now() - minutes * 60_000).toISOString();
export const wait = ms => new Promise(done => setTimeout(done, ms));
export async function until(check, message) {
  for (let i = 0; i < 300; i++) {
    const found = await check();
    if (found) return found;
    await wait(50);
  }
  assert.fail(message);
}

/** An office on a folder of its own, with two models that have each given a plan. */
export async function office(t, { components = ["conference"], delay = 0 } = {}) {
  const root = mkdtempSync(resolve("tests", ".conference-")), work = join(root, "work"), script = writeScript(work, { delay });
  const masters = [];
  let panel_key;
  t.after(async () => {
    for (const master of masters) await master.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  writeFileSync(join(work, "models.json"), JSON.stringify({ tiers: {
    deep: { gpt: { id: "gpt-6.3-astra", status: "verified" }, gemini: { id: "gemini-4-neon", status: "host_only" } },
    main: { gpt: { id: "gpt-6.2-sol", status: "verified" }, claude: { id: "claude-opus-5-6", status: "verified" } } } }));
  const run = (id, provider, model, more = {}, files = {}) =>
    writeRun(work, id, { task_id: "a", title: "支付回调", scene: "plan", host: "claude", provider, model, started: ago(9), ended: ago(8), script, python, ...more }, { task: "独立出方案", ...files });
  const dirs = { g: run("1", "codex", "gpt-6.3-astra", {}, { answer: "加唯一索引" }), c: run("2", "claude", "opus", { ended: ago(7), changed: ["pay.ts"] }, { answer: "上消息队列" }) };
  const open = async (on = components, more = {}) => {
    const master = await startMaster({ dataDir: join(root, "data"), reportsDir: join(root, "reports"), workDir: work, appHtml: resolve("dist/app/window.html"), components: on,
      pipe: process.platform === "win32" ? `\\\\.\\pipe\\office-mcp-test-${randomUUID()}` : join(root, `pipe-${masters.length}`), token: "t", ...more });
    masters.push(master);
    const [near, far] = InMemoryTransport.createLinkedPair(), client = new Client({ name: "test", version: "1" });
    await master.server.connect(far);
    await client.connect(near);
    // Kept with the data, so it stays the same whoever holds the office.
    panel_key ??= master.session.window().db.panelKey;
    const call = async (name, input = {}) => {
      const answer = await client.callTool({ name, arguments: { ...input, panel_key } });
      if (answer.isError) throw new Error(answer.content[0].text);
      return answer.structuredContent;
    };
    return { master, client, call, read: () => call("ui_work", { task_id: "a" }), say: (text, to = "all") => call("ui_conference_say", { task_id: "a", to, text }),
      toggle: () => call("ui_conference", { task_id: "a" }), idle: () => until(async () => {
        const talk = await call("ui_work", { task_id: "a" });
        return !talk.place?.say?.waits && !talk.runs.some(run => run.busy) && talk;
      }, "still answering") };
  };
  /** What a model was sent, message by message. */
  const told = dir => existsSync(join(dir, "told")) ? readFileSync(join(dir, "told"), "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  return { root, work, run, dirs, told, open, ...await open() };
}
