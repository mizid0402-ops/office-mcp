import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import test from "node:test";
import { changesOf, makeCopy, markCopy, pathInside, removeCopy } from "../dist/server/copy.js";
import { OfficeDb } from "../dist/server/db.js";
import { chooseEngine, claudeArgs, codexConfig, openCodeConfig, usable } from "../dist/server/engine.js";
import { failure, OpenCode } from "../dist/server/install.js";
import { providers } from "../dist/server/providers.js";
import { saidSize, sizeOf, withSizes } from "../dist/server/sizes.js";
import { limitsOf, Meter, newestModels, Supply } from "../dist/server/supply.js";
import { label } from "../dist/server/talk.js";
import { OfficeWindow } from "../dist/server/window.js";
import { writeRun } from "./work-sample.mjs";

/** Undone last first: Windows does not let go of a folder whose database is still open. */
const undo = new WeakMap();
function cleanup(t, step) {
  if (!undo.has(t)) {
    undo.set(t, []);
    t.after(async () => { for (const step of undo.get(t).reverse()) await step(); });
  }
  undo.get(t).push(step);
}

function folder(t) {
  const root = mkdtempSync(resolve("tests", ".providers-"));
  cleanup(t, () => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return root;
}
const ids = models => models.map(({ id }) => id);

function project(root) {
  const home = join(root, "project"), git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: home, encoding: "utf8" });
  mkdirSync(join(home, "app", "src"), { recursive: true });
  git("init", "-q");
  // Kept in the repository, so that the copy is written the same way on a computer that turns LF into CRLF.
  git("config", "core.autocrlf", "false");
  writeFileSync(join(home, "app", "src", "a.txt"), "一\n");
  writeFileSync(join(home, ".gitignore"), "build/\n");
  git("add", ".");
  git("commit", "-qm", "first");
  return { home, git };
}

test("副本包含未提交的改动，不含密钥文件，也不动原项目", async t => {
  const root = folder(t), { home, git } = project(root);
  writeFileSync(join(home, "app", "src", "a.txt"), "一\n二\n");
  writeFileSync(join(home, "app", "new.txt"), "新\n");
  writeFileSync(join(home, ".env.local"), "KEY=1");
  git("add", "app/new.txt");
  const before = git("status", "--porcelain"), copy = await makeCopy(join(home, "app"), join(root, "copies", "1"));
  assert.equal(readFileSync(join(copy.cwd, "src", "a.txt"), "utf8"), "一\n二\n");
  assert.ok(existsSync(join(copy.cwd, "new.txt")));
  assert.ok(!existsSync(join(copy.folder, ".env.local")));

  writeFileSync(join(copy.cwd, "src", "a.txt"), "一\n二\n三\n");
  writeFileSync(join(copy.cwd, "other.txt"), "范围外\n");
  const { files, outside, patch } = await changesOf(copy, copy.base, ["src"]);
  assert.deepEqual([files, outside], [["app/src/a.txt"], ["app/other.txt"]]);
  assert.ok(!patch.includes("other.txt"));
  // Going on from here, only what is new counts.
  const mark = await markCopy(copy);
  writeFileSync(join(copy.cwd, "src", "b.txt"), "四\n");
  assert.deepEqual((await changesOf(copy, mark, [])).files, ["app/src/b.txt"]);

  assert.equal(git("status", "--porcelain"), before);
  writeFileSync(join(root, "changes.patch"), patch);
  git("apply", join(root, "changes.patch"));
  assert.equal(readFileSync(join(home, "app", "src", "a.txt"), "utf8"), "一\n二\n三\n");
  // A model may have pointed the copy at another repository.
  const link = readFileSync(join(copy.folder, ".git"), "utf8");
  // Git hides this file on Windows, and a hidden file cannot be written over.
  rmSync(join(copy.folder, ".git"));
  writeFileSync(join(copy.folder, ".git"), `gitdir: ${join(root, "elsewhere")}`);
  assert.deepEqual((await changesOf(copy, mark, [])).files, ["app/src/b.txt"]);
  writeFileSync(join(copy.folder, ".git"), link);
  await removeCopy(copy);
  assert.ok(!existsSync(copy.folder));
});

test("修改范围只能在项目内", () => {
  assert.deepEqual(["./src/", "src\\orders", "a/**", "."].map(pathInside), ["src", "src/orders", "a", ""]);
  for (const path of ["../x", "/etc", "C:\\x", "src/../../x", ".git/hooks", "*.ts"]) assert.throws(() => pathInside(path), /项目内/);
});

test("下拉菜单取最新的三款，不含三家的模型", () => {
  const list = names => names.map(id => ({ id }));
  assert.deepEqual(ids(newestModels("glm", list(["glm-4.7", "glm-5.3", "glm-5.4", "glm-5.3-flash", "glm-5.4-20261201", "embedding-3"]))).sort(), ["glm-5.3", "glm-5.3-flash", "glm-5.4"]);
  assert.equal(newestModels("deepseek", list(["deepseek-v4-pro", "deepseek-flash"])).length, 2);
  const mixed = ids(newestModels("openrouter", list(["anthropic/claude-opus-5.6", "openai/gpt-6.3-astra", "google/gemini-3-pro", "deepseek/deepseek-v4-pro", "z-ai/glm-5.4", "moonshotai/kimi-k3"])));
  assert.deepEqual(mixed.sort(), ["deepseek/deepseek-v4-pro", "moonshotai/kimi-k3", "z-ai/glm-5.4"]);
});

test("费用边用边记，并行的派活互相看得到，到上限即停", t => {
  const supply = new Supply(folder(t)), provider = { id: "glm", limit: 1 }, price = { input: 0, cached: 0, output: 500_000 };
  const one = new Meter(supply, provider, "1", price), two = new Meter(supply, provider, "2", price);
  one.message("a", { input: 0, cached: 0, output: 1 });
  one.message("a", { input: 0, cached: 0, output: 1 });
  assert.equal(two.over, false);
  two.message("b", { input: 0, cached: 0, output: 1 });
  assert.equal(one.over, true);
  one.close({ input: 0, cached: 0, output: 1 });
  assert.equal(supply.spent("glm"), 1);
  assert.equal(supply.spent("kimi"), 0);
});

test("添加供应商、更新模型、选择模型、修改上限", async t => {
  const root = folder(t), db = new OfficeDb(join(root, "data"));
  let models = ["glm-5.4", "glm-5.3", "glm-5.3-flash", "glm-4.7"];
  const server = createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ data: models.map(id => ({ id })) }));
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  cleanup(t, () => { server.close(); db.close(); });
  const window = new OfficeWindow(db, { reportsDir: join(root, "reports"), workDir: join(root, "work") });
  const it = await providers.start({ db, window, options: { dataDir: join(root, "data") } });
  assert.throws(() => it.add({ name: "不安全", base_url: "http://example.com" }), /https/);
  assert.throws(() => it.add({ name: "官方", base_url: "https://api.anthropic.com" }), /会员/);
  const id = it.add({ name: "测试", base_url: `http://127.0.0.1:${server.address().port}` });
  await it.refresh(id);
  assert.equal(it.state().providers[0].models.length, 3);
  it.models(id, ["glm-5.4"]);
  assert.throws(() => it.models(id, ["glm-4.7"]), /不在列表/);
  // What was switched off stays off.
  await it.refresh(id);
  assert.deepEqual(ids(it.library().models.map(({ model }) => ({ id: model }))), ["glm-5.4"]);
  await assert.rejects(it.dispatch({ provider: id, model: "glm-5.3", scene: "implement", task: "写", reason: "便宜", project: root }), /office_models/);
  // Read again by itself: new models are listed but not switched on, and the chosen one stays.
  models = ["glm-6", "glm-6-flash", "glm-5.5", "glm-5.4"];
  await it.refresh(id, true);
  assert.deepEqual(it.state().providers[0].models.filter(({ on }) => on).map(({ id }) => id), ["glm-5.4"]);
  assert.ok(it.state().providers[0].models.some(({ id }) => id === "glm-6"));
  assert.deepEqual([it.library().models[0].context_tokens, it.library().models[0].max_output_tokens], [null, null]);
  it.use(id, false);
  assert.equal(it.state().providers[0].use, false);
  assert.equal(it.library().models[0].unavailable, "已由用户关闭");
  await assert.rejects(it.dispatch({ provider: id, model: "glm-5.4", scene: "implement", task: "写", reason: "便宜", project: root }), /用户在模型库关闭/);
  it.use(id, true);
  it.limit(id, 0.5);
  it.supply.spend(id, "x", 0.5);
  assert.equal(it.library().models[0].unavailable, "已达每日上限");
  await assert.rejects(it.dispatch({ provider: id, model: "glm-5.4", scene: "implement", task: "写", reason: "便宜", project: root }), /每日上限/);
  it.remove(id);
  assert.deepEqual(it.state().providers, []);
  it.close();
});

test("派活的程序启动不了时记为失败，记录整份换新，不在原文件上改写", async t => {
  const root = folder(t), { home } = project(root), db = new OfficeDb(join(root, "data")), node = process.execPath, before = join(root, "before.json");
  cleanup(t, () => db.close());
  const it = await providers.start({ db, window: new OfficeWindow(db, { reportsDir: join(root, "reports"), workDir: join(root, "work") }), options: { dataDir: join(root, "data") } });
  it.supply.save([{ id: "own-1", name: "测试", baseUrl: "http://127.0.0.1:1", listed: [{ id: "glm-5.4" }], on: ["glm-5.4"], limit: 10 }]);
  it.opencode = { on: true };
  const launch = it.launch.bind(it), file = run => join(root, "work", "runs", run, "run.json");
  it.launch = (what, run) => {
    // A second name for the same file: it changes along if the file is written over, and stays if another takes its place.
    linkSync(file(run), before);
    process.execPath = join(root, "none.exe");
    try { return launch(what, run); } finally { process.execPath = node; }
  };
  const run = await it.dispatch({ provider: "own-1", model: "glm-5.4", scene: "implement", task: "写", reason: "试", project: home }, null);
  const record = path => JSON.parse(readFileSync(path, "utf8"));
  for (let i = 0; i < 100 && record(file(run)).status === "running"; i++) await new Promise(done => setTimeout(done, 20));
  assert.equal(record(file(run)).status, "failed");
  assert.match(record(file(run)).error, /ENOENT/);
  assert.equal(record(before).status, "running");
  assert.equal(existsSync(`${file(run)}.tmp`), false);
  it.close();
});

test("供应商的记录只由供应商组件继续，关闭后说明原因", t => {
  const root = folder(t), work = join(root, "work"), db = new OfficeDb(join(root, "data"));
  cleanup(t, () => db.close());
  const window = new OfficeWindow(db, { reportsDir: join(root, "reports"), workDir: work });
  const at = new Date().toISOString();
  writeRun(work, "1", { task_id: "a", provider: "智谱 GLM", model: "glm-5.4", scene: "implement", started: at, ended: at, by: "providers", paths: ["src"], cost: 0.38, script: "C:\\skills\\x\\scripts\\evil.py" }, { answer: "完成" });
  const [run] = window.work.read("a").runs;
  assert.deepEqual([label(run), run.paths, run.cost], ["智谱 GLM · GLM-5.4", ["src"], 0.38]);
  assert.throws(() => window.work.send("1", "继续"), /供应商未开启/);
});

test("有 OpenCode 就用它；没有时跟随主控，Codex 接不上的供应商改用 Claude Code", () => {
  assert.deepEqual([usable("codex", true, true), usable("codex", true, false), usable("claude", true, true), usable("claude", false, true)], [false, true, true, false]);
  const known = { id: "deepseek" }, own = { id: "own-1" }, pick = (provider, host, ...there) => chooseEngine(provider, host, id => there.includes(id));
  assert.equal(pick(known, "codex-mcp-client", "opencode", "claude", "codex"), "opencode");
  assert.equal(pick(known, "claude-code", "claude", "codex"), "claude");
  assert.equal(pick(known, "codex-mcp-client", "claude", "codex"), "codex");
  assert.equal(pick(own, "codex-mcp-client", "claude", "codex"), "claude");
  assert.equal(pick(known, "antigravity", "codex"), "codex");
  assert.throws(() => pick(own, "codex-mcp-client", "codex"), /OpenCode/);
});

test("三种程序都只能在副本内工作，设置里没有 Key", () => {
  const provider = { id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com/anthropic" };
  const args = claudeArgs({ model: "m" }, true);
  assert.ok(args.includes("--restricted") && args[args.indexOf("--tools") + 1] === "Read,Glob,Grep,Edit,Write");
  assert.equal(claudeArgs({ model: "m" }, false)[args.indexOf("--tools") + 1], "Read,Glob,Grep");
  const { permission, provider: { office } } = openCodeConfig(provider, "m", false, { context: 1000, output: 100 });
  assert.deepEqual([permission["*"], permission.edit, permission.bash, permission.external_directory], ["deny", "deny", "deny", "deny"]);
  assert.equal(office.options.apiKey, "{env:OFFICE_PROVIDER_KEY}");
  const config = codexConfig(provider);
  assert.match(config, /":root" = "deny"/);
  assert.match(config, /base_url = "https:\/\/api\.deepseek\.com"/);
  assert.ok(!/enabled = true/.test(config));
});

test("填写 Key：窗口未关时先返回；取消则不留下供应商，同时只开一个窗口", async t => {
  const root = folder(t), db = new OfficeDb(join(root, "data"));
  cleanup(t, () => db.close());
  const it = await providers.start({ db, window: new OfficeWindow(db, { reportsDir: join(root, "reports"), workDir: join(root, "work") }), options: { dataDir: join(root, "data") } });
  let answer;
  it.keys = { has: () => false, forget: () => {}, prompt: () => new Promise(done => { answer = done; }) };
  const first = it.add({ source: "glm" }), second = it.add({ source: "deepseek" });
  assert.equal(await it.key(first), "open");
  assert.equal(it.state().asking, first);
  await assert.rejects(it.key(second), /已打开/);
  answer("cancelled");
  await new Promise(done => setTimeout(done, 20));
  assert.equal(it.state().asking, null);
  assert.deepEqual(it.state().providers.map(({ id }) => id), [second]);
  it.close();
});

test("安装 OpenCode：用固定的 npm 命令，装好后自动打开，可以关闭；失败时说明原因", { skip: process.platform === "win32" && "用真实的 npm 检查" }, async t => {
  const root = folder(t), bin = join(root, "bin"), before = process.env.PATH, script = (name, text) => writeFileSync(join(bin, name), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
  const put = `printf '#!/bin/sh\\necho 1.19.6\\n' > "$D/bin/opencode"; chmod +x "$D/bin/opencode"`;
  mkdirSync(bin);
  cleanup(t, () => { process.env.PATH = before; });
  process.env.PATH = `${bin}:/usr/bin:/bin`;
  const settled = async it => { while (it.state().installing) await new Promise(done => setTimeout(done, 20)); return it.state(); };
  const it = new OpenCode(join(root, "data"));
  mkdirSync(join(root, "data"));
  assert.deepEqual([it.state().installed, it.state().npm, it.on], [false, false, false]);
  assert.throws(() => it.install(), /npm/);
  assert.throws(() => it.use(true), /安装/);

  script("npm", "echo 'npm error code ENOTFOUND' >&2; exit 1");
  it.install();
  assert.deepEqual([(await settled(it)).problem, it.state().installed], ["网络连接失败", false]);

  // npm's folder may be missing from the PATH the office was started with.
  mkdirSync(join(root, "far", "bin"), { recursive: true });
  script("npm", `D="${join(root, "far")}"\nif [ "$1" = prefix ]; then echo "$D"; exit; fi\necho "$@" > "${join(root, "asked")}"; echo 'npm http fetch https://me:secret@registry.test/x' >&2; sleep 0.3; ${put}`);
  it.install();
  it.install();
  await new Promise(done => setTimeout(done, 200));
  assert.equal(it.state().installing.line, "npm http fetch https://registry.test/x");
  const done = await settled(it);
  assert.deepEqual([done.installed, done.on, done.version, done.problem], [true, true, "1.19.6", null]);
  assert.match(readFileSync(join(root, "asked"), "utf8"), /^install -g opencode-ai@1 /);
  it.use(false);
  assert.equal(it.on, false);

  process.env.PATH = `${bin}:/usr/bin:/bin`;
  const again = new OpenCode(join(root, "data"));
  assert.deepEqual([again.state().installed, again.on], [true, false]);
  assert.equal(failure(["npm error code EPERM", "npm error syscall mkdir"]), "没有写入权限");
});

test("上下文和单次输出：先用供应商列表里的，再查公开目录，查不到标为未知", async t => {
  const of = (id, model, left, listed = []) => limitsOf({ id, listed }, model, left), before = globalThis.fetch;
  assert.deepEqual(of("deepseek", "deepseek-flash"), { context: 1_000_000, output: 384_000 });
  // A model that may answer with its whole context still has to hold the conversation.
  assert.equal(of("kimi", "kimi-k3").output, 419_430);
  assert.deepEqual(of("own-1", "deepseek-flash"), { context: 200_000, output: 32_000 });
  assert.deepEqual(sizeOf({ id: "own-1", listed: [] }, "deepseek-flash"), {});
  // Never more than today's money pays for.
  assert.equal(of("glm", "glm-5.4", 2.8).output, 100_000);
  assert.equal(of("glm", "glm-5.4", 0.01).output, 357);

  assert.deepEqual(saidSize({ context_length: 300_000, top_provider: { max_completion_tokens: 90_000 } }), { context: 300_000, output: 90_000 });
  assert.deepEqual(newestModels("own-1", [{ id: "big-1", limits: { context: 7000 } }])[0].limits, { context: 7000 });
  assert.equal(saidSize({ id: "x", max_output_tokens: null }), undefined);
  cleanup(t, () => { globalThis.fetch = before; });
  const directory = { zhipuai: { models: { "glm-9": { limit: { context: 5000, output: 400 } } } }, other: { api: "https://api.own.test/v1", models: { "Big-1": { limit: { context: 7000 } } } } };
  globalThis.fetch = async () => Response.json(directory);
  const glm = { id: "glm", baseUrl: "https://open.bigmodel.cn/api" };
  assert.deepEqual(await withSizes(glm, [{ id: "glm-9", limits: { output: 300 } }, { id: "glm-10" }]), [{ id: "glm-9", limits: { context: 5000, output: 300 } }, { id: "glm-10" }]);
  assert.deepEqual(await withSizes({ id: "own-1", baseUrl: "https://api.own.test/anthropic" }, [{ id: "big-1" }]), [{ id: "big-1", limits: { context: 7000 } }]);
  globalThis.fetch = async () => { throw new Error("offline"); };
  assert.deepEqual(await withSizes(glm, [{ id: "glm-9" }]), [{ id: "glm-9" }]);
});
