import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";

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

/** Starts the office service on its own, so that it stays when the tool or conversation that needed it is closed. */
export function launchService(entry: string, dataDir: string, args: readonly string[], timeoutMs = 10_000) {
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
    const timer = setTimeout(finish, timeoutMs);
    child.once("message", finish);
    child.once("exit", finish);
    child.once("error", finish);
  });
}
