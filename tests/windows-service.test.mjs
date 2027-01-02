import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { serviceTask } from "../dist/server/launch.js";
import { acquireDataLock } from "../dist/server/lock.js";
import { claudeConfig, codexConfig, running, swap, taskName, taskXml } from "../tools/windows-service.mjs";
import { cleanup, folder } from "./office-sample.mjs";
import { writeRun } from "./work-sample.mjs";

const server = { command: "node", args: ["F:\\office\\dist\\server\\index.js", "--data-dir", "F:\\数据"] }, PLUGIN = JSON.stringify({ name: "office-mcp" });
const write = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };

/** Runs the script for a user whose home, and an office whose source, are folders of the test. */
function script(t) {
  const root = folder(t, "tool"), home = join(root, "home"), repo = join(root, "repo"), dataDir = join(root, "data"), env = { ...process.env, USERPROFILE: home, HOME: home };
  mkdirSync(join(home, ".codex"), { recursive: true });
  write(join(repo, "plugin.json"), PLUGIN);
  write(join(repo, "skills", "office", "SKILL.md"), "技能");
  return { root, home, repo, dataDir, env, run: async (...args) => (await promisify(execFile)(process.execPath, [resolve("tools/windows-service.mjs"), ...args,
    "--repo", repo, "--data-dir", dataDir, "--reports-dir", join(root, "reports"), "--work-dir", join(root, "work")], { env })).stdout };
}

const backupOf = home => {
  const all = join(home, ".config", "office-mcp-backup");
  return join(all, readdirSync(all)[0]);
};

/**
 * An office that only notes that it is asked to stop, and refuses while there is a file `busy`; a build that makes another one;
 * and Node under the name of schtasks, which keeps the state of the task in a file.
 */
function pretend({ root, repo, dataDir, env }, state) {
  const path = (...names) => JSON.stringify(join(root, ...names)), bin = join(root, "bin"), preload = join(root, "schtasks.cjs"), task = join(root, "task"), asked = join(root, "asked");
  const entry = `import { appendFileSync, existsSync } from "node:fs"; appendFileSync(${path("asked")}, "stop\\n"); process.exit(existsSync(${path("busy")}) ? 1 : 0);`;
  write(join(repo, "dist", "server", "index.js"), entry);
  const lock = `export * from ${JSON.stringify(pathToFileURL(resolve("dist/server/lock.js")).href)};`;
  for (const [name, program, files] of [["typescript", "tsc", { "index.js": entry, "lock.js": lock }], ["vite", "vite.js", { "window.html": "新" }]]) {
    write(join(repo, "node_modules", name, "package.json"), "{}");
    write(join(repo, "node_modules", name, "bin", program), `const fs = require("node:fs"), { join } = require("node:path"), to = process.argv.at(-1);
fs.mkdirSync(to, { recursive: true });
for (const [name, text] of Object.entries(${JSON.stringify(files)})) fs.writeFileSync(join(to, name), text);`);
  }
  mkdirSync(dataDir);
  mkdirSync(bin);
  copyFileSync(process.execPath, join(bin, "schtasks.exe"));
  // Of a missing task it says 找不到指定的文件 in GBK, as Windows does in Chinese.
  writeFileSync(preload, `const fs = require("node:fs"), { basename } = require("node:path");
if (basename(process.execPath).toLowerCase() === "schtasks.exe") {
  const verb = basename(process.argv[1]), change = process.argv.find(arg => ["/enable", "/disable"].includes(arg)), task = ${path("task")};
  const state = fs.existsSync(task) ? fs.readFileSync(task, "utf8") : "", fail = said => { fs.writeSync(2, said); process.exit(1); };
  fs.appendFileSync(${path("asked")}, [verb, change].filter(Boolean).join(" ") + "\\n");
  if (state === "denied") fail("ERROR: Access is denied.");
  if (!state) fail(Buffer.from("b4edcef33a20cfb5cdb3d5d2b2bbb5bdd6b8b6a8b5c4cec4bcfea1a30d0a", "hex"));
  if (verb === "query") fs.writeSync(1, fs.existsSync(${path("query.xml")}) ? fs.readFileSync(${path("query.xml")})
    : "<Task><Triggers><LogonTrigger><Enabled>false</Enabled></LogonTrigger></Triggers><Settings><Enabled>" + (state === "enabled") + "</Enabled></Settings></Task>");
  if (change) fs.writeFileSync(task, change.slice(1) + "d");
  if (verb === "delete") fs.rmSync(task);
  if (verb === "run") fs.writeFileSync(${path("data", "office.host.json")}, JSON.stringify({ secret: String(process.pid) }));
  process.exit(0);
}`);
  if (state) writeFileSync(task, state);
  env.PATH = `${bin}${delimiter}${process.env.PATH}`;
  env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`;
  return { state: () => existsSync(task) ? readFileSync(task, "utf8") : "missing", upgraded: () => existsSync(join(repo, "dist", "app", "window.html")),
    /** What was asked of both since the last time. */
    asked() {
      const lines = readFileSync(asked, "utf8").trim().split("\n");
      rmSync(asked);
      return lines;
    } };
}

test("任务名与服务端一致；任务登录时启动、每 5 分钟补一次、不限时、不开窗口", () => {
  for (const dir of ["x/data", "D:\\测试目录\\office-data"]) assert.equal(taskName(dir), serviceTask(dir));
  const xml = taskXml({ repo: "F:\\a & b", dataDir: "F:\\数据", reportsDir: "F:\\报告" });
  for (const part of ["<LogonTrigger>", "<Interval>PT5M</Interval>", "<LogonType>InteractiveToken</LogonType>", "<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
    "<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>", "<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>", "<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
    "<Command>conhost.exe</Command>", "F:\\a &amp; b", "&quot;--data-dir&quot; &quot;F:\\数据&quot; &quot;--reports-dir&quot; &quot;F:\\报告&quot; &quot;--host-name&quot; &quot;网页面板&quot; &quot;--service&quot;"]) assert.ok(xml.includes(part), part);
});

test("不加 --apply 只预演：四个命令都不改动任何东西", async t => {
  const { root, home, repo, dataDir, run } = script(t), claude = join(home, ".claude.json");
  writeFileSync(claude, "{}");
  assert.match(await run("install"), new RegExp(`\\[预演\\] 注册计划任务 ${taskName(dataDir)}`));
  assert.match(await run("uninstall", "--dry-run"), /没有注册计划任务/);
  assert.match(await run("upgrade", "--apply", "--dry-run"), /\[预演\] 构建到 .*dist\.next/);
  assert.match(await run("sync"), /\[预演\] Claude Code/);
  assert.equal(readFileSync(claude, "utf8"), "{}");
  assert.deepEqual([readdirSync(root).sort(), readdirSync(home).sort(), readdirSync(repo).sort()], [["home", "repo"], [".claude.json", ".codex"], ["plugin.json", "skills"]]);
});

test("三端配置指向同一个办公室，其他设置不变，原配置有备份", async t => {
  const { root, home, repo, dataDir, run } = script(t), claude = join(home, ".claude.json"), codex = join(home, ".codex", "config.toml"), plugin = join(root, "plugins", "office");
  const before = JSON.stringify({ theme: "dark", projects: { "F:/project": { mcpServers: { office: { command: "old" }, other: { command: "x" } } } } });
  writeFileSync(claude, before);
  writeFileSync(codex, "model = \"m\"\n");
  write(join(plugin, "plugin.json"), PLUGIN);
  write(join(plugin, "rules", "AGENTS.md"), "旧");
  await run("sync", "--apply", "--antigravity-dir", plugin);
  const args = [join(repo, "dist", "server", "index.js"), "--data-dir", dataDir, "--reports-dir", join(root, "reports"), "--work-dir", join(root, "work")];
  const { theme, mcpServers, projects } = JSON.parse(readFileSync(claude, "utf8"));
  assert.deepEqual([theme, mcpServers.office.args, projects["F:/project"].mcpServers], ["dark", args, { other: { command: "x" } }]);
  assert.ok(readFileSync(codex, "utf8").startsWith("model = \"m\"\n"));
  assert.ok(readFileSync(codex, "utf8").includes(`args = ${JSON.stringify(args)}`));
  assert.deepEqual(readdirSync(plugin).sort(), ["mcp_config.json", "plugin.json", "skills"]);
  assert.deepEqual(JSON.parse(readFileSync(join(plugin, "mcp_config.json"), "utf8")).mcpServers.office.args, args);
  const backup = backupOf(home);
  assert.equal(readFileSync(join(backup, "claude.json"), "utf8"), before);
  assert.equal(readFileSync(join(backup, "codex.toml"), "utf8"), "model = \"m\"\n");
  assert.equal(readFileSync(join(backup, "antigravity", "rules", "AGENTS.md"), "utf8"), "旧");
});

test("写明 --work-dir 时，计划任务、三端配置和升级检查用同一个文件夹", async t => {
  const o = script(t), work = join(o.root, "work"), task = pretend(o, "enabled");
  assert.ok((await o.run("install")).includes(`&quot;--work-dir&quot; &quot;${work}&quot; &quot;--host-name&quot;`));
  assert.ok((await o.run("sync")).includes(JSON.stringify(work)));
  writeRun(work, "1", { task_id: "a", started: new Date().toISOString(), status: "running", pid: process.pid });
  await assert.rejects(o.run("upgrade", "--apply"), ({ stderr }) => /请等派活完成后再升级/.test(stderr));
  assert.deepEqual([task.asked(), task.state(), task.upgraded()], [["query"], "enabled", false]);
});

test("Antigravity 的插件文件夹是链接时只换掉链接，原处的文件不动；不是办公室插件的文件夹不碰", async t => {
  const { root, home, run } = script(t), source = join(root, "source"), plugin = join(root, "office"), other = join(root, "other"), claude = join(home, ".claude.json");
  write(join(source, "plugin.json"), PLUGIN);
  symlinkSync(source, plugin, "junction");
  await run("sync", "--apply", "--antigravity-dir", plugin);
  assert.deepEqual(readdirSync(source), ["plugin.json"]);
  assert.deepEqual([lstatSync(plugin).isSymbolicLink(), existsSync(join(plugin, "mcp_config.json"))], [false, true]);

  writeFileSync(claude, "{}");
  write(join(other, "a.txt"), "a");
  await assert.rejects(run("sync", "--apply", "--antigravity-dir", other), ({ stderr }) => /不是办公室的插件文件夹/.test(stderr));
  write(join(other, "plugin.json"), JSON.stringify({ name: "别家" }));
  await assert.rejects(run("sync", "--apply", "--antigravity-dir", other), ({ stderr }) => /不是办公室的插件文件夹/.test(stderr));
  assert.deepEqual([readdirSync(other).sort(), readFileSync(claude, "utf8")], [["a.txt", "plugin.json"], "{}"]);
});

test("Antigravity 的插件文件夹里有链接时，备份的还是链接，它指向的文件不动", async t => {
  const { root, home, run } = script(t), plugin = join(root, "office"), shared = join(root, "shared");
  write(join(plugin, "plugin.json"), PLUGIN);
  write(join(shared, "a.txt"), "a");
  symlinkSync(shared, join(plugin, "shared"), "junction");
  await run("sync", "--apply", "--antigravity-dir", plugin);
  assert.deepEqual([readdirSync(shared), existsSync(join(plugin, "shared"))], [["a.txt"], false]);
  assert.ok(lstatSync(join(backupOf(home), "antigravity", "shared")).isSymbolicLink());
});

test("Antigravity 的文件夹与办公室源码重叠时拒绝，三端配置都不动", async t => {
  const { root, home, repo, run } = script(t), claude = join(home, ".claude.json"), link = join(root, "link");
  writeFileSync(claude, "{}");
  symlinkSync(repo, link, "junction");
  for (const dir of [repo, join(repo, "skills"), join(repo, "新建", "office"), root, link, join(link, "skills")]) {
    await assert.rejects(run("sync", "--apply", "--antigravity-dir", dir), ({ stderr }) => /与办公室的源码 .* 重叠/.test(stderr), dir);
  }
  for (const kind of ["repo", "worktree"]) {
    const plugin = join(root, "plugins", kind), git = join(plugin, ".git");
    write(join(plugin, "plugin.json"), PLUGIN);
    if (kind === "repo") mkdirSync(git);
    else writeFileSync(git, "gitdir: ../repo/.git/worktrees/office\n");
    await assert.rejects(run("sync", "--apply", "--antigravity-dir", plugin), ({ stderr }) => /包含 \.git/.test(stderr));
    assert.deepEqual(readdirSync(plugin).sort(), [".git", "plugin.json"]);
  }
  assert.deepEqual([readFileSync(claude, "utf8"), readdirSync(home).sort(), readdirSync(repo).sort()], ["{}", [".claude.json", ".codex"], ["plugin.json", "skills"]]);
  assert.ok(lstatSync(link).isSymbolicLink());
});

test("Antigravity 的新插件换不上或没有准备好时，原来的文件夹还在", async t => {
  const { root, home, repo, env, run } = script(t), plugin = join(root, "plugins", "office"), preload = join(root, "fail.cjs");
  const fixed = join(dirname(plugin), "office.office-tmp"), shared = join(root, "shared");
  const untouched = () => {
    assert.deepEqual([readdirSync(dirname(plugin)).sort(), readdirSync(plugin).sort(), readFileSync(join(plugin, "old.txt"), "utf8")],
      [["office", "office.office-tmp"], ["old.txt", "plugin.json", "shared"], "旧"]);
    assert.equal(readFileSync(join(fixed, "keep.txt"), "utf8"), "keep");
    assert.ok(lstatSync(join(plugin, "shared")).isSymbolicLink());
  };
  write(join(plugin, "plugin.json"), PLUGIN);
  write(join(plugin, "old.txt"), "旧");
  write(join(fixed, "keep.txt"), "keep");
  write(join(shared, "a.txt"), "a");
  symlinkSync(shared, join(plugin, "shared"), "junction");
  writeFileSync(preload, `const fs = require("node:fs"), rename = fs.renameSync, { basename, dirname } = require("node:path"), plugin = ${JSON.stringify(plugin)};
fs.renameSync = (from, to) => {
  if (process.env.OFFICE_TEST_EXDEV && from === plugin && basename(to) === "antigravity") throw Object.assign(new Error("跨盘"), { code: "EXDEV" });
  if (to === plugin && basename(dirname(from)).startsWith(".office-tmp-") && basename(from) === "new") throw new Error("换不上");
  rename(from, to);
};
require("node:module").syncBuiltinESMExports();`);
  env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`;
  await assert.rejects(run("sync", "--apply", "--antigravity-dir", plugin), ({ stderr }) => /换不上/.test(stderr));
  untouched();
  env.OFFICE_TEST_EXDEV = "1";
  await assert.rejects(run("sync", "--apply", "--antigravity-dir", plugin), ({ stderr }) => /换不上/.test(stderr));
  untouched();
  const backups = join(home, ".config", "office-mcp-backup");
  const saved = readdirSync(backups).map(name => join(backups, name, "antigravity")).find(existsSync);
  assert.equal(readFileSync(join(saved, "old.txt"), "utf8"), "旧");
  assert.ok(lstatSync(join(saved, "shared")).isSymbolicLink());
  assert.deepEqual(readdirSync(shared), ["a.txt"]);
  rmSync(join(repo, "skills"), { recursive: true });
  await assert.rejects(run("sync", "--apply", "--antigravity-dir", plugin), ({ stderr }) => /ENOENT/.test(stderr));
  untouched();
});

test("Claude Code：保留办公室的其他设置，清理旧条目", () => {
  const config = claudeConfig({ mcpServers: { office: { command: "old", args: ["--fake-runner"], env: { A: "1" } }, "office-test": {}, other: {} } }, server);
  assert.deepEqual(config, { mcpServers: { other: {}, office: { type: "stdio", ...server, env: { A: "1" } } } });
});

test("Claude Code：单个项目的设置不带到全局，预演和执行时都说明", async t => {
  const { home, run } = script(t), claude = join(home, ".claude.json");
  const before = { projects: { "F:/a": { mcpServers: { office: { command: "old", args: [], env: { TOKEN: "秘密" } } } }, "F:/b": { mcpServers: { office: { type: "stdio", command: "old", env: {} } } } } };
  writeFileSync(claude, JSON.stringify(before));
  for (const flags of [[], ["--apply"]]) {
    const said = await run("sync", ...flags);
    assert.match(said, /F:\/a 的 office 条目单独设置了 env，.*备份在/);
    assert.doesNotMatch(said, /秘密|F:\/b/);
  }
  const { mcpServers, projects } = JSON.parse(readFileSync(claude, "utf8"));
  assert.deepEqual([Object.keys(mcpServers.office).sort(), projects], [["args", "command", "type"], { "F:/a": { mcpServers: {} }, "F:/b": { mcpServers: {} } }]);
  assert.deepEqual(JSON.parse(readFileSync(join(backupOf(home), "claude.json"), "utf8")), before);
});

test("Codex：只换办公室的启动方式，清理旧条目，换行方式不变", () => {
  const lines = (...text) => text.join("\r\n"), fresh = ["command = \"node\"", `args = ${JSON.stringify(server.args)}`];
  const before = lines("model = \"m\"", "", "[mcp_servers.office-test]", "command = \"x\"", "", "[mcp_servers.office-test.env]", "A = \"1\"", "", "[mcp_servers.\"office\"]", "command = \"old\"",
    "args = [", "  \"--web-port\", \"1\",", "  \"--fake-runner\",", "]", "startup_timeout_sec = 20", "", "[mcp_servers.office.env]", "B = \"2\"", "", "[projects.'F:\\a']", "trust_level = \"trusted\"", "");
  assert.equal(codexConfig(before, server), lines("model = \"m\"", "", "[mcp_servers.\"office\"]", ...fresh, "startup_timeout_sec = 20", "", "[mcp_servers.office.env]", "B = \"2\"", "",
    "[projects.'F:\\a']", "trust_level = \"trusted\"", ""));
  // Doing it again changes nothing.
  assert.equal(codexConfig(codexConfig(before, server), server), codexConfig(before, server));
});

test("Codex：表头可以缩进和带引号；跨行的值里像表头的内容不算表头", () => {
  const lines = (...text) => text.join("\n"), fresh = ["command = \"node\"", `args = ${JSON.stringify(server.args)}`];
  const top = ["notify = [", "  \"a]\", # ]", "  [\"b\"],", "]", "note = \"\"\"", "[mcp_servers.office-test]", "\"\"\"", ""];
  const keep = ["  [mcp_servers.keep]", "  command = \"k\"", ""], dotted = ["[mcp_servers.\"office-test.other\"]", "command = \"o\"", ""];
  const before = lines(...top, "  [mcp_servers.office-test]", "  command = \"x\"", "  args = [", "    \"1\",", "  ]", "", ...keep,
    "  [ mcp_servers . 'office' ] # 说明", "  \"command\" = \"old\"", "  args = [", "    \"--x\", # ]", "    \"[y]\",", "  ]", "  startup_timeout_sec = 20", "", ...dotted);
  const after = lines(...top, ...keep, "  [ mcp_servers . 'office' ] # 说明", ...fresh, "  startup_timeout_sec = 20", "", ...dotted);
  assert.equal(codexConfig(before, server), after);
  assert.equal(codexConfig(after, server), after);
});

test("Codex 识别转义的表名和键名，保留包含引号和反斜线的其他表", () => {
  const head = String.raw`[mcp_servers."off\u0069ce"]`, other = String.raw`[mcp_servers."off\"ice\\"]`;
  const before = [head, String.raw`"\u0061rgs" = ["old"]`, String.raw`"comm\U00000061nd" = "old"`, other,
    String.raw`[mcp_servers."office\u002dtest"]`, ""].join("\n");
  assert.equal(codexConfig(before, server), [head, 'command = "node"', "args = " + JSON.stringify(server.args), other].join("\n"));
});

test("卸载：办公室忙时保留计划任务，之后重试能关掉；任务已经不在时也检查一次", async t => {
  const o = script(t), task = pretend(o, "enabled"), busy = join(o.root, "busy");
  writeFileSync(busy, "");
  await assert.rejects(o.run("uninstall", "--apply"));
  assert.deepEqual([task.asked(), task.state()], [["query", "change /disable", "stop", "change /enable"], "enabled"]);
  rmSync(busy);
  await o.run("uninstall", "--apply");
  assert.deepEqual([task.asked(), task.state()], [["query", "change /disable", "stop", "delete"], "missing"]);
  assert.match(await o.run("uninstall", "--apply"), /没有注册计划任务/);
  assert.deepEqual(task.asked(), ["query", "stop"]);
});

test("计划任务识别有或没有 BOM 的 UTF-16LE，空 XML 或只有触发器状态时中止", async t => {
  const triggers = "<Task><Triggers><LogonTrigger><Enabled>true</Enabled></LogonTrigger></Triggers>";
  for (const bom of ["\uFEFF", ""]) {
    const o = script(t), task = pretend(o, "disabled");
    writeFileSync(join(o.root, "query.xml"), bom + triggers + "<Settings><Enabled>false</Enabled></Settings></Task>", "utf16le");
    await o.run("uninstall", "--apply");
    assert.deepEqual(task.asked(), ["query", "stop", "delete"]);
  }
  const o = script(t), task = pretend(o, "enabled");
  for (const xml of ["", triggers + "<Settings></Settings></Task>"]) {
    writeFileSync(join(o.root, "query.xml"), xml);
    await assert.rejects(o.run("upgrade", "--apply"), ({ stderr }) => /缺少明确的 Settings\/Enabled/.test(stderr));
    assert.deepEqual([task.asked(), task.state(), existsSync(join(o.repo, "dist.next"))], [["query"], "enabled", false]);
  }
});

test("升级后计划任务保持原来的状态；查不到状态时什么都不做", async t => {
  const enabled = script(t), on = pretend(enabled, "enabled");
  writeFileSync(join(enabled.root, "schtasks.cjs"), `
const rename = fs.renameSync, { dataLocked } = require(${JSON.stringify(resolve("dist/server/lock.js"))});
fs.renameSync = (from, to) => {
  if (basename(to) === "dist.prev" || basename(from) === "dist.next") {
    require("node:assert/strict").equal(dataLocked(${JSON.stringify(enabled.dataDir)}), true, "改名时必须持有数据锁");
  }
  rename(from, to);
};
require("node:module").syncBuiltinESMExports();`, { flag: "a" });
  await enabled.run("upgrade", "--apply");
  assert.deepEqual([on.asked(), on.state(), on.upgraded()], [["query", "change /disable", "stop", "change /enable", "run"], "enabled", true]);
  acquireDataLock(enabled.dataDir).release();

  const disabled = script(t), off = pretend(disabled, "disabled");
  assert.match(await disabled.run("upgrade", "--apply"), /保持停用/);
  assert.deepEqual([off.asked(), off.state(), off.upgraded()], [["query", "stop"], "disabled", true]);

  const denied = script(t), unknown = pretend(denied, "denied");
  for (const command of ["upgrade", "uninstall"]) {
    await assert.rejects(denied.run(command, "--apply"), ({ stderr }) => /查询计划任务 .* 失败.*Access is denied/.test(stderr));
  }
  assert.deepEqual([unknown.asked(), unknown.upgraded(), existsSync(join(denied.repo, "dist.next"))], [["query", "query"], false, false]);
});

test("升级：数据目录仍被占用时中止，不切换版本，计划任务恢复", async t => {
  const o = script(t), task = pretend(o, "enabled"), lock = acquireDataLock(o.dataDir);
  cleanup(t, () => lock.release());
  await assert.rejects(o.run("upgrade", "--apply"), ({ stderr }) => /仍被另一个办公室进程占用，升级已中止/.test(stderr));
  assert.deepEqual([task.asked(), task.state(), task.upgraded(), existsSync(join(o.repo, "dist.prev"))],
    [["query", "change /disable", "stop", "change /enable", "run"], "enabled", false, false]);
});

test("升级：正在进行的派活拦下；改名失败时换回原版本", t => {
  const root = folder(t, "tool"), work = join(root, "work"), started = new Date().toISOString();
  assert.deepEqual(running(work), []);
  writeRun(work, "1", { task_id: "a", started, status: "running", pid: process.pid });
  writeRun(work, "2", { task_id: "b", started, status: "running", pid: 2 ** 30 });
  writeRun(work, "3", { task_id: "c", started, ended: started, status: "done" });
  assert.deepEqual(running(work), ["1"]);

  const put = (dir, text) => { mkdirSync(join(root, dir)); writeFileSync(join(root, dir, "v"), text); }, version = dir => readFileSync(join(root, dir, "v"), "utf8");
  put("dist", "旧");
  assert.throws(() => swap(root), { code: "ENOENT" });
  assert.equal(version("dist"), "旧");
  put("dist.next", "新");
  swap(root);
  assert.deepEqual([version("dist"), version("dist.prev"), existsSync(join(root, "dist.next"))], ["新", "旧", false]);
});
