import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { planWarning } from "./catalog.js";
import { modelIdPattern } from "./endpoint.js";

/** Layout of the data file as of CC Switch's schema 32 (https://github.com/farion1231/cc-switch, src-tauri/src/database). */
interface Row { id: string; name: string; settings_config: string; category: string | null; meta: string | null }

/** Holds a key, so it must not leave this process. Use `listed` for anything shown. */
export interface Imported {
  id: string;
  name: string;
  baseUrl?: string;
  models: string[];
  authHeader?: "x-api-key";
  key?: string;
  /** Why it cannot be taken over. */
  skip?: string;
  warning?: string;
}

/** Same lookup as CC Switch: a folder chosen in its settings, then the home folder. */
export function ccSwitchFile(env: NodeJS.ProcessEnv = process.env, home = homedir()): string | undefined {
  const folders: string[] = [];
  try {
    const chosen = JSON.parse(readFileSync(join(env.APPDATA ?? "", "com.ccswitch.desktop", "app_paths.json"), "utf8")).app_config_dir_override;
    if (typeof chosen === "string" && chosen.trim()) folders.push(chosen.trim().replace(/^~(?=$|[/\\])/, home));
  } catch {
    // Not changed.
  }
  folders.push(join(home, ".cc-switch"), ...(env.HOME ? [join(env.HOME, ".cc-switch")] : []));
  return folders.map(folder => join(folder, "cc-switch.db")).find(existsSync);
}

function convert(row: Row): Imported {
  const entry = { id: row.id, name: row.name.trim() || row.id, models: [] as string[] };
  let settings, meta;
  try {
    settings = JSON.parse(row.settings_config);
    meta = JSON.parse(row.meta || "{}");
  } catch {
    return { ...entry, skip: "无法读取" };
  }
  const env = settings?.env ?? {};
  const text = (name: string) => typeof env[name] === "string" ? env[name].trim() as string : "";
  const address = text("ANTHROPIC_BASE_URL");
  if (row.category === "official" || !address) return { ...entry, skip: "官方会员，无需导入" };
  if (!URL.canParse(address)) return { ...entry, skip: "地址无效" };
  const url = new URL(address);
  const listed = { ...entry, baseUrl: `${url.origin}${url.pathname}`.replace(/\/+$/, "") };
  if (meta.providerType || meta.authBinding) return { ...listed, skip: "不支持代理登录" };
  const format = meta.apiFormat ?? settings.api_format ?? "anthropic";
  if (format !== "anthropic" || meta.isFullUrl) return { ...listed, skip: "不支持格式转换" };
  if (url.protocol !== "https:" || url.username || url.password || url.search) return { ...listed, skip: "仅支持 https 地址" };
  const token = text("ANTHROPIC_AUTH_TOKEN"), apiKey = text("ANTHROPIC_API_KEY");
  const key = meta.apiKeyField === "ANTHROPIC_API_KEY" ? apiKey || token : token || apiKey;
  if (!key || key === "PROXY_MANAGED") return { ...listed, skip: "未包含 Key" };
  const models = [...new Set(["ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL"]
    // The mark for a long context is for Claude Code alone and no part of the provider's name for the model.
    .map(name => text(name).replace(/\[1m\]$/i, "")).filter(model => modelIdPattern.test(model)))];
  const warning = planWarning(address);
  return { ...listed, models, key, ...(key === token ? {} : { authHeader: "x-api-key" as const }), ...(warning ? { warning } : {}) };
}

/** Reads CC Switch's Claude providers without changing anything there. */
export function readCcSwitch(file = ccSwitchFile()): Imported[] {
  if (!file) throw new Error("未找到 CC Switch 数据");
  let db: DatabaseSync | undefined;
  try {
    const url = pathToFileURL(file);
    // Even a read-only visit leaves two helper files behind, unless SQLite may assume that nobody is writing.
    if (!existsSync(`${file}-wal`)) url.searchParams.set("immutable", "1");
    db = new DatabaseSync(url, { readOnly: true });
    const rows = db.prepare("SELECT id, name, settings_config, category, meta FROM providers WHERE app_type = 'claude' ORDER BY sort_index, created_at")
      .all() as unknown as Row[];
    return rows.map(convert);
  } catch {
    // The original message could quote the file's content.
    throw new Error("无法读取 CC Switch 数据");
  } finally {
    db?.close();
  }
}

export const listed = ({ id, name, baseUrl, models, skip, warning }: Imported) =>
  ({ id, name, host: baseUrl ? new URL(baseUrl).host : null, models, skip: skip ?? null, warning: warning ?? null });
