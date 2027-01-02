import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { enabledComponents, loadComponent } from "./component.js";
import { HostSession } from "./host.js";
import { launchService, READY } from "./launch.js";
import { DataLockedError } from "./lock.js";
import { officeServer } from "./mcp.js";
import { panelPort } from "./web.js";

const entry = fileURLToPath(import.meta.url);
/** An open page keeps asking, so this only ends a service nobody looks at any more. One that Windows started stays. */
const SERVICE_IDLE_MS = 12 * 60 * 60_000;

interface MasterOptions {
  dataDir: string;
  reportsDir: string;
  notesDir?: string;
  workDir?: string;
  appHtml: string;
  pipe: string;
  token: string;
  /** Components to start with, until the user switches one on or off. */
  components?: readonly string[];
  hostName?: string;
  takeoverTimeoutMs?: number;
  standbyPollMs?: number;
  /** Wait for the data directory, offering office_takeover, instead of failing when another process owns it. */
  standby?: boolean;
  webPort?: number;
  service?: { onStopped(): void };
  /** Leaves the data to the office service, started through this when needed. */
  launch?: () => Promise<void>;
}

export async function startMaster(options: MasterOptions) {
  const { appHtml, standby, webPort, ...rest } = options;
  const session = new HostSession({
    // Tools and bookmarks rely on the address of a service, so it does not move to another port.
    ...rest, ...(webPort === undefined ? {} : { web: { port: webPort, appHtml, strict: !!options.service } }),
  });
  const parts = await Promise.all(enabledComponents(options.dataDir, options.components).map(loadComponent));
  // A process that only checks whether the data is free holds it for an instant, which must not turn the service away.
  const retryUntil = Date.now() + (options.service ? 2000 : 0);
  if (!options.launch) for (;;) try {
    await session.activate();
    break;
  } catch (error) {
    if (error instanceof DataLockedError && Date.now() < retryUntil) {
      await new Promise(done => setTimeout(done, 100));
      continue;
    }
    if (!standby || !(error instanceof DataLockedError)) throw error;
    session.standBy();
    break;
  }
  const server = officeServer(session, appHtml, parts);
  return {
    server,
    session,
    async close() {
      try {
        await session.close();
      } finally {
        await server.close();
      }
    },
  };
}

/** Nobody sees what a service prints that Windows started, so it goes to the file a tool would have opened for it. */
function logToFile(dataDir: string) {
  const log = join(dataDir, "office.service.log");
  mkdirSync(dataDir, { recursive: true });
  process.stderr.write = (chunk: string | Uint8Array) => {
    appendFileSync(log, chunk);
    return true;
  };
  // Node prints these past process.stderr.
  process.on("uncaughtException", error => {
    console.error(error);
    process.exit(1);
  });
}

async function main() {
  // A model that the skill has called loads the office like any other program would, and would call models again.
  if (process.env.MULTI_MODEL_ACTIVE) throw new Error("办公室不能在被派活的模型里启动（MULTI_MODEL_ACTIVE 已设置），请在主控或终端里打开");
  const { values } = parseArgs({ options: {
    "data-dir": { type: "string" }, "reports-dir": { type: "string" }, "notes-dir": { type: "string" }, "work-dir": { type: "string" }, "app-html": { type: "string" },
    pipe: { type: "string" }, "host-name": { type: "string" }, web: { type: "boolean" }, "no-web": { type: "boolean" }, "web-port": { type: "string" },
    service: { type: "boolean" }, "no-service": { type: "boolean" }, stop: { type: "boolean" }, components: { type: "string" },
    // Of no effect any more, but still written where the office was set up earlier.
    "fake-runner": { type: "boolean" }, "seats-config": { type: "string" }, workdir: { type: "string" },
  } });
  const dataDir = resolve(values["data-dir"] ?? ".office-data");
  // Started by Windows rather than by a tool: it is meant to stay.
  const resident = values.service && !process.send;
  if (resident) logToFile(dataDir);
  const initial = values.components?.split(",").filter(Boolean) ?? [];
  const reportsDir = resolve(values["reports-dir"] ?? process.env.OFFICE_REPORTS_DIR ?? join(dataDir, "reports"));
  const workDir = resolve(values["work-dir"] ?? process.env.OFFICE_WORK_DIR ?? join(homedir(), ".config", "multi-model"));
  const notesDir = resolve(values["notes-dir"] ?? process.env.OFFICE_NOTES_DIR ?? join(workDir, "notes"));
  const appHtml = resolve(values["app-html"] ?? process.env.OFFICE_APP_HTML ?? fileURLToPath(new URL("../app/window.html", import.meta.url)));
  const hostName = values["host-name"] ?? process.env.OFFICE_HOST_NAME ?? (values.web ? "网页面板" : undefined);
  const forward = (name: "web-port" | "pipe" | "components") => values[name] === undefined ? [] : [`--${name}`, values[name]];
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    void master.close().then(() => process.exit(0), error => {
      console.error(error);
      process.exit(1);
    });
  };
  const master = await startMaster({
    // The service leaves at once if another process holds the data; that one keeps serving.
    standby: !values.service, dataDir, reportsDir, notesDir, workDir, components: initial, hostName, appHtml,
    webPort: values["no-web"] ? undefined : Number(values["web-port"] ?? panelPort(dataDir)),
    ...(values.service ? { service: { onStopped: shutdown } } : values["no-service"] ? {} : {
      launch: () => launchService(entry, dataDir, ["--data-dir", dataDir, "--reports-dir", reportsDir, "--notes-dir", notesDir, "--work-dir", workDir, "--app-html", appHtml,
        ...(hostName === undefined ? [] : ["--host-name", hostName]), ...forward("web-port"), ...forward("pipe"), ...forward("components"),
        ...(values["no-web"] ? ["--no-web"] : [])]),
    }),
    pipe: values.pipe ?? `\\\\.\\pipe\\office-mcp-${createHash("sha256").update(dataDir).digest("hex").slice(0, 16)}`,
    token: randomBytes(32).toString("hex"),
  });

  if (values.stop) {
    console.log(await master.session.stopService() ? "办公室已关闭，数据都还在。下次使用时会自动打开。" : "办公室没有在运行。");
    process.exit(0);
  }
  if (values.web) {
    const { panel_url } = await master.session.call("office_open", {}, () => {
      master.session.window();
      throw new Error("办公室服务没有启动，请看数据目录里的 office.service.log");
    }) as { panel_url: string | null };
    console.log(`办公室已打开：${panel_url ?? "网页面板没有启动"}\n它在后台运行，这个窗口可以关掉。要关闭办公室，把 --web 换成 --stop 再运行一次。`);
    process.exit(0);
  }
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  if (values.service) {
    process.send?.(READY, () => process.disconnect?.());
    if (!resident) setInterval(() => { if (master.session.idleMs() > SERVICE_IDLE_MS) shutdown(); }, 60_000);
    return;
  }
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);
  await master.server.connect(new StdioServerTransport());
}

if (process.argv[1] && resolve(process.argv[1]) === entry) {
  main().catch(error => {
    console.error(error);
    process.exit(1);
  });
}
