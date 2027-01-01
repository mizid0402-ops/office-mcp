import type { Endpoint } from "./endpoint.js";
import type { Limits } from "./pick.js";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import type { Usage } from "./prices.js";
import type { Job } from "./provide.js";
import { responsesUrl, endpointOf, type Provider } from "./supply.js";

/**
 * The program between a provider's model and the files. Each one gets its own settings folder, so the user's sign-ins and settings
 * are neither used nor changed, and each is held to the copy: nothing outside is read or written, and nothing reaches the network.
 */
export const engines = { opencode: "OpenCode", claude: "Claude Code", codex: "Codex" } as const;
export type EngineId = keyof typeof engines;

export interface Answer { text: string; failed: boolean; usage?: Usage }
export interface Heard { session?: string; /** One message of the model, possibly reported again while it grows. */ spent?: { id: string; usage: Usage }; }
interface Call { provider: Provider; job: Pick<Job, "model" | "session" | "copy">; write: boolean; key: string | undefined; limits: Limits; /** The component's own folder. */ folder: string }
interface Started { file: string; args: string[]; env: NodeJS.ProcessEnv; /** Takes one line of what the program prints. */ line(line: string, tell: (heard: Heard) => void): void;
  /** Looks for what the program does not print. */ look?(tell: (heard: Heard) => void): void; /** What it came to. */ end(): Answer | undefined }

/** Read by the user and by the one who handed out the work, who can have the same model go on. */
const CUT = "思考过长，达到单次输出上限；可继续本次派活，要求直接动手";
/** How the programs say so once they have had the model go on a few times. */
const tooLong = /output token (limit|maximum)/i;
const windows = process.platform === "win32";
const json = (line: string) => { try { return JSON.parse(line) as Record<string, any>; } catch { return undefined; } };

/** Where a program is, by its name alone. */
export function findProgram(name: string, env: NodeJS.ProcessEnv = process.env) {
  const path = Object.entries(env).find(([key]) => key.toUpperCase() === "PATH")?.[1] ?? "";
  for (const folder of path.split(delimiter).filter(Boolean)) for (const file of windows ? [`${name}.cmd`, `${name}.exe`] : [name]) if (existsSync(join(folder, file))) return join(folder, file);
}

/** Whether work can be handed to a program here. On Windows Codex's sandbox cannot keep a model from reading outside the copy, and Codex then refuses to start. */
export const usable = (id: EngineId, there = !!findProgram(id), onWindows = windows) => there && !(onWindows && id === "codex");

/**
 * OpenCode comes first, if it is there and the user has it switched on. Without it the program of the tool that hands out the work is used.
 * Codex reaches only providers that offer the newer of OpenAI's two formats.
 */
export function chooseEngine(provider: Provider, host: string | null, there: (id: EngineId) => boolean = id => usable(id)): EngineId {
  const order: EngineId[] = ["opencode", ...(/^codex/i.test(host ?? "") ? ["codex", "claude"] as const : ["claude", "codex"] as const)];
  const found = order.find(id => there(id) && (id !== "codex" || responsesUrl(provider)));
  if (!found) throw new Error(`没有可用的程序，请用户在办公室的模型库中${findProgram("opencode") ? "打开" : "安装"} OpenCode`);
  return found;
}

/** What a model has to know about its tools. */
export const engineRules = (id: EngineId) => id === "codex"
  ? "可以在沙箱里运行命令，但没有网络，也读写不到当前目录以外的文件；完整测试由派活的人运行。"
  : "没有运行命令的工具，也读不到当前目录以外的文件；测试由派活的人运行。";

/**
 * Environment for Claude Code working against another provider. It gets a settings folder of its own: the user's sign-in stays
 * out of it, and an address set there or by CC Switch cannot send this provider's key somewhere else.
 */
export function providerEnv({ id, baseUrl, authHeader }: Endpoint, model: string, key: string | undefined, env: NodeJS.ProcessEnv, dataDir: string): NodeJS.ProcessEnv {
  const rest = Object.entries(env).filter(([name]) => !/^(ANTHROPIC|CLAUDE)_|^CLAUDECODE$/i.test(name) || /^CLAUDE_CODE_GIT_BASH_PATH$/i.test(name));
  const bearer = authHeader !== "x-api-key";
  return {
    ...Object.fromEntries(rest), CLAUDE_CONFIG_DIR: join(dataDir, "claude", id),
    ANTHROPIC_BASE_URL: baseUrl.replace(/\/+$/, ""),
    ...(bearer ? { ANTHROPIC_AUTH_TOKEN: key ?? "none" } : { ANTHROPIC_API_KEY: key ?? "none" }),
    // Claude Code also makes small calls of its own; the provider does not know the models it would pick for them.
    ...Object.fromEntries(["ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL",
      "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_FABLE_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL"].map(name => [name, model])),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
}

interface ClaudeUsage { input_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number; output_tokens?: number }
interface ClaudeModelUsage { inputTokens?: number; cacheCreationInputTokens?: number; cacheReadInputTokens?: number; outputTokens?: number }
interface ClaudeResult { usage?: ClaudeUsage; modelUsage?: Record<string, ClaudeModelUsage> }

/** Counts every model Claude Code used, since it also makes small calls of its own. Its price in dollars holds for Claude only. */
function claudeUsage({ usage, modelUsage }: ClaudeResult): Usage | undefined {
  const parts = Object.values(modelUsage ?? {});
  if (parts.length) {
    const sum = (pick: (part: ClaudeModelUsage) => number) => parts.reduce((total, part) => total + pick(part), 0);
    return { input: sum(m => (m.inputTokens ?? 0) + (m.cacheCreationInputTokens ?? 0)), cached: sum(m => m.cacheReadInputTokens ?? 0), output: sum(m => m.outputTokens ?? 0) };
  }
  return usage && { input: (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0), cached: usage.cache_read_input_tokens ?? 0, output: usage.output_tokens ?? 0 };
}

/** `--restricted` keeps Claude Code's tools inside the copy and leaves the user's own settings out. */
export function claudeArgs({ model, session }: Pick<Job, "model" | "session">, write: boolean) {
  return ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--model", model, "--restricted", "--strict-mcp-config",
    "--tools", write ? "Read,Glob,Grep,Edit,Write" : "Read,Glob,Grep", "--permission-mode", write ? "acceptEdits" : "manual", ...(session ? ["--resume", session] : [])];
}

function claude({ provider, job, write, key, limits, folder }: Call): Started {
  let answer: Answer | undefined;
  const going = new Map<string, { id: string; usage: Record<string, number> }>();
  return { file: "claude", args: claudeArgs(job, write), env: { ...providerEnv(endpointOf(provider), job.model, key, process.env, folder), CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(limits.output) }, end: () => answer,
    line(line, tell) {
      const said = json(line);
      if (!said) return;
      // How long an answer became is told only when it is over, and not with the answer itself.
      const { event } = said, used = event?.message?.usage ?? event?.usage;
      if (said.type === "stream_event" && event?.type === "message_start") going.set(said.parent_tool_use_id ?? "", { id: event.message.id, usage: {} });
      const now = going.get(said.parent_tool_use_id ?? "");
      if (said.type === "stream_event" && now && used) Object.assign(now.usage, used);
      const usage = said.type === "stream_event" && now && used ? claudeUsage({ usage: now.usage }) : undefined;
      tell({ session: said.session_id, ...(usage ? { spent: { id: now!.id, usage } } : {}) });
      if (said.type === "result") answer = { text: said.is_error && tooLong.test(said.result ?? "") ? CUT : said.result ?? "", failed: !!said.is_error, usage: claudeUsage(said) };
    } };
}

/** Settings of the other programs, which would otherwise reach the one that is started. */
const without = (pattern: RegExp) => Object.fromEntries(Object.entries(process.env).filter(([name]) => !pattern.test(name)));

/** The same words hold for both lines of OpenCode, 1 and 2. */
export function openCodeConfig(provider: Provider, model: string, write: boolean, limit: Limits) {
  return { share: "disabled", autoupdate: false, snapshot: false, enabled_providers: ["office"], small_model: `office/${model}`,
    provider: { office: { npm: "@ai-sdk/anthropic", name: provider.name, options: { baseURL: `${provider.baseUrl}/v1`, apiKey: "{env:OFFICE_PROVIDER_KEY}",
      ...(provider.authHeader ? {} : { headers: { Authorization: "Bearer {env:OFFICE_PROVIDER_KEY}" } }) },
      models: { [model]: { name: model, limit } } } },
    permission: { "*": "deny", read: "allow", glob: "allow", grep: "allow", list: "allow", edit: write ? { "*": "allow", ".git": "deny", ".git/**": "deny" } : "deny",
      bash: "deny", task: "deny", webfetch: "deny", websearch: "deny", skill: "deny", question: "deny", external_directory: "deny", opencode_worktree_create: "deny", opencode_worktree_remove: "deny" } };
}

async function openCode({ provider, job, write, key, limits, folder }: Call): Promise<Started> {
  const version = await runProgram("opencode", ["--version"]), line = /(\d+)\.\d+/.exec(version)?.[1];
  // What is denied is written in words that another line may not know.
  if (line !== "1" && line !== "2") throw new Error(`不支持当前版本的 OpenCode：${version.trim().slice(0, 30) || "未知"}`);
  const own = join(folder, "opencode"), texts = new Map<string, string>();
  let last = "", problem = "", cut = false;
  return { file: "opencode", args: ["run", "--format", "json", "--title", "office", "--model", `office/${job.model}`, ...(line === "2" ? ["--standalone"] : []), ...(job.session ? ["--session", job.session] : [])],
    env: { ...without(/^OPENCODE|^XDG_/i), OFFICE_PROVIDER_KEY: key ?? "none", OPENCODE_CONFIG_CONTENT: JSON.stringify(openCodeConfig(provider, job.model, write, limits)),
      // Without this, line 1 never asks for more than 32,000.
      OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX: String(limits.output),
      XDG_CONFIG_HOME: join(own, "config"), XDG_DATA_HOME: join(own, "data"), XDG_STATE_HOME: join(own, "state"), XDG_CACHE_HOME: join(own, "cache"),
      ...Object.fromEntries(["PROJECT_CONFIG", "CLAUDE_CODE", "AUTOUPDATE", "MODELS_FETCH", "LSP_DOWNLOAD", "DEFAULT_PLUGINS", "EXTERNAL_SKILLS"].map(name => [`OPENCODE_DISABLE_${name}`, "1"])) },
    line(line, tell) {
      const said = json(line);
      if (!said) return;
      const { part } = said, { tokens } = part ?? {};
      tell({ session: said.sessionID, ...(said.type === "step_finish" && tokens ? { spent: { id: part.id,
        usage: { input: (tokens.input ?? 0) + (tokens.cache?.write ?? 0), cached: tokens.cache?.read ?? 0, output: (tokens.output ?? 0) + (tokens.reasoning ?? 0) } } } : {}) });
      if (said.type === "text") texts.set(last = part.messageID, [texts.get(part.messageID), part.text].filter(Boolean).join("\n\n"));
      // Thinking counts as well, so a model may use it all up before the first word.
      if (said.type === "step_finish") cut = part?.reason === "length";
      if (said.type === "error") problem = String(said.error?.data?.message ?? said.error?.message ?? said.error?.name ?? "没有回答");
    },
    end: () => problem || cut ? { text: !problem || tooLong.test(problem) ? CUT : problem, failed: true } : last ? { text: texts.get(last)!, failed: false } : undefined };
}

/** Two sets of rights in one settings folder, since a conversation has to be found again with either. */
export function codexConfig(provider: Provider, readable: readonly string[] = []) {
  const quoted = JSON.stringify, rights = (name: string, mode: string) => `[permissions.${name}.filesystem]
":root" = "deny"
":minimal" = "read"
${readable.map(path => `${quoted(path)} = "read"\n`).join("")}[permissions.${name}.filesystem.":workspace_roots"]
"." = "${mode}"
[permissions.${name}.network]
enabled = false
`;
  return `model_provider = "office"
approval_policy = "never"
web_search = "disabled"
default_permissions = "office-read"
suppress_unstable_features_warning = true
[model_providers.office]
name = ${quoted(provider.name)}
base_url = ${quoted(responsesUrl(provider))}
env_key = "OFFICE_PROVIDER_KEY"
wire_api = "responses"
${rights("office-read", "read")}${rights("office-write", "write")}[shell_environment_policy]
inherit = "core"
[skills]
include_instructions = false
[features]
plugins = false
apps = false
multi_agent = false
goals = false
image_generation = false
`;
}

function codex({ provider, job, write, key, folder }: Call): Started {
  const home = join(folder, "codex", provider.id), config = join(home, "config.toml"), found = windows ? undefined : findProgram("codex");
  // Outside Windows the program starts itself once more inside its sandbox, and has to be found there.
  const text = codexConfig(provider, found ? [realpathSync(found).replace(/(\/node_modules)\/.*/, "$1")] : []);
  mkdirSync(home, { recursive: true });
  if (!existsSync(config) || readFileSync(config, "utf8") !== text) {
    writeFileSync(`${config}.${process.pid}`, text, "utf8");
    renameSync(`${config}.${process.pid}`, config);
  }
  const began = Date.now();
  let session = job.session, words = "", problem = "";
  /** Codex prints what it used only at the very end, and then for the whole conversation. Its own record tells it call by call. */
  const look = (tell: (heard: Heard) => void) => {
    if (!session) return;
    const sessions = join(home, "sessions");
    for (const name of existsSync(sessions) ? readdirSync(sessions, { recursive: true, encoding: "utf8" }).filter(name => name.endsWith(`${session}.jsonl`)) : []) {
      readFileSync(join(sessions, name), "utf8").split("\n").forEach((line, i) => {
        const entry = line.includes('"token_count"') ? json(line) : undefined, used = entry?.payload?.info?.last_token_usage;
        if (!used || Date.parse(entry!.timestamp) < began) return;
        const cached = used.cached_input_tokens ?? 0;
        tell({ spent: { id: `${name}:${i}`, usage: { input: used.input_tokens - cached, cached, output: used.output_tokens ?? 0 } } });
      });
    }
  };
  return { file: "codex", look, args: ["exec", "--json", "--skip-git-repo-check", "-c", `default_permissions=office-${write ? "write" : "read"}`, "-m", job.model, ...(job.session ? ["resume", job.session] : []), "-"],
    env: { ...without(/^(CODEX|OPENAI)_/i), CODEX_HOME: home, OFFICE_PROVIDER_KEY: key ?? "none" },
    line(line, tell) {
      const said = json(line);
      if (said?.type === "thread.started") tell({ session: session = said.thread_id });
      if (said?.type === "item.completed" && said.item?.type === "agent_message") words = said.item.text;
      if (said?.type === "turn.failed" || said?.type === "error") problem = String(said.error?.message ?? said.message ?? "没有回答");
      if (said?.type === "turn.completed") problem = "";
    },
    end: () => problem ? { text: problem, failed: true } : words ? { text: words, failed: false } : undefined };
}

/** Short questions to a program itself, never to a model. */
export function runProgram(name: string, args: string[]): Promise<string> {
  const file = findProgram(name);
  return new Promise(resolve => file ? execFile(windows ? "cmd.exe" : file, windows ? ["/c", name, ...args] : args, { windowsHide: true, timeout: 20_000, env: { ...process.env, NoDefaultCurrentDirectoryInExePath: "1" } },
    (_, out) => resolve(out)) : resolve(""));
}

function validateCliArguments(args: string[], sessionId?: string) {
  // cmd.exe expands shell metacharacters before invoking the .cmd wrapper.
  if (args.some(arg => /[&|<>^%!\r\n]/.test(arg))) throw new Error("CLI 参数含 cmd.exe 保留字符");
  if (sessionId && !/^[a-z0-9][\w.-]*$/i.test(sessionId)) throw new Error("CLI 会话编号无效");
}

export async function startEngine(id: EngineId, call: Call) {
  const started = id === "claude" ? claude(call) : id === "codex" ? codex(call) : await openCode(call);
  if (!findProgram(started.file)) throw new Error(`未找到 ${engines[id]}`);
  validateCliArguments(started.args, call.job.session);
  const child = spawn(windows ? "cmd.exe" : started.file, windows ? ["/c", started.file, ...started.args] : started.args,
    { cwd: call.job.copy.cwd, windowsHide: true, detached: !windows, stdio: ["pipe", "pipe", "pipe"], env: { ...Object.fromEntries(Object.entries(started.env).filter(([name]) => !/^(PWD|OLDPWD|INIT_CWD)$/i.test(name))),
      // OpenCode trusts PWD over the folder it was started in, and would otherwise work in the one the office was started from.
      PWD: call.job.copy.cwd, NoDefaultCurrentDirectoryInExePath: "1" } });
  return { child, look: started.look, end: started.end, heard: (tell: (heard: Heard) => void) => {
    createInterface({ input: child.stdout }).on("line", line => started.line(line, tell));
  } };
}
