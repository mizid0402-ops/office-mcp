import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { components, enabledComponents, loadComponent, saveComponents, type Client, type Component, type OfficeTool, type Place, type TaskPlace } from "./component.js";
import { OfficeDb } from "./db.js";
import { acquireDataLock, dataLocked, DataLockedError } from "./lock.js";
import { callOffice, officeTools, webPanel } from "./mcp.js";
import { pipeCall, startPipe } from "./pipe.js";
import { startWeb } from "./web.js";
import { OfficeWindow } from "./window.js";
import type { Talk } from "./work.js";

/** Where the tools and the page find the office; there is none while another process owns the data. */
export interface OfficeHost {
  window(): OfficeWindow;
  /** What a component keeps while it runs. Throws if it is switched off. */
  running<T>(id: string): T;
  /** The tool a call comes from. */
  caller(): string | null;
  connected(client: Client): void;
  takeover(force?: boolean): Promise<Record<string, unknown>>;
  components?(): ComponentState[];
  /** A task together with what a component adds to its page. */
  placed?(talk: Talk): Talk & { place?: TaskPlace };
  switchComponent?(id: string, on: boolean): Promise<void>;
  /** Where a browser on this computer can open the panel. */
  panelUrl?(): string | undefined;
  /** Whether tools can count on that page being there. */
  servesPage?(): boolean;
  /** Passes a tool call on to the office service, or runs it here when this process holds the data itself. */
  call?(name: string, input: unknown, local: () => unknown): Promise<unknown>;
}

export interface ComponentState { id: string; name: string; about: string; on: boolean; error: string | null; place: Place | null }

export interface HostOptions {
  dataDir: string;
  reportsDir: string;
  /** Where the files shared by all tasks are kept. */
  notesDir?: string;
  /** Where a skill that hands out work leaves its records. */
  workDir?: string;
  pipe: string;
  token: string;
  /** Components to start with, until the user switches one on or off. */
  components?: readonly string[];
  hostName?: string;
  /** How long a takeover waits for the other process to let go. */
  takeoverTimeoutMs?: number;
  /** How often a waiting process checks whether the data directory became free. */
  standbyPollMs?: number;
  /** This process only holds the office for other tools; it ends when the office is stopped. */
  service?: { onStopped(): void };
  /** Starts that service. Resolves once it has either opened the office or given up. */
  launch?: () => Promise<void>;
  /** Also serves the panel to browsers on this computer. With `strict` the office does not open unless it gets this very port. */
  web?: { port: number; appHtml: string; strict?: boolean };
}

/** What the active process leaves in the data directory so that another one can ask it to hand over. */
interface HostFile {
  pid: number;
  pipe: string;
  token: string;
  secret: string;
  name: string;
  client: string | null;
  service?: boolean;
  panel_url?: string;
}

interface PassedCall {
  secret: string;
  host: string;
  client?: Client;
  name: string;
  input: unknown;
}

interface Active {
  window: OfficeWindow;
  panelUrl?: string;
  release(): Promise<void>;
}

/** The other process was not there, so nothing it was asked to do can have happened. */
const unreachable = (error: unknown) => ["ENOENT", "ECONNREFUSED"].includes((error as { code?: string }).code ?? "");
const delay = (ms: number) => new Promise(done => setTimeout(done, ms));
const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    return (error as { code?: string }).code === "EPERM";
  }
};

/** How long a service that is asked to stop may take to answer and be gone. */
const STOP_MS = 10_000;

const UNNAMED = "Neon";

/** Owns the data directory while active; otherwise waits, and can take over from the process that owns it. */
export class HostSession implements OfficeHost {
  private readonly name: string;
  private readonly file: string;
  private active?: Active;
  private pending?: Promise<unknown>;
  private poll?: ReturnType<typeof setInterval>;
  private client?: Client;
  private closed = false;
  private readonly parts = new Map<string, { component: Component; running: unknown }>();
  private readonly failures = new Map<string, string>();
  private tools?: Map<string, OfficeTool>;
  private readonly from = new AsyncLocalStorage<string>();
  private secret = "";
  private lastUsed = Date.now();

  constructor(private readonly options: HostOptions) {
    this.name = options.hostName ?? UNNAMED;
    this.file = join(options.dataDir, "office.host.json");
  }

  window() {
    if (this.active) return this.active.window;
    const other = this.other();
    throw new Error(`办公室现在由 ${other ? this.describe(other) : "另一个工具"} 主控。用户要换到这里时，请调用 office_takeover 接手` +
      (other?.panel_url ? `。用户只想看面板时，可在浏览器打开 ${other.panel_url}，不用换主控` : ""));
  }

  running<T>(id: string) {
    this.window();
    const part = this.parts.get(id);
    if (!part) throw new Error(`「${components[id]?.name ?? id}」未开启`);
    return part.running as T;
  }

  caller() {
    return this.from.getStore() ?? this.options.hostName ?? this.client?.name ?? null;
  }

  components(): ComponentState[] {
    return Object.entries(components).map(([id, { name, about }]) => ({ id, name, about, on: this.parts.has(id),
      error: this.failures.get(id) ?? null, place: this.parts.get(id)?.component.place ?? null }));
  }

  placed(talk: Talk) {
    for (const { component, running } of this.parts.values()) {
      const place = component.task?.(running, talk);
      if (place) return { ...talk, place };
    }
    return talk;
  }

  /** A component that does not start only switches itself off. */
  private async startPart(id: string) {
    this.failures.delete(id);
    try {
      const component = await loadComponent(id), window = this.window();
      this.parts.set(id, { component, running: await component.start({ db: window.db, window, options: this.options }) });
    } catch (error) {
      this.failures.set(id, (error as Error).message);
      console.error(`「${components[id].name}」没有启动：${(error as Error).message}`);
    }
    this.tools = undefined;
  }

  private async stopPart(id: string) {
    const part = this.parts.get(id);
    this.parts.delete(id);
    this.tools = undefined;
    await part?.component.stop(part.running);
  }

  switchComponent(id: string, on: boolean) {
    return this.exclusive(async () => {
      if (!Object.hasOwn(components, id)) throw new Error("组件不存在");
      this.window();
      if (on && !this.parts.has(id)) {
        await this.startPart(id);
        const error = this.failures.get(id);
        if (error) throw new Error(`「${components[id].name}」启动失败：${error}`);
      } else if (!on) {
        if (this.busy().length) throw new Error(`「${components[id].name}」正在使用，请稍后关闭`);
        await this.stopPart(id);
        this.failures.delete(id);
      }
      saveComponents(this.options.dataDir, [...this.parts.keys()]);
    });
  }

  /** What would be cut off if the office closed now. */
  private busy() {
    return [...this.parts.values()].flatMap(({ component, running }) => component.busy?.(running) ?? []);
  }

  panelUrl() {
    return this.active?.panelUrl;
  }

  servesPage() {
    return !!this.options.launch && !!this.options.web;
  }

  private other(): HostFile | undefined {
    try {
      return JSON.parse(readFileSync(this.file, "utf8"));
    } catch {
      // Written by an older version, or just removed.
    }
  }

  private describe(host: HostFile) {
    return host.client ? `${host.name}（${host.client}）` : host.name;
  }

  connected(client: Client) {
    this.client = client;
    if (this.active) this.writeFile();
  }

  /** Beside a tool the panel in a browser is a convenience, so the office still opens without it. */
  private async openWeb() {
    const { web } = this.options;
    if (!web) return;
    try {
      return await startWeb(webPanel(this, () => [...this.parts.values()].map(({ component }) => component), web.appHtml), web.port, () => this.touch(), web.strict);
    } catch (error) {
      if (web.strict) throw error;
      console.error(`本机网页面板没有启动：${(error as Error).message}`);
    }
  }

  private writeFile(panelUrl = this.active?.panelUrl) {
    const { pipe, token } = this.options;
    const content: HostFile = { pid: process.pid, pipe, token, secret: this.secret, name: this.name,
      ...(this.options.service ? { service: true } : {}), client: this.client ? `${this.client.name} ${this.client.version}` : null,
      ...(panelUrl ? { panel_url: panelUrl } : {}) };
    writeFileSync(`${this.file}.tmp`, JSON.stringify(content), { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
  }

  /** Throws DataLockedError if another process owns the data directory. */
  async activate() {
    const { dataDir, pipe, token } = this.options;
    const lock = acquireDataLock(dataDir);
    let db: OfficeDb | undefined, pipeOpened: (() => Promise<void>) | undefined;
    try {
      const opened = db = new OfficeDb(dataDir);
      const window = new OfficeWindow(db, this.options);
      const secret = this.secret = randomBytes(32).toString("hex");
      const closePipe = pipeOpened = await startPipe(pipe, token, (method, params) => {
        if (method === "handover") return this.handOver(secret, params as { secret?: string; force?: boolean; stop?: boolean });
        if (method === "tool") return this.serve(secret, params as PassedCall);
        throw new Error("unknown_method");
      });
      const web = await this.openWeb();
      this.active = { window, panelUrl: web?.url, release: async () => {
        window.stop();
        try {
          await web?.close();
          for (const id of [...this.parts.keys()]) await this.stopPart(id);
        } finally {
          try {
            await closePipe();
          } finally {
            try {
              if (this.other()?.secret === secret) rmSync(this.file, { force: true });
              opened.close();
            } finally {
              lock.release();
            }
          }
        }
      } };
      for (const id of enabledComponents(dataDir, this.options.components)) await this.startPart(id);
      window.start();
      this.writeFile();
    } catch (error) {
      if (this.active) await this.release();
      else {
        await pipeOpened?.();
        db?.close();
        lock.release();
      }
      throw error;
    }
    clearInterval(this.poll);
    if (this.closed) await this.release();
  }

  private async release() {
    const active = this.active;
    this.active = undefined;
    await active?.release();
  }

  /** Runs one activation at a time; standby polling and takeover may otherwise overlap. */
  private async exclusive<T>(action: () => Promise<T>): Promise<T> {
    while (this.pending) await this.pending.catch(() => {});
    const run = action();
    this.pending = run;
    try {
      return await run;
    } finally {
      this.pending = undefined;
    }
  }

  /** Becomes active by itself once the owner is gone, e.g. when a tool restarts this server before the old one has exited. */
  standBy(after = 0) {
    const { standbyPollMs = 1500 } = this.options;
    const from = Date.now() + after;
    clearInterval(this.poll);
    this.poll = setInterval(() => {
      if (this.active || this.closed || this.pending || Date.now() < from) return;
      void this.exclusive(() => this.activate()).catch(error => {
        if (!(error instanceof DataLockedError)) console.error(error);
      });
    }, standbyPollMs);
    this.poll.unref();
  }

  private async serve(secret: string, { secret: given, host, client, name, input }: PassedCall) {
    if (given !== secret) throw new Error("unauthorized");
    this.lastUsed = Date.now();
    this.tools ??= officeTools(this, [...this.parts.values()].map(({ component }) => component));
    // A tool that was given no name of its own goes by the one its program reports.
    return this.from.run(host === UNNAMED && client ? client.name : host, () => callOffice(this, this.tools!, name, input));
  }

  /** Time since a tool or an open page last asked for something; 0 while a component is busy. */
  idleMs() {
    return this.busy().length ? 0 : Date.now() - this.lastUsed;
  }

  touch() {
    this.lastUsed = Date.now();
  }

  /**
   * Has the office service do it, starting the service if needed. Without a service, this process holds the data itself
   * as long as no other one does.
   */
  async call(name: string, input: unknown, local: () => unknown): Promise<unknown> {
    const { launch } = this.options;
    if (!launch || this.active) return local();
    for (let started = false; ; started = true) {
      const service = this.other();
      if (service?.service) {
        try {
          return await pipeCall(service.pipe, service.token, "tool", { secret: service.secret, host: this.name,
            client: this.client, name, input } satisfies PassedCall);
        } catch (error) {
          if (!unreachable(error)) throw error;
        }
      }
      if (started) break;
      await this.exclusive(async () => {
        for (const end = Date.now() + 10_000; Date.now() < end; await delay(100)) {
          const now = this.other();
          // Another call, or another tool, may have started it meanwhile.
          if (now?.service && now.secret !== service?.secret) return;
          if (!dataLocked(this.options.dataDir)) return launch();
          if (now && !now.service) return;
        }
      });
    }
    if (!this.active) {
      try {
        await this.exclusive(async () => { if (!this.active) await this.activate(); });
      } catch (error) {
        if (!(error instanceof DataLockedError)) throw error;
      }
    }
    return local();
  }

  private handOver(secret: string, params: { secret?: string; force?: boolean; stop?: boolean }) {
    if (params.secret !== secret || !this.active) throw new Error("unauthorized");
    const { service } = this.options;
    if (service && !params.stop) throw new Error("办公室现在由独立服务统一管理，不用换主控。请把这边的办公室插件更新到新版，就会自动连上");
    const busy = this.busy();
    if (busy.length && !params.force) {
      throw new Error(`「${busy.join("」「")}」还有模型在回答，等答完再接手；用户同意打断时可传 force: true`);
    }
    // Answer first: releasing closes the pipe this request came through.
    setTimeout(() => {
      void this.release().catch(error => console.error(error)).finally(() => {
        if (service) service.onStopped();
        else if (!this.closed) this.standBy(10_000);
      });
    }, 50);
    return { accepted: true };
  }

  takeover(force = false) {
    return this.exclusive(async () => {
      if (this.active) return { taken_over: false, reason: "already_host", host: this.name };
      const first = this.other();
      const deadline = Date.now() + (this.options.takeoverTimeoutMs ?? 8000);
      let asked: string | undefined;
      for (;;) {
        const other = this.other();
        try {
          if (asked && this.options.launch) {
            await this.options.launch();
            if (this.other()?.service) break;
          }
          await this.activate();
          break;
        } catch (error) {
          if (!(error instanceof DataLockedError) && (error as { code?: string }).code !== "EADDRINUSE") throw error;
          // A third process may have been faster, so ask whoever holds it now.
          if (!asked || (other && other.secret !== asked)) {
            if (!other) throw new Error("现在的主控是旧版本，不能自动交接。请先在那边关掉办公室服务，这里会自动接上");
            try {
              await pipeCall(other.pipe, other.token, "handover", { secret: other.secret, force });
            } catch (cause) {
              if ((cause as { code?: string }).code === undefined) throw cause;
              // The other process is already on its way out; keep waiting for the lock.
            }
            asked = other.secret;
          }
          if (Date.now() > deadline) throw new Error("旧主控没有按时让出，请先在那边关掉办公室服务，这里会自动接上");
          await delay(100);
        }
      }
      return { taken_over: true, host: this.name, previous: first ? this.describe(first) : null };
    });
  }

  /** Ends the office service of this data directory and waits until it is gone. Returns false if there is none. */
  async stopService(force = false) {
    const service = this.other();
    if (!service?.service) return false;
    const deadline = Date.now() + STOP_MS;
    try {
      await pipeCall(service.pipe, service.token, "handover", { secret: service.secret, force, stop: true }, STOP_MS);
    } catch (error) {
      if (unreachable(error)) return false;
      throw error;
    }
    // It answers before it lets go.
    for (; Date.now() < deadline; await delay(100)) {
      if (!alive(service.pid) && !dataLocked(this.options.dataDir)) return true;
    }
    throw new Error(`办公室服务同意关闭，但 ${STOP_MS / 1000} 秒后仍未退出（进程 ${service.pid}）或数据目录仍被占用。请稍后再试，原因见数据目录里的 office.service.log`);
  }

  async close() {
    this.closed = true;
    clearInterval(this.poll);
    await this.pending?.catch(() => {});
    await this.release();
  }
}
