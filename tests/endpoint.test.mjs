import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { planWarning, sources } from "../dist/server/catalog.js";
import { ccSwitchFile, listed, readCcSwitch } from "../dist/server/ccswitch.js";
import { OfficeDb } from "../dist/server/db.js";
import { probe, remoteModels, serviceError } from "../dist/server/endpoint.js";
import { providerEnv } from "../dist/server/engine.js";
import { KeyStore } from "../dist/server/keys.js";
import { pickModels } from "../dist/server/pick.js";
import { providers } from "../dist/server/providers.js";
import { OfficeWindow } from "../dist/server/window.js";
import { cleanup, folder } from "./office-sample.mjs";

const ids = list => list.map(({ id }) => id);
const named = list => list.map(id => ({ id }));
const deepseek = { id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com/anthropic" };

/** Stands in for the Windows window and encryption: reverses the text. */
const fakeShell = (answer = () => "") => async (script, { input }) => {
  const flip = text => [...text].reverse().join("");
  if (!script.includes("Windows.Forms")) return Buffer.from(flip(Buffer.from(input, "base64").toString("utf8"))).toString("base64");
  const typed = answer();
  return typed === "clear" ? typed : typed && Buffer.from(flip(typed)).toString("base64");
};

/** What CC Switch keeps, still open as while it is running. */
function ccSwitch(dir) {
  const file = join(dir, "cc-switch.db"), db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode = WAL; CREATE TABLE providers (id TEXT NOT NULL, app_type TEXT NOT NULL, name TEXT NOT NULL, settings_config TEXT NOT NULL,
    website_url TEXT, category TEXT, created_at INTEGER, sort_index INTEGER, notes TEXT, meta TEXT NOT NULL DEFAULT '{}', PRIMARY KEY (id, app_type))`);
  const add = (id, env, { category = null, meta = {}, app = "claude", raw } = {}) =>
    db.prepare("INSERT INTO providers (id, app_type, name, settings_config, category, meta) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, app, `名 ${id}`, raw ?? JSON.stringify({ env }), category, JSON.stringify(meta));
  const url = deepseek.baseUrl;
  add("ds", { ANTHROPIC_BASE_URL: url, ANTHROPIC_AUTH_TOKEN: "sk-ds", ANTHROPIC_MODEL: "deepseek-flash[1m]", ANTHROPIC_DEFAULT_OPUS_MODEL: "deepseek-v4-pro" });
  add("sf", { ANTHROPIC_BASE_URL: "https://api.siliconflow.cn/", ANTHROPIC_API_KEY: "sk-sf" }, { meta: { apiKeyField: "ANTHROPIC_API_KEY" } });
  add("me", {}, { category: "official" });
  add("chat", { ANTHROPIC_BASE_URL: url, ANTHROPIC_AUTH_TOKEN: "sk-x" }, { meta: { apiFormat: "openai_chat" } });
  add("copilot", { ANTHROPIC_BASE_URL: url }, { meta: { providerType: "github_copilot" } });
  add("empty", { ANTHROPIC_BASE_URL: url, ANTHROPIC_AUTH_TOKEN: "" });
  add("broken", null, { raw: "{sk-broken" });
  add("kimi", { ANTHROPIC_BASE_URL: "https://api.kimi.com/coding/", ANTHROPIC_AUTH_TOKEN: "sk-kimi" });
  add("cx", { ANTHROPIC_BASE_URL: url, ANTHROPIC_AUTH_TOKEN: "sk-cx" }, { app: "codex" });
  return { file, db };
}

test("Key 加密保存、换地址失效、可以清除，取消不改动", async t => {
  const dir = folder(t, "endpoint"), moved = { ...deepseek, baseUrl: "https://other.example.com" };
  let typed = "sk-secret";
  const keys = new KeyStore(dir, fakeShell(() => typed));
  assert.equal(await keys.prompt(deepseek), "saved");
  assert.doesNotMatch(readFileSync(join(dir, "keys.json"), "utf8"), /sk-secret/);
  assert.equal(await keys.read(deepseek), "sk-secret");
  assert.equal(await keys.read(moved), undefined);
  typed = "";
  assert.equal(await keys.prompt(deepseek), "cancelled");
  assert.equal(await keys.read(deepseek), "sk-secret");
  typed = "clear";
  assert.equal(await keys.prompt(deepseek), "cleared");
  assert.equal(keys.has(deepseek), false);
  await keys.save(deepseek, "sk-二");
  assert.equal(await keys.read(deepseek), "sk-二");
  keys.forget("deepseek");
  assert.equal(keys.has(deepseek), false);
});

test("供应商用自己的地址、Key 和配置目录，不带用户的登录", () => {
  const env = providerEnv({ ...deepseek, baseUrl: `${deepseek.baseUrl}/` }, "deepseek-flash", "sk-1", { Path: "x", ANTHROPIC_API_KEY: "mine", anthropic_auth_token: "mine",
    CLAUDE_CODE_OAUTH_TOKEN: "mine", CLAUDE_CODE_USE_BEDROCK: "1", CLAUDECODE: "1", CLAUDE_CODE_GIT_BASH_PATH: "bash" }, "data");
  assert.doesNotMatch(JSON.stringify(env), /mine|BEDROCK|CLAUDECODE/);
  assert.deepEqual([env.Path, env.ANTHROPIC_BASE_URL, env.ANTHROPIC_AUTH_TOKEN, env.ANTHROPIC_DEFAULT_HAIKU_MODEL, env.CLAUDE_CONFIG_DIR, env.CLAUDE_CODE_GIT_BASH_PATH],
    ["x", deepseek.baseUrl, "sk-1", "deepseek-flash", join("data", "claude", "deepseek"), "bash"]);
  const header = providerEnv({ ...deepseek, authHeader: "x-api-key" }, "m", "sk-1", {}, "data");
  assert.deepEqual([header.ANTHROPIC_API_KEY, header.ANTHROPIC_AUTH_TOKEN], ["sk-1", undefined]);
});

test("每家最多 3 个：同一系列只留最新，旧一代和不聊天的不要", () => {
  assert.deepEqual(ids(pickModels(named(["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.1-sol", "gpt-6-astra", "gpt-6-luna", "gpt-5.6-luna"]))).sort(),
    ["gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.3-astra"]);
  assert.deepEqual(ids(pickModels(named(["glm-5.4", "glm-5.3", "glm-5.3-flash", "glm-4.7", "embedding-3", "glm-5v", "cogview-4", "glm-asr"]))), ["glm-5.4", "glm-5.3-flash"]);
  assert.equal(ids(pickModels(named(["qwen4-max", "qwen4-max-2026-12-01", "qwen3.8-max", "qwen3.8-flash", "qwen-vl-max", "qwen4-tts"])))[0], "qwen4-max");
});

test("向供应商要名单只带自己的 Key；Key 无效就说清楚，报错里没有 Key；测试连接只发一句", async t => {
  const seen = [];
  const service = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    seen.push([request.url, request.headers.authorization, body]);
    if (request.headers.authorization !== "Bearer sk-good") { response.statusCode = 401; return response.end("sk-bad"); }
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(request.url === "/v1/messages" ? { usage: { input_tokens: 9, output_tokens: 1 } } : { data: named(["m-2", "m-1"]) }));
  });
  await new Promise(done => service.listen(0, "127.0.0.1", done));
  cleanup(t, () => { service.close(); service.closeAllConnections(); });
  const own = { id: "own", name: "自己的", baseUrl: `http://127.0.0.1:${service.address().port}` };
  for (const ask of [() => remoteModels(own, "sk-bad"), () => probe(own, "m-2", "sk-bad")]) {
    await assert.rejects(ask, error => /^Key 无效/.test(error.message) && !/sk-bad/.test(error.message));
  }
  assert.deepEqual(ids(await remoteModels(own, "sk-good")), ["m-2", "m-1"]);
  assert.deepEqual(await probe(own, "m-2", "sk-good"), { input: 9, cached: 0, output: 1 });
  assert.equal(JSON.parse(seen.at(-1)[2]).max_tokens, 16);
  assert.ok(seen.every(([, key]) => /^Bearer sk-(good|bad)$/.test(key)));
  assert.equal(serviceError(new Error("sk-good 被拒"), own, "sk-good"), "*** 被拒");
});

test("从 CC Switch 导入：名单里没有 Key，只带走能用的，原数据不变", async t => {
  const root = folder(t, "endpoint"), home = join(root, "home"), dataDir = join(root, "data");
  mkdirSync(join(home, ".cc-switch"), { recursive: true });
  const source = ccSwitch(join(home, ".cc-switch")), before = readFileSync(source.file);
  const env = Object.fromEntries(["HOME", "USERPROFILE", "APPDATA"].map(name => [name, process.env[name]]));
  Object.assign(process.env, { HOME: home, USERPROFILE: home, APPDATA: root });
  const db = new OfficeDb(dataDir);
  cleanup(t, () => {
    for (const [name, value] of Object.entries(env)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    source.db.close();
    db.close();
  });
  // Never the data of whoever runs this.
  assert.equal(ccSwitchFile(), source.file);
  const entries = readCcSwitch(source.file);
  assert.deepEqual(entries.map(listed).filter(({ skip }) => !skip).map(({ id }) => id).sort(), ["ds", "kimi", "sf"]);
  assert.doesNotMatch(JSON.stringify(entries.map(listed)), /sk-/);
  assert.match(entries.find(({ id }) => id === "kimi").warning, /不支持自动调用/);
  assert.deepEqual(entries.find(({ id }) => id === "ds").models, ["deepseek-flash", "deepseek-v4-pro"]);

  const it = await providers.start({ db, window: new OfficeWindow(db, { reportsDir: join(root, "reports"), workDir: join(root, "work") }), options: { dataDir } });
  cleanup(t, () => it.close());
  it.keys = new KeyStore(dataDir, fakeShell());
  it.refresh = async () => {};
  assert.deepEqual(it.imports().entries.filter(({ skip }) => !skip).map(({ id }) => id).sort(), ["ds", "sf"]);
  await it.take(["ds", "sf", "chat", "me", "kimi"]);
  assert.deepEqual(it.state().providers.map(({ id }) => id).sort(), ["deepseek", "siliconflow"]);
  assert.equal(await it.keys.read(sources.find(({ id }) => id === "deepseek")), "sk-ds");
  assert.equal(await it.keys.read(sources.find(({ id }) => id === "siliconflow")), "sk-sf");
  for (const name of readdirSync(dataDir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile() && entry.name.endsWith(".json"))) {
    assert.doesNotMatch(readFileSync(join(name.parentPath, name.name), "utf8"), /sk-/);
  }
  assert.deepEqual(readFileSync(source.file), before);
});

test("CC Switch 关着时读它的数据，不在旁边留下文件", t => {
  const dir = folder(t, "endpoint"), { file, db } = ccSwitch(dir);
  db.close();
  assert.equal(readCcSwitch(file).length, 8);
  assert.deepEqual(readdirSync(dir), ["cc-switch.db"]);
});

test("找 CC Switch 的数据：先看它设置里改过的位置，再看用户目录", t => {
  const dir = folder(t, "endpoint");
  assert.equal(ccSwitchFile({}, dir), undefined);
  assert.throws(() => readCcSwitch(join(dir, "none.db")), /无法读取/);
  for (const name of [".cc-switch", "moved"]) { mkdirSync(join(dir, name)); writeFileSync(join(dir, name, "cc-switch.db"), ""); }
  assert.equal(ccSwitchFile({}, dir), join(dir, ".cc-switch", "cc-switch.db"));
  mkdirSync(join(dir, "com.ccswitch.desktop"));
  writeFileSync(join(dir, "com.ccswitch.desktop", "app_paths.json"), JSON.stringify({ app_config_dir_override: "~/moved" }));
  assert.equal(ccSwitchFile({ APPDATA: dir }, dir), join(dir, "moved", "cc-switch.db"));
});

test("标出官方不许自动调用的套餐", () => {
  for (const host of ["coding.dashscope.aliyuncs.com", "token-plan.cn-beijing.maas.aliyuncs.com"]) assert.ok(planWarning(`https://${host}/apps/anthropic`));
  assert.equal(planWarning("https://api.moonshot.cn/anthropic"), undefined);
});
