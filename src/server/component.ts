import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { z } from "zod";
import type { OfficeDb } from "./db.js";
import type { HostOptions, OfficeHost } from "./host.js";
import type { OfficeWindow } from "./window.js";
import type { Talk } from "./work.js";
import type { WorkshopView } from "./workshop.js";

/** What a component and the window agree on. A component written for another version is not started. */
export const COMPONENT_API = 1;

/** Where a component can stand on the first page: beside the office, switched at the top. */
export type Place = "tab";

/** The conversation a call comes from. */
export interface Conversation {
  /** How many seconds its program lets a call take. */
  patience: number;
  signal: AbortSignal;
  /** Tells the program that the call is still going on. */
  alive(): Promise<void>;
}

/** Something an AI can call. */
export interface OfficeTool {
  description: string;
  schema: z.ZodType;
  run(input: unknown): unknown;
  /** For a call that lasts: runs beside the conversation, which it can keep informed, and makes as many short calls of the tool as it takes. */
  follow?(call: (input: Record<string, unknown>) => Promise<unknown>, input: Record<string, unknown>, conversation: Conversation): Promise<unknown>;
  options?: { _meta?: Record<string, unknown>; annotations?: { readOnlyHint: boolean } };
}

/** Something the user does on the page. The window checks the panel key before it runs. */
export interface PanelTool {
  description: string;
  schema: z.ZodObject;
  run(input: Record<string, unknown>): unknown;
}

/** What a component adds to the page of a task. The window draws it and calls the component's own panel tools, each with the task's id. */
export interface TaskPlace {
  /** A button at the top right. */
  action?: { label: string; tool: string };
  /** Stands below the title instead of what the task is doing. */
  note?: string;
  /** Takes over the message box. The tool is given `to` and `text`, and `again` with the id of a message that is sent once more. The first of `to` is chosen until the user picks another. `waits` while nothing can be sent. */
  say?: { tool: string; to: { id: string; label: string; note: string }[]; waits: boolean;
    /** How a message to `all` may go on by itself, with what is chosen to begin with. The tool is then also given `rounds`, `hands_on`, `stop_on_consensus`, and in `exclude` whom of `to` to leave out. With `readOnly` nobody can be allowed to change files. */
    rounds?: { min: number; max: number; value: number; handsOn: boolean; consensus: boolean; readOnly?: boolean } };
  /** Stops the answer that is being given. */
  stop?: { tool: string };
  /** What came of a discussion, and the changes that wait for the user. */
  workshop?: WorkshopView;
  /** Who can be started to go on with the results, the host's own maker first. */
  handoff?: { targets: { provider: string; model: string; label: string; host?: boolean }[] };
}

export interface ComponentContext {
  db: OfficeDb;
  window: OfficeWindow;
  options: HostOptions;
}

export interface Client { name: string; version: string }

/**
 * A part of the office that can be left out. The window never looks inside one: it starts it, offers what it lists, and stops it.
 * `T` is whatever the component itself needs while it runs.
 */
export interface Component<T = unknown> {
  id: string;
  name: string;
  about: string;
  api: number;
  start(context: ComponentContext): T | Promise<T>;
  stop(running: T): Promise<void>;
  /** Tools of the same name replace the window's. They find what `start` returned through `host.running(id)`. */
  tools(host: OfficeHost): Map<string, OfficeTool>;
  panel(host: OfficeHost): Map<string, PanelTool>;
  /** Where it stands beside the window's first page, drawn from its panel tools. It then takes over the lists of what is left to read. */
  place?: Place;
  /** Its part of a task's page, if it has one for this task. */
  task?(running: T, talk: Talk): TaskPlace | undefined;
  /** What would be cut off if the component were stopped now. */
  busy?(running: T): string[];
}

/** Every component this office knows, loaded only when it is used. Adding one takes a line here. */
export const components: Record<string, { name: string; about: string; load(): Promise<Component> }> = {
  conference: { name: "会议", about: "把任务转为多方会谈", load: async () => (await import("./conference.js")).conference as Component },
  providers: { name: "供应商", about: "接入 Claude、GPT、Gemini 以外的模型", load: async () => (await import("./providers.js")).providers as Component },
  steward: { name: "工作管家", about: "统一查看定论和报告", load: async () => (await import("./steward.js")).steward as Component },
};

const file = (dataDir: string) => join(dataDir, "components.json");

/** What the user switched on, or `initial` as long as nothing was ever switched. */
export function enabledComponents(dataDir: string, initial: readonly string[] = []): string[] {
  if (!existsSync(file(dataDir))) return initial.filter(id => Object.hasOwn(components, id));
  try {
    const saved = JSON.parse(readFileSync(file(dataDir), "utf8")) as { enabled?: unknown };
    return Array.isArray(saved.enabled) ? saved.enabled.filter((id): id is string => typeof id === "string" && Object.hasOwn(components, id)) : [];
  } catch {
    return [];
  }
}

export function saveComponents(dataDir: string, enabled: readonly string[]) {
  writeFileSync(`${file(dataDir)}.tmp`, JSON.stringify({ enabled }), "utf8");
  renameSync(`${file(dataDir)}.tmp`, file(dataDir));
}

export async function loadComponent(id: string) {
  const component = await components[id].load();
  if (component.api !== COMPONENT_API) throw new Error(`「${components[id].name}」适用于其他版本的办公室`);
  return component;
}
