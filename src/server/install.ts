import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { runProgram } from "./engine.js";
import { findProgram } from "./program.js";

/** The line of OpenCode whose rights the office knows how to write. The command is fixed: nothing in it comes from the page. Newer versions of npm run a package's own setup only when it is named. */
const COMMAND = ["install", "-g", "opencode-ai@1", "--allow-scripts=opencode-ai", "--no-audit", "--no-fund", "--loglevel=http"];
const LIMIT_MS = 10 * 60_000;
const windows = process.platform === "win32";

/** One line as npm printed it, without colours or the name and password an address may hold. */
const plain = (line: string) => line.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").replace(/\/\/[^/\s@]+@/g, "//").trim().slice(0, 200);

/** Why it failed, in the words of the page. */
export function failure(lines: readonly string[]) {
  const said = lines.join("\n");
  if (/E(TIMEDOUT|NOTFOUND|CONN\w+|AI_AGAIN|NETUNREACH)|ERR_SOCKET_TIMEOUT|network/.test(said)) return "网络连接失败";
  if (/\bE(ACCES|PERM)\b/.test(said)) return "没有写入权限";
  if (/\bENOSPC\b/.test(said)) return "磁盘空间不足";
  if (/\bEBUSY\b/.test(said)) return "文件正在使用，请关闭 OpenCode 后重试";
  return lines.filter(line => /^npm (error|ERR!)/.test(line) && !/complete log|^npm (error|ERR!)\s*(code \S+)?$/i.test(line)).at(0)?.replace(/^npm (error|ERR!)\s*/, "").slice(0, 120) || "npm 未完成安装";
}

interface Saved { /** What the user's switch says; until it is used, OpenCode is taken if it is there. */ on?: boolean; /** Where npm put the program, if the office was started without that folder in its PATH. */ folder?: string }

/** OpenCode on this computer: whether it is there, putting it there, and whether the user wants it used. */
export class OpenCode {
  private installing?: { started: string; line: string };
  private problem?: string;
  private version?: { path: string; text: string };

  constructor(private readonly folder: string) {
    this.reach(this.saved().folder);
  }

  private get file() {
    return join(this.folder, "opencode.json");
  }
  private saved(): Saved {
    try {
      return JSON.parse(readFileSync(this.file, "utf8")) as Saved;
    } catch {
      return {};
    }
  }
  private save(fields: Saved) {
    mkdirSync(this.folder, { recursive: true });
    writeFileSync(`${this.file}.tmp`, JSON.stringify({ ...this.saved(), ...fields }), "utf8");
    renameSync(`${this.file}.tmp`, this.file);
  }
  /** Adds npm's folder behind the others, for this process and those it starts. */
  private reach(folder: string | undefined) {
    if (!folder || findProgram("opencode") || !existsSync(folder)) return;
    const name = Object.keys(process.env).find(key => key.toUpperCase() === "PATH") ?? "PATH";
    process.env[name] = [process.env[name], folder].filter(Boolean).join(delimiter);
  }

  get on() {
    return !!findProgram("opencode") && this.saved().on !== false;
  }
  use(on: boolean) {
    if (on && !findProgram("opencode")) throw new Error("请先安装 OpenCode");
    this.save({ on });
  }

  state() {
    const path = findProgram("opencode");
    return { installed: !!path, on: this.on, version: path && this.version?.path === path ? this.version.text : null, npm: !!findProgram("npm"), installing: this.installing ?? null, problem: this.problem ?? null };
  }
  /** Asks the program for its version, once for each place it is found in. */
  async look() {
    const path = findProgram("opencode");
    if (!path || this.version?.path === path) return;
    const text = /\d+\.\d+\.\d+\S*/.exec(await runProgram("opencode", ["--version"]))?.[0];
    if (text) this.version = { path, text };
  }

  install() {
    if (this.installing || findProgram("opencode")) return;
    const npm = findProgram("npm");
    if (!npm) throw new Error("未找到 npm");
    const now = this.installing = { started: new Date().toISOString(), line: "" }, last: string[] = [];
    this.problem = undefined;
    const child = spawn(windows ? "cmd.exe" : npm, windows ? ["/c", "npm", ...COMMAND] : COMMAND,
      { cwd: this.folder, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NoDefaultCurrentDirectoryInExePath: "1" } });
    let rest = "", late = false;
    const hear = (chunk: string) => {
      const lines = (rest + chunk).split(/[\r\n]+/);
      rest = lines.pop()!.slice(-2000);
      for (const line of lines.map(plain).filter(Boolean)) {
        now.line = line;
        last.push(line);
        if (last.length > 200) last.shift();
      }
    };
    child.stdout.setEncoding("utf8").on("data", hear);
    child.stderr.setEncoding("utf8").on("data", hear);
    const timer = setTimeout(() => {
      late = true;
      if (windows && child.pid) spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => child.kill());
      else child.kill();
    }, LIMIT_MS);
    const done = async (code: number | null) => {
      clearTimeout(timer);
      if (this.installing !== now) return;
      try {
        if (late) throw new Error("安装超时");
        if (code !== 0) throw new Error(failure(last));
        if (!findProgram("opencode")) {
          const prefix = (await runProgram("npm", ["prefix", "-g"])).trim(), folder = windows ? prefix : join(prefix, "bin");
          this.reach(prefix ? folder : undefined);
          if (!findProgram("opencode")) throw new Error("安装后未检测到 OpenCode");
          this.save({ folder });
        }
        await this.look();
        // Downloaded, but its own setup did not run.
        if (!this.version) throw new Error("OpenCode 无法启动");
        this.save({ on: true });
      } catch (error) {
        this.problem = (error as Error).message;
      } finally {
        this.installing = undefined;
      }
    };
    child.on("error", () => void done(-1));
    child.on("close", code => void done(code));
  }
}
