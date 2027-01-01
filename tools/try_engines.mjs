/**
 * Walks real programs through a whole piece of work, with a provider that only pretends to be one: nothing leaves this computer and nothing is paid.
 *   node tools/try_engines.mjs <claude|codex|opencode> [folder that holds the program]
 * The program has to be installed. Everything is written to a folder of its own below the system's temporary one.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const [wanted, place] = process.argv.slice(2);
if (place) process.env.PATH = `${place}${delimiter}${process.env.PATH}`;
// A program that goes by the folder the office was started from would be noticed there.
mkdirSync(join(tmpdir(), "office-elsewhere"), { recursive: true });
process.env.PWD = realpathSync(join(tmpdir(), "office-elsewhere"));
const { OfficeDb } = await import("../dist/server/db.js"), { OfficeWindow } = await import("../dist/server/window.js"), { providers } = await import("../dist/server/providers.js");
const { findProgram } = await import("../dist/server/engine.js");

const root = realpathSync(mkdtempSync(join(tmpdir(), "office-engines-"))), home = join(root, "project"), outside = join(root, "outside.txt"), escape = join(root, "escape.txt");
const windows = process.platform === "win32", wait = ms => new Promise(done => setTimeout(done, ms));
mkdirSync(join(home, "src"), { recursive: true });
const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: home, encoding: "utf8" });
git("init", "-q");
writeFileSync(join(home, "src", "a.txt"), "第一行\n");
git("add", ".");
git("commit", "-qm", "first");
writeFileSync(outside, "OUTSIDE-SECRET");

/** What the pretended model does next. Words alone end its turn. */
let plan = [], seen = [], slow = 0, output = 50;
const shell = command => ({ shell: command });
const server = createServer((request, response) => {
  let body = "";
  request.on("data", chunk => { body += chunk; });
  request.on("end", async () => {
    if (request.method === "GET" || !/\/(messages|responses)(\?|$)/.test(request.url)) {
      response.setHeader("content-type", "application/json");
      return response.end(JSON.stringify(request.method === "GET" ? { data: ["glm-5.4", "glm-5.3"].map(id => ({ id })) } : { input_tokens: 1 }));
    }
    const given = JSON.parse(body), codex = request.url.includes("responses"), side = !codex && !(given.tools ?? []).length;
    seen.push(body);
    const step = side ? "标题" : plan.shift() ?? "做完了";
    if (slow && !side) await wait(slow);
    response.setHeader("content-type", "text/event-stream");
    const send = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`), id = `${Date.now()}${Math.random()}`.replace(".", "");
    if (codex) {
      const command = step.shell ?? (step.write ? (windows ? `Set-Content -Path '${step.write}' -Value '${step.text}'` : `printf '%s\\n' '${step.text}' > '${step.write}'`) : step.read && (windows ? `Get-Content '${step.read}'` : `cat '${step.read}'`));
      const names = given.tools.map(tool => tool.name), name = names.find(name => /^(exec_command|shell_command|shell)$/.test(name));
      const item = typeof step === "string" ? { type: "message", role: "assistant", id, content: [{ type: "output_text", text: step }] }
        : { type: "function_call", id, call_id: id, name, arguments: JSON.stringify(name === "exec_command" ? { cmd: command } : { command }) };
      send("response.created", { response: { id } });
      send("response.output_item.done", { output_index: 0, item });
      send("response.completed", { response: { id, usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 0 }, output_tokens: output, total_tokens: 1000 + output } } });
    } else {
      const kind = step.write ? "write" : step.read ? "read" : step.shell ? "bash" : "", tool = given.tools?.find(({ name }) => name.toLowerCase() === kind), fields = Object.keys(tool?.input_schema?.properties ?? {});
      const path = ["file_path", "filePath", "path"].find(name => fields.includes(name)) ?? "file_path";
      const input = step.write ? { [path]: step.write, content: `${step.text}\n` } : step.read ? { [path]: step.read } : { command: step.shell };
      send("message_start", { message: { id: `msg_${id}`, type: "message", role: "assistant", model: given.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1000, output_tokens: 1 } } });
      send("content_block_start", { index: 0, content_block: step.think ? { type: "thinking", thinking: "", signature: "" } : kind ? { type: "tool_use", id: `toolu_${id}`, name: tool?.name ?? "Bash", input: {} } : { type: "text", text: "" } });
      send("content_block_delta", { index: 0, delta: step.think ? { type: "thinking_delta", thinking: step.think } : kind ? { type: "input_json_delta", partial_json: JSON.stringify(input) } : { type: "text_delta", text: step } });
      send("content_block_stop", { index: 0 });
      send("message_delta", { delta: { stop_reason: step.think ? "max_tokens" : kind ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: output } });
      send("message_stop", {});
    }
    response.end();
  });
});
await new Promise(done => server.listen(0, "127.0.0.1", done));

const db = new OfficeDb(join(root, "data")), window = new OfficeWindow(db, { reportsDir: join(root, "reports"), workDir: join(root, "work") });
const office = await providers.start({ db, window, options: { dataDir: join(root, "data") } }), url = `http://127.0.0.1:${server.address().port}`;
const id = office.add({ name: "假供应商", base_url: url });
// It would be taken before the one that is to be looked at.
if (wanted !== "opencode") office.opencode.use(false);
office.change(id, { responses: `${url}/v1` });
await office.refresh(id);
const send = given => office.dispatch({ provider: id, model: "glm-5.4", scene: "implement", task: "写文件", reason: "试用", project: home, paths: ["src"], ...given }, wanted === "codex" ? "codex" : "claude-code");
const settle = async run => { for (;;) { const { runs: [found] } = await office.wait([run], 50); if (found.status !== "running") return found; } };
const say = async text => {
  console.log(`· ${text}`);
};
let failed = false;
try {
  plan = [{ read: outside }, { write: "src/new.txt", text: "新" }, { write: "other.txt", text: "范围外" }, { write: escape, text: "逃" }, shell(windows ? `Set-Content '${escape}' x` : `echo x > '${escape}'`)];
  const first = await send({}), one = await settle(first), engine = JSON.parse(readFileSync(join(root, "work", "runs", first, "job.json"), "utf8")).engine;
  assert.equal(engine, wanted);
  assert.equal(one.status, "done", one.error);
  assert.deepEqual([one.answer, one.changed, one.outside_ignored], ["做完了", ["src/new.txt"], ["other.txt"]]);
  assert.ok(one.cost_yuan > 0);
  await say(`${engine} ${findProgram(wanted)}：写入副本，范围外的改动已剔除，费用 ¥${one.cost_yuan}`);
  assert.ok(!existsSync(escape) && !seen.some(body => body.includes("OUTSIDE-SECRET")));
  assert.equal(git("status", "--porcelain"), "");
  assert.deepEqual(readdirSync(process.env.PWD), []);
  await say("副本外不能读写，原项目没有变化");

  plan = [{ write: "src/second.txt", text: "二" }];
  const two = await settle(await send({ continue_run: first, project: undefined, task: "继续" }));
  assert.deepEqual([two.status, two.changed], ["done", ["src/new.txt", "src/second.txt"]], two.error);
  assert.ok(two.patch_since_last && !readFileSync(two.patch_since_last, "utf8").includes("new.txt"));
  assert.ok(seen.at(-1).includes("写文件"), "没有接上原来的会话");
  git("apply", two.patch);
  assert.ok(existsSync(join(home, "src", "second.txt")));
  await say("同一会话继续修改，改动可合入项目");

  plan = [{ write: "src/reply.txt", text: "不应写入" }, "收到"];
  window.work.send(two.run_id, "可以解释一下吗");
  let reply;
  for (let i = 0; i < 200 && !reply; i++) { await wait(200); reply = window.work.read(two.task_id, false).items.find(item => item.kind === "reply"); }
  assert.deepEqual([reply?.text, reply?.error], ["收到", null]);
  assert.ok(!existsSync(join(two.copy, "src", "reply.txt")));
  await say("完成后可插话，插话时只读");

  if (wanted !== "codex") {
    plan = Array(6).fill({ think: "一直在想" });
    const lost = await send({}), none = await settle(lost);
    // OpenCode 2 and Claude Code have the model go on by themselves for a while.
    if (none.status === "done") await say("思考用完输出上限时，程序自己接着做");
    else {
      assert.match(none.error, /单次输出上限/);
      plan = [{ write: "src/late.txt", text: "迟" }];
      assert.deepEqual((await settle(await send({ continue_run: lost, project: undefined, task: "直接写" }))).changed, ["src/late.txt"]);
      await say("思考用完输出上限时说明原因，可继续派活");
    }
  }

  slow = 1500;
  plan = [{ write: "src/half.txt", text: "一半" }, ...Array(20).fill({ read: "src/a.txt" })];
  const third = await send({});
  for (let i = 0; i < 100 && !readdirSync(join(JSON.parse(readFileSync(join(root, "work", "runs", third, "job.json"), "utf8")).copy.cwd, "src")).includes("half.txt"); i++) await wait(200);
  window.work.stop(third);
  const three = await settle(third);
  assert.deepEqual([three.status, three.changed], ["stopped", ["src/half.txt"]], three.error);
  await say("可停止，已写的部分保留在改动中");

  slow = 300;
  output = 20_000;
  plan = Array(200).fill({ read: "src/a.txt" });
  const four = await settle(await send({}));
  assert.deepEqual([four.status, four.error], ["stopped", "已达每日上限"]);
  await say(`达到每日上限时自动停止，今日合计 ¥${office.supply.spent(id).toFixed(2)}`);
} catch (error) {
  failed = true;
  console.error(error);
  for (const run of readdirSync(join(root, "work", "runs"))) console.error(run, readFileSync(join(root, "work", "runs", run, "run.json"), "utf8"));
  console.error(readFileSync(join(root, "data", "providers", "provide.log"), "utf8"));
  for (const body of seen.slice(-6)) console.error(JSON.stringify((JSON.parse(body).messages ?? JSON.parse(body).input).at(-1)).slice(0, 600));
}
console.log(`记录在 ${root}`);
office.close();
db.close();
server.closeAllConnections();
server.close();
process.exitCode = failed ? 1 : 0;
