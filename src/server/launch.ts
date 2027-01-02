import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** Written by the service so that the process starting it can tell when it is ready. */
export const READY = "office-service-ready";

/**
 * The environment a tool gives its servers describes the conversation it is in. The service outlives that conversation,
 * so the programs it starts must not take it for their own; Claude Code would even pass on a login that expires.
 */
export function serviceEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (!env.CLAUDECODE) return env;
  return Object.fromEntries(Object.entries(env).filter(([name]) =>
    !/^(CLAUDECODE$|CLAUDE_CODE_)/i.test(name) || /^CLAUDE_CODE_GIT_BASH_PATH$/i.test(name)));
}

/** The Windows task that keeps the service of a data directory running. tools/windows-service.mjs sets it up under the same name. */
export const serviceTask = (dataDir: string) => `OfficeMCP-${createHash("sha256").update(resolve(dataDir).toLowerCase()).digest("hex").slice(0, 16)}`;

/** New each time an office opens. */
function secretOf(dataDir: string) {
  try {
    return (JSON.parse(readFileSync(join(dataDir, "office.host.json"), "utf8")) as { secret: string }).secret;
  } catch {
    // No office is open.
  }
}

/** Has Windows start the service, if the user set that up. Tells whether the office opened. */
async function runTask(dataDir: string, timeoutMs: number) {
  // What an office that was killed has left behind must not count.
  const before = secretOf(dataDir), end = Date.now() + timeoutMs;
  const asked = await new Promise<boolean>(done => {
    execFile("schtasks", ["/run", "/tn", serviceTask(dataDir)], { windowsHide: true, timeout: timeoutMs }, error => done(!error));
  });
  if (!asked) return false;
  for (; Date.now() < end; await new Promise(done => setTimeout(done, 100))) {
    const secret = secretOf(dataDir);
    if (secret && secret !== before) return true;
  }
  return false;
}

/**
 * Starts the office service on its own, so that it stays when the tool or conversation that needed it is closed. Some tools
 * end everything they started, detached or not; what Windows itself starts is out of their reach.
 * Windows gets half of the time, which leaves the rest for starting it directly.
 */
export async function launchService(entry: string, dataDir: string, args: readonly string[], timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs;
  if (process.platform === "win32" && await runTask(dataDir, timeoutMs / 2)) return;
  mkdirSync(dataDir, { recursive: true });
  const log = openSync(join(dataDir, "office.service.log"), "a");
  return new Promise<void>(done => {
    const child = spawn(process.execPath, [entry, ...args, "--service"], {
      cwd: dataDir, detached: true, windowsHide: true, stdio: ["ignore", "ignore", log, "ipc"], env: serviceEnv(),
    });
    closeSync(log);
    const finish = () => {
      clearTimeout(timer);
      child.removeAllListeners();
      child.on("error", () => {});
      if (child.connected) child.disconnect();
      child.unref();
      done();
    };
    const timer = setTimeout(finish, end - Date.now());
    child.once("message", finish);
    child.once("exit", finish);
    child.once("error", finish);
  });
}
