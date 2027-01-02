/**
 * Keeps the office running on Windows, and moves it to a new version.
 *   node tools/windows-service.mjs install     a task that starts the office when the user signs in
 *   node tools/windows-service.mjs uninstall   removes that task and closes the office
 *   node tools/windows-service.mjs upgrade     builds beside the running version, then changes over
 *   node tools/windows-service.mjs sync        points Claude Code, Codex and Antigravity at this office
 * It only says what it would do (--dry-run) until it is given --apply.
 * Folders: --repo, --data-dir, --reports-dir, --work-dir, and for sync --antigravity-dir, the folder of the office plugin there.
 * Each command has to be given the same ones.
 * In a copy without git, as it comes from the install package, the data is in the folder "data" of that copy.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const file = fileURLToPath(import.meta.url), START_MS = 20_000, RELEASE_MS = 5000;
const entryOf = dist => join(dist, "server", "index.js");
/** The same for the task and the tools, since any of them may be the one that opens the office. */
const startArgs = ({ repo, dataDir, reportsDir, workDir, packaged }) => [entryOf(join(repo, "dist")), "--data-dir", dataDir, "--reports-dir", reportsDir, ...workDir ? ["--work-dir", workDir] : [],
  ...packaged ? ["--components", "conference,steward,providers"] : []];

// The task

/** As in src/server/launch.ts. Not taken from there: this also has to work beside an older build. */
export const taskName = dataDir => `OfficeMCP-${createHash("sha256").update(resolve(dataDir).toLowerCase()).digest("hex").slice(0, 16)}`;

const xml = text => text.replace(/[&<>"]/g, sign => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[sign]);

/** conhost --headless is what keeps node from opening a black window. */
export function taskXml(o) {
  const { dataDir } = o, user = xml(`${process.env.USERDOMAIN ?? "."}\\${userInfo().username}`);
  const args = [process.execPath, ...startArgs(o), "--host-name", "网页面板", "--service"];
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>办公室后台服务（${xml(dataDir)}）</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${user}</UserId>
    </LogonTrigger>
    <TimeTrigger>
      <Repetition>
        <Interval>PT5M</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
      <StartBoundary>2027-01-01T00:00:00</StartBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${user}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <Enabled>true</Enabled>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>conhost.exe</Command>
      <Arguments>--headless ${xml(args.map(arg => `"${arg}"`).join(" "))}</Arguments>
      <WorkingDirectory>${xml(dataDir)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
}

const schtasks = (...args) => execFileSync("schtasks", args, { stdio: "inherit" });

/** "enabled", "disabled" or "missing". Throws if Windows cannot tell, which must not pass for a task that is not there. */
function taskState(name) {
  const { error, status, stdout, stderr } = spawnSync("schtasks", ["/query", "/tn", name, "/xml"]);
  if (error) throw error;
  if (status === 0) {
    const utf16 = (stdout[0] === 0xff && stdout[1] === 0xfe) || stdout.includes(0);
    const rawXml = stdout.toString(utf16 ? "utf16le" : "utf8").replace(/<!--[^]*?-->/g, "");
    const settings = /<Settings>([^]*?)<\/Settings>/.exec(rawXml)?.[1] ?? "";
    // The triggers have a switch of their own.
    const enabled = /<Enabled>\s*(true|false)\s*<\/Enabled>/.exec(settings)?.[1];
    if (!enabled) throw new Error("查询计划任务 " + name + " 失败：XML 缺少明确的 Settings/Enabled");
    return enabled === "true" ? "enabled" : "disabled";
  }
  const utf8 = stderr.toString(), said = utf8.includes("\uFFFD") ? new TextDecoder("gbk").decode(stderr) : utf8;
  if (/cannot find the file specified|找不到指定的文件/.test(said)) return "missing";
  throw new Error(`查询计划任务 ${name} 失败，没有改动任何东西：${said.trim()}`);
}

const stop = (dist, dataDir) => execFileSync(process.execPath, [entryOf(dist), "--data-dir", dataDir, "--stop"], { stdio: "inherit" });

/** New each time an office opens. */
function secretOf(dataDir) {
  try {
    return JSON.parse(readFileSync(join(dataDir, "office.host.json"), "utf8")).secret;
  } catch {
    // No office is open.
  }
}

async function opened(dataDir, before) {
  for (const end = Date.now() + START_MS; Date.now() < end; await new Promise(done => setTimeout(done, 200))) {
    const secret = secretOf(dataDir);
    if (secret && secret !== before) return;
  }
  throw new Error(`计划任务已触发，但办公室 ${START_MS / 1000} 秒内没有打开，原因见 ${join(dataDir, "office.service.log")}`);
}

async function install({ say, ...o }) {
  const name = taskName(o.dataDir), path = join(tmpdir(), `${name}.xml`), before = secretOf(o.dataDir);
  await say(`注册计划任务 ${name}：\n${taskXml(o)}`, () => {
    mkdirSync(o.dataDir, { recursive: true });
    writeFileSync(path, `\uFEFF${taskXml(o)}`, "utf16le");
    try {
      schtasks("/create", "/tn", name, "/xml", path, "/f");
    } finally {
      rmSync(path);
    }
  });
  await say("关闭正在运行的办公室，等它退出", () => stop(join(o.repo, "dist"), o.dataDir));
  await say("启动计划任务，等办公室打开", () => {
    schtasks("/run", "/tn", name);
    return opened(o.dataDir, before);
  });
}

/** The task goes last: an office that is busy stays open, and then the task has to stay too. */
async function uninstall({ say, repo, dataDir }) {
  const name = taskName(dataDir), task = taskState(name);
  if (task === "missing") console.log(`没有注册计划任务 ${name}`);
  if (task === "enabled") await say(`停用计划任务 ${name}`, () => schtasks("/change", "/tn", name, "/disable"));
  try {
    await say("关闭正在运行的办公室，等它退出", () => stop(join(repo, "dist"), dataDir));
  } catch (error) {
    if (task === "enabled") await say(`办公室没有关闭，重新启用计划任务 ${name}`, () => schtasks("/change", "/tn", name, "/enable"));
    throw error;
  }
  if (task !== "missing") await say(`删除计划任务 ${name}`, () => schtasks("/delete", "/tn", name, "/f"));
}

// A new version

function alive(pid) {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    return error.code === "EPERM";
  }
}

/** Work that is going on. As in the office, a program that was killed does not count, nor does a record that cannot be read. */
export function running(workDir) {
  const runs = join(workDir, "runs");
  return (existsSync(runs) ? readdirSync(runs) : []).filter(name => {
    try {
      const { status, pid } = JSON.parse(readFileSync(join(runs, name, "run.json"), "utf8").replace(/^\uFEFF/, ""));
      return status === "running" && (!pid || alive(pid));
    } catch {
      return false;
    }
  });
}

/** Puts dist.next in the place of dist, which stays as dist.prev. */
export function swap(repo) {
  const [dist, next, prev] = ["dist", "dist.next", "dist.prev"].map(name => join(repo, name));
  rmSync(prev, { recursive: true, force: true });
  renameSync(dist, prev);
  try {
    renameSync(next, dist);
  } catch (error) {
    renameSync(prev, dist);
    throw error;
  }
}

function build(repo, next) {
  if (!existsSync(join(repo, "node_modules", "typescript"))) throw new Error(`没有构建工具，请先在 ${repo} 运行 npm.cmd ci`);
  const run = (program, ...args) => execFileSync(process.execPath, [join(repo, "node_modules", ...program), ...args], { cwd: repo, stdio: "inherit" });
  rmSync(next, { recursive: true, force: true });
  run(["typescript", "bin", "tsc"], "-p", "tsconfig.server.json", "--outDir", join(next, "server"));
  run(["vite", "bin", "vite.js"], "build", "--outDir", join(next, "app"));
}

/** --stop only closes the service, not one that is still starting nor a tool that holds the data itself. */
async function lockForSwap(dist, dataDir) {
  const { acquireDataLock, DataLockedError } = await import(pathToFileURL(join(dist, "server", "lock.js")));
  for (const end = Date.now() + RELEASE_MS; ; await new Promise(done => setTimeout(done, 200))) {
    try {
      return acquireDataLock(dataDir);
    } catch (error) {
      if (!(error instanceof DataLockedError)) throw error;
      if (Date.now() >= end) throw new Error(`${dataDir} 仍被另一个办公室进程占用，升级已中止，现在的版本没有变动。请关掉正在使用办公室的工具后再试`);
    }
  }
}

async function upgrade({ say, apply, repo, dataDir, workDir }) {
  const name = taskName(dataDir), task = taskState(name), next = join(repo, "dist.next"), before = secretOf(dataDir);
  const work = resolve(workDir ?? process.env.OFFICE_WORK_DIR ?? join(homedir(), ".config", "multi-model"));
  await say(`构建到 ${next}`, () => build(repo, next));
  const busy = running(work);
  console.log(busy.length ? `还有派活在进行：${busy.join("、")}` : `${work} 里没有正在进行的派活`);
  if (busy.length && apply) throw new Error("请等派活完成后再升级，现在的版本没有变动");
  if (task === "enabled") await say(`停用计划任务 ${name}`, () => schtasks("/change", "/tn", name, "/disable"));
  try {
    // The new version does this, since an older one does not wait.
    await say("关闭正在运行的办公室，等它退出", () => stop(next, dataDir));
    await say("锁定数据目录，将 dist 改名为 dist.prev、dist.next 改名为 dist；改名失败时换回", async () => {
      const lock = await lockForSwap(next, dataDir);
      try {
        swap(repo);
      } finally {
        lock.release();
      }
    });
  } finally {
    if (task === "enabled") await say(`启用并启动计划任务 ${name}`, () => {
      schtasks("/change", "/tn", name, "/enable");
      schtasks("/run", "/tn", name);
    });
  }
  if (task === "enabled") await say("等办公室打开", () => opened(dataDir, before));
  else console.log(`${task === "disabled" ? `计划任务 ${name} 原本就是停用的，保持停用` : "没有注册计划任务"}，下次使用时会自动打开新版本`);
}

// The tools

const server = o => ({ command: "node", args: startArgs(o) });

/** What the entries of single folders set beyond how the office starts, as [folder, names]. */
export const ownSettings = config => Object.entries(config.projects ?? {}).map(([folder, { mcpServers }]) => [folder, Object.entries(mcpServers?.office ?? {})
  .filter(([key, value]) => !["type", "command", "args"].includes(key) && JSON.stringify(value) !== "{}").map(([key]) => key)]).filter(([, keys]) => keys.length);

/** One entry for all folders. One that belongs to a single folder would be used there instead, so those go, along with what they set. */
export function claudeConfig(config, server) {
  const old = config.mcpServers?.office;
  for (const place of [config, ...Object.values(config.projects ?? {})]) {
    delete place.mcpServers?.office;
    delete place.mcpServers?.["office-test"];
  }
  config.mcpServers = { ...config.mcpServers, office: { ...old, type: "stdio", ...server } };
  return config;
}

/** The lines of a TOML file; a value that spans several counts as one, so what looks like a table inside it is not taken for one. */
function statements(text) {
  const all = [];
  let start = 0, depth = 0;
  for (const { 0: sign, index } of text.matchAll(/"""(?:\\[^]|[^\\])*?"{3,5}|'''[^]*?'{3,5}|"(?:\\.|[^"\\\n])*"|'[^'\n]*'|#.*|[[\]\n]/g)) {
    if (sign === "[") depth++;
    else if (sign === "]") depth--;
    else if (sign === "\n" && !depth) {
      all.push(text.slice(start, index).replace(/\r$/, ""));
      start = index + 1;
    }
  }
  return [...all, text.slice(start)];
}

const tomlKey = key => key[0] === '"' ? key.slice(1, -1).replace(/\\(u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|x[0-9a-fA-F]{2}|.)/g,
  (_, escape) => escape.length > 1 ? String.fromCodePoint(parseInt(escape.slice(1), 16))
    : ({ b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", e: "\x1b", '"': '"', "\\": "\\" })[escape]) : key.replace(/^'|'$/g, "");

/** The name of the table that starts here, in its parts: a quoted one may contain dots and brackets. */
function tableName([head = ""]) {
  const inner = /^\s*\[{1,2}((?:"(?:\\.|[^"\\])*"|'[^']*'|[^\]"'])*)\]/.exec(head)?.[1] ?? "";
  return (inner.match(/"(?:\\.|[^"\\])*"|'[^']*'|[\w-]+/g) ?? []).map(tomlKey);
}

/** Changes only the lines of the office; its other settings and everything else in the file stay as they are. */
export function codexConfig(text, { command, args }) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n", parts = [[]];
  for (const line of statements(text)) {
    if (/^\s*\[/.test(line)) parts.push([]);
    parts.at(-1).push(line);
  }
  const of = (part, server) => tableName(part)[0] === "mcp_servers" && tableName(part)[1] === server;
  const kept = parts.filter(part => !of(part, "office-test"));
  const lines = [`command = ${JSON.stringify(command)}`, `args = ${JSON.stringify(args)}`], office = kept.find(part => of(part, "office") && tableName(part).length === 2);
  if (office) office.splice(0, office.length, office[0], ...lines, ...office.slice(1).filter(line => {
    const key = /^\s*("(?:\\.|[^"\\])*"|'[^']*'|[\w-]+)\s*=/.exec(line)?.[1];
    return !key || !["command", "args"].includes(tomlKey(key));
  }));
  else kept.push(["[mcp_servers.office]", ...lines, ""]);
  return kept.flat().join(eol);
}

function copy(from, to) {
  const entry = lstatSync(from);
  if (entry.isSymbolicLink()) {
    const target = readlinkSync(from);
    const type = process.platform === "win32" && statSync(from, { throwIfNoEntry: false })?.isDirectory()
      ? (isAbsolute(target) ? "junction" : "dir") : "file";
    return symlinkSync(target, to, type);
  }
  if (entry.isFile()) return copyFileSync(from, to);
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) copy(join(from, name), join(to, name));
}

function backupPlugin(from, to, parked) {
  try {
    renameSync(from, to);
    return to;
  } catch (error) {
    if (error.code !== "EXDEV" || lstatSync(to, { throwIfNoEntry: false })) throw error;
    copy(from, to);
    renameSync(from, parked);
    return parked;
  }
}

const isPlugin = dir => {
  try {
    return JSON.parse(readFileSync(join(dir, "plugin.json"), "utf8")).name === "office-mcp";
  } catch {
    return false;
  }
};

/** Where a path leads, also when its last folders are not there yet. */
const real = path => existsSync(path) ? realpathSync.native(path) : join(real(dirname(path)), basename(path));

const within = (path, dir) => {
  const way = relative(dir, path);
  return way.split(sep)[0] !== ".." && !isAbsolute(way);
};

/** Throws unless the folder can be replaced: it holds the office plugin or nothing, and is not the source of the office. */
function checkPlugin(dir, repo) {
  const [to, source] = [real(dir), real(repo)];
  if (within(to, source) || within(source, to)) throw new Error(`${dir} 指向 ${to}，与办公室的源码 ${source} 重叠，没有改动任何配置。如果它是指向源码的链接，请先移走这个链接`);
  if (lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) throw new Error(dir + " 包含 .git，拒绝替换 Git 仓库或工作树");
  if (existsSync(dir) && readdirSync(dir).length && !isPlugin(dir)) throw new Error(`${dir} 不是办公室的插件文件夹（plugin.json 的 name 不是 office-mcp），没有改动任何配置`);
}

async function sync({ say, antigravityDir, ...o }) {
  const entry = server(o), backup = join(homedir(), ".config", "office-mcp-backup", new Date().toISOString().replace(/\D/g, "").slice(0, 14));
  const claude = join(homedir(), ".claude.json"), dir = antigravityDir && resolve(antigravityDir);
  if (dir) checkPlugin(dir, o.repo);
  console.log(`办公室的启动方式：${JSON.stringify(entry, null, 2)}\n原配置备份到 ${backup}`);
  const rewrite = async (tool, path, change) => {
    if (!existsSync(path)) return console.log(`${tool}：没有 ${path}，跳过`);
    await say(`${tool}：在 ${path} 写入 office，清理 office-test`, () => {
      const text = readFileSync(path, "utf8");
      mkdirSync(backup, { recursive: true });
      copyFileSync(path, join(backup, tool === "Codex" ? "codex.toml" : "claude.json"));
      writeFileSync(`${path}.office-tmp`, change(text), "utf8");
      renameSync(`${path}.office-tmp`, path);
    });
  };
  for (const [folder, keys] of existsSync(claude) ? ownSettings(JSON.parse(readFileSync(claude, "utf8"))) : []) {
    console.log(`Claude Code：注意，${folder} 的 office 条目单独设置了 ${keys.join("、")}，这些设置不会带到全局；条目会删除，原样备份在 ${join(backup, "claude.json")}`);
  }
  await rewrite("Claude Code", claude, text => `${JSON.stringify(claudeConfig(JSON.parse(text), entry), null, 2)}\n`);
  await rewrite("Codex", join(homedir(), ".codex", "config.toml"), text => codexConfig(text, entry));
  if (!dir) return console.log("Antigravity：没有给出 --antigravity-dir（办公室插件所在的文件夹），跳过");
  await say(`Antigravity：${dir} 换成只有 plugin.json、skills 和 mcp_config.json 的薄插件`, () => {
    const old = join(backup, "antigravity"), there = lstatSync(dir, { throwIfNoEntry: false });
    mkdirSync(dirname(dir), { recursive: true });
    const temp = mkdtempSync(join(dirname(dir), ".office-tmp-")), fresh = join(temp, "new");
    let keepTemp = false;
    try {
      mkdirSync(fresh);
      for (const name of ["plugin.json", "skills"]) copy(join(o.repo, name), join(fresh, name));
      writeFileSync(join(fresh, "mcp_config.json"), `${JSON.stringify({ mcpServers: { office: entry } }, null, 2)}\n`, "utf8");
      if (!isPlugin(fresh)) throw new Error(`${o.repo} 里的 plugin.json 不是办公室的，没有改动 ${dir}`);
      mkdirSync(backup, { recursive: true });
      // Moved as it is: of a link only the link goes, never what it leads to.
      const saved = there && backupPlugin(dir, old, join(temp, "old"));
      try {
        renameSync(fresh, dir);
      } catch (error) {
        if (saved) {
          try {
            renameSync(saved, dir);
          } catch (restoreError) {
            keepTemp = true;
            throw new Error(`替换插件失败且恢复原目录失败，原目录保留在 ${saved}：${error.message}`, { cause: restoreError });
          }
        }
        throw error;
      }
    } finally {
      if (!keepTemp) rmSync(temp, { recursive: true, force: true });
    }
  });
}

async function main() {
  const { positionals: [command], values } = parseArgs({ allowPositionals: true, options: {
    apply: { type: "boolean" }, "dry-run": { type: "boolean" }, repo: { type: "string" }, "data-dir": { type: "string" }, "reports-dir": { type: "string" },
    "work-dir": { type: "string" }, "antigravity-dir": { type: "string" },
  } });
  const run = { install, uninstall, upgrade, sync }[command];
  if (!run) throw new Error("请写明要做什么：install、uninstall、upgrade 或 sync");
  // Also right when this is run from a worktree, which may be gone tomorrow.
  const here = dirname(dirname(file)), packaged = !values.repo && !existsSync(join(here, ".git"));
  const repo = packaged ? here : resolve(values.repo ?? dirname(execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: dirname(file), encoding: "utf8" }).trim()));
  const dataDir = resolve(values["data-dir"] ?? (packaged ? join(repo, "data") : join(repo, "..", "office-data")));
  const apply = !!values.apply && !values["dry-run"];
  await run({ repo, apply, dataDir, packaged, reportsDir: resolve(values["reports-dir"] ?? (packaged ? join(dataDir, "reports") : join(repo, "..", "..", "ai-reports"))),
    workDir: values["work-dir"] && resolve(values["work-dir"]), antigravityDir: values["antigravity-dir"],
    async say(text, act) {
      console.log(`${apply ? "" : "[预演] "}${text}`);
      if (apply) await act();
    } });
  if (!apply) console.log("以上只是预演，没有改动任何东西。确认后加 --apply 执行。");
}

if (process.argv[1] && resolve(process.argv[1]) === file) {
  main().catch(error => {
    console.error(error.message);
    process.exit(1);
  });
}
