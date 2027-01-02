import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { planWarning, sources } from "./catalog.js";
import { listed as shown, readCcSwitch } from "./ccswitch.js";
import { COMPONENT_API, type Component, type Conversation, type OfficeTool, type PanelTool } from "./component.js";
import { makeCopy, pathInside, removeCopy, type Copy } from "./copy.js";
import { chooseEngine, engineRules, engines, usable, type EngineId } from "./engine.js";
import type { OfficeHost } from "./host.js";
import { isLoopback, modelIdPattern, probe, remoteModels, serviceError } from "./endpoint.js";
import { OpenCode } from "./install.js";
import { KeyStore } from "./keys.js";
import { serviceEnv } from "./launch.js";
import { costOf } from "./prices.js";
import type { Job } from "./provide.js";
import { sizeOf, withSizes } from "./sizes.js";
import { DEFAULT_LIMIT, isBuiltIn, newestModels, priceOf, endpointOf, Supply, type Provider } from "./supply.js";
import { scenes } from "./talk.js";
import type { OfficeWindow } from "./window.js";

const ID = "providers", WAIT_SECONDS = 50, LOOK_MS = 300;
/** Copies nobody has worked in for this long are removed; the changes stay with the record. */
const DAY_MS = 24 * 60 * 60_000, KEEP_MS = 7 * 24 * 60 * 60_000;
const program = fileURLToPath(new URL("./provide.js", import.meta.url));

interface Work { task_id?: string; title?: string; scene: string; provider: string; model: string; reason: string; task: string; project?: string; write?: boolean; paths?: string[]; continue_run?: string }
interface Record_ { run_id: string; task_id: string; title: string; provider: string; model: string; project: string; status: string; error: string | null; pid?: number; changed: string[]; outside?: string[]; cost?: number; by?: string }

const read = <T>(path: string) => JSON.parse(readFileSync(path, "utf8")) as T;
const pad = (value: number, size = 2) => String(value).padStart(size, "0");
/** Folders are sorted by name, together with those of the skill's script, so they have to begin alike. */
const clock = (now = new Date()) => `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;

class Providers {
  readonly supply: Supply;
  /** The provider whose key window is open. */
  private asking?: string;
  private readonly renewing = new Set<string>();
  private readonly keys: KeyStore;
  readonly opencode: OpenCode;
  private readonly there = (id: EngineId) => id === "opencode" ? this.opencode.on : usable(id);

  constructor(dataDir: string, private readonly window: OfficeWindow) {
    this.supply = new Supply(join(dataDir, ID));
    this.keys = new KeyStore(this.supply.folder);
    this.opencode = new OpenCode(this.supply.folder);
    window.work.answerers.set(ID, run => this.launch("--reply", run));
    void this.tidy().catch(error => console.error(error));
  }

  close() {
    this.window.work.answerers.delete(ID);
  }

  private launch(what: "--run" | "--reply", run: string) {
    // Work goes on while the office restarts; a message is waited for.
    const own = what === "--run", log = own ? openSync(join(this.supply.folder, "provide.log"), "a") : undefined;
    try {
      const child = spawn(process.execPath, [program, "--data", this.supply.folder, "--work", this.window.work.folder, what, run],
        { cwd: this.supply.folder, detached: own, windowsHide: true, stdio: ["ignore", "ignore", log ?? "pipe"], env: serviceEnv() });
      if (own) child.unref();
      return child;
    } finally {
      if (log !== undefined) closeSync(log);
    }
  }

  // What the page shows and changes

  async look() {
    this.renew();
    await this.opencode.look();
  }

  private ready = (provider: Provider) => this.keys.has(endpointOf(provider)) || isLoopback(new URL(provider.baseUrl));

  state() {
    return { asking: this.asking ?? null, opencode: this.opencode.state(), others: (["claude", "codex"] as const).filter(id => usable(id)).map(id => engines[id]),
      providers: this.supply.list().map(provider => ({ id: provider.id, name: provider.name, host: new URL(provider.baseUrl).host, key: this.ready(provider), use: !provider.off, limit: provider.limit,
      spent: this.supply.spent(provider.id), problem: provider.problem ?? null, models: provider.listed.map(({ id }) => ({ id, on: provider.on.includes(id) })) })),
      offered: sources.filter(({ id }) => !this.supply.list().some(provider => provider.id === id)).map(({ id, name, keyUrl }) => ({ id, name, key_url: keyUrl ?? null })) };
  }

  private change(id: string, fields: Partial<Provider>) {
    this.supply.get(id);
    this.supply.save(this.supply.list().map(provider => provider.id === id ? { ...provider, ...fields } : provider));
  }

  add({ source, name, base_url, auth_header }: { source?: string; name?: string; base_url?: string; auth_header?: "x-api-key" }) {
    const known = source ? sources.find(({ id }) => id === source) : undefined;
    if (source && !known) throw new Error("供应商不存在");
    const baseUrl = known?.baseUrl ?? base_url, authHeader = known ? known.authHeader : auth_header;
    if (!baseUrl || !URL.canParse(baseUrl) || !known && !name) throw new Error("请填写名称和有效的地址");
    const url = new URL(baseUrl);
    if (url.username || url.password || url.search || url.hash || url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url))) throw new Error("仅支持 https 地址");
    if (/(^|\.)(anthropic|openai|claude)\.com$/i.test(url.hostname)) throw new Error("Claude 和 GPT 请使用会员");
    const warning = planWarning(baseUrl);
    if (warning) throw new Error(warning);
    const list = this.supply.list(), id = known?.id ?? `own-${randomBytes(4).toString("hex")}`;
    if (list.some(provider => provider.id === id || provider.name === (known?.name ?? name))) throw new Error("该供应商已添加");
    this.supply.save([...list, { id, name: known?.name ?? name!, baseUrl: baseUrl.replace(/\/+$/, ""), ...(authHeader ? { authHeader } : {}), listed: [], on: [], limit: DEFAULT_LIMIT }]);
    return id;
  }

  /** Opens the window for the key. It may stay open longer than a page waits for an answer, so the page asks for the state in the meantime. */
  async key(id: string) {
    const provider = this.supply.get(id);
    if (this.asking) throw new Error("请先完成已打开的 Key 窗口");
    this.asking = id;
    const asked = this.keys.prompt(endpointOf(provider)).then(async answer => {
      if (answer === "already_open") throw new Error("请先完成已打开的 Key 窗口");
      // Removed while the window was open: its key goes as well.
      if (!this.supply.list().some(provider => provider.id === id)) this.keys.forget(id);
      else if (answer === "saved") await this.refresh(id);
      // Without a key nothing was added.
      else if (!provider.listed.length && !this.ready(provider)) this.remove(id);
      return answer;
    }).finally(() => { this.asking = undefined; });
    asked.catch(error => console.error((error as Error).message));
    return Promise.race([asked, new Promise<"open">(done => setTimeout(done, 400, "open"))]);
  }

  /** Asks the provider for its models, which is free. Those the user switched off stay off. */
  async refresh(id: string, quiet = false) {
    const provider = this.supply.get(id), endpoint = endpointOf(provider);
    let key: string | undefined;
    try {
      key = await this.keys.read(endpoint);
      const all = await remoteModels(endpoint, key), found = newestModels(id, all), before = this.supply.get(id);
      // What the user chose stays for as long as the provider has it, and nothing new is switched on behind their back.
      if (quiet) found.push(...all.filter(({ id }) => before.on.includes(id) && !found.some(model => model.id === id)));
      if (!found.length) throw new Error("未获取到型号列表");
      const listed = await withSizes(provider, found);
      const off = quiet ? found.filter(({ id }) => !before.on.includes(id)).map(({ id }) => id) : before.listed.filter(({ id }) => !before.on.includes(id)).map(({ id }) => id);
      this.change(id, { listed, on: listed.map(({ id }) => id).filter(model => !off.includes(model)), problem: undefined, read: new Date().toISOString() });
    } catch (error) {
      // Nobody asked, and what was read before still holds.
      if (quiet) return;
      this.change(id, { problem: serviceError(error, endpoint, key) });
    }
  }

  /** Reads the models again once a day, while somebody is looking. */
  private renew() {
    for (const provider of this.supply.list()) {
      if (provider.off || !this.ready(provider) || !provider.listed.length || this.renewing.has(provider.id) || Date.now() - Date.parse(provider.read ?? "1970-01-01") < DAY_MS) continue;
      this.renewing.add(provider.id);
      // Not again for an hour if it fails.
      void this.refresh(provider.id, true).finally(() => setTimeout(() => this.renewing.delete(provider.id), 60 * 60_000).unref());
    }
  }

  models(id: string, models: string[]) {
    const { listed } = this.supply.get(id);
    if (models.some(model => !listed.some(({ id }) => id === model))) throw new Error("模型不在列表中");
    this.change(id, { on: models });
  }

  use(id: string, on: boolean) {
    this.change(id, { off: !on });
  }

  limit(id: string, yuan: number) {
    this.change(id, { limit: yuan });
  }

  /** One tiny message, which costs next to nothing. */
  async test(id: string) {
    const provider = this.supply.get(id), endpoint = endpointOf(provider), model = provider.on[0] ?? provider.listed[0]?.id;
    if (!model) throw new Error("暂无可用模型");
    const key = await this.keys.read(endpoint);
    try {
      this.supply.spend(id, "test", costOf(priceOf(provider, model), await probe(endpoint, model, key)));
      this.change(id, { problem: undefined });
    } catch (error) {
      const problem = serviceError(error, endpoint, key);
      this.change(id, { problem });
      throw new Error(problem);
    }
  }

  remove(id: string) {
    this.supply.get(id);
    this.keys.forget(id);
    this.supply.save(this.supply.list().filter(provider => provider.id !== id));
  }

  /** CC Switch keeps its keys on this computer. They go straight to the encrypted store. */
  imports() {
    return { entries: readCcSwitch().map(entry => {
      const builtIn = !entry.skip && entry.models.length > 0 && entry.models.every(isBuiltIn);
      return { ...shown(entry), skip: entry.skip ?? entry.warning ?? (builtIn ? "仅接入 Claude、GPT、Gemini 以外的模型" : null) };
    }) };
  }

  async take(ids: readonly string[]) {
    const open = new Set(this.imports().entries.filter(({ skip }) => !skip).map(({ id }) => id));
    for (const entry of readCcSwitch().filter(({ id }) => ids.includes(id) && open.has(id))) {
      const known = sources.find(source => new URL(source.baseUrl).host === new URL(entry.baseUrl!).host);
      const there = known && this.supply.list().find(({ id }) => id === known.id);
      const id = there ? there.id : this.add(known ? { source: known.id } : { name: entry.name, base_url: entry.baseUrl, auth_header: entry.authHeader });
      await this.keys.save(endpointOf(this.supply.get(id)), entry.key!);
      await this.refresh(id);
    }
  }

  // What the AIs use

  library(host: string | null = null) {
    this.renew();
    const missing = (provider: Provider) => { try { chooseEngine(provider, host, this.there); return null; } catch (error) { return (error as Error).message; } };
    return { models: this.supply.list().filter(this.ready).flatMap(provider => provider.on.map(model => {
      const price = priceOf(provider, model), spent = this.supply.spent(provider.id), { context = null, output = null } = sizeOf(provider, model);
      return { provider: provider.id, provider_name: provider.name, model, about: provider.listed.find(({ id }) => id === model)?.about ?? null,
        context_tokens: context, max_output_tokens: output,
        yuan_per_million: { input: price.input, output: price.output }, left_today: Math.max(0, Math.round((provider.limit - spent) * 100) / 100),
        unavailable: provider.off ? "已由用户关闭" : spent >= provider.limit ? "已达每日上限" : missing(provider) };
    })) };
  }

  private dir = (run: string) => join(this.window.work.folder, "runs", run);

  private record(run: string) {
    let found: Record_ | undefined;
    if (/^[\w.-]+$/.test(run)) try { found = read<Record_>(join(this.dir(run), "run.json")); } catch { /* Said below. */ }
    if (found?.by !== ID) throw new Error(`没有这次派活：${run}`);
    return found;
  }

  async dispatch(given: Work, host: string | null) {
    const provider = this.supply.list().find(({ id, name }) => id === given.provider || name === given.provider);
    if (!provider || !provider.on.includes(given.model)) throw new Error("模型库里没有这个模型，请先用 office_models 查看");
    if (provider.off) throw new Error(`${provider.name} 已由用户在模型库关闭，请改用其他模型，或请用户开启`);
    if (!this.ready(provider)) throw new Error(`${provider.name} 未填写 Key，请用户在办公室的模型库中填写`);
    if (this.supply.spent(provider.id) >= provider.limit) throw new Error(`${provider.name} 已达每日上限，请改用其他模型`);
    const writes = given.write ?? given.scene === "implement", before = given.continue_run ? this.record(given.continue_run) : undefined;
    let copy: Copy, earlier: Job | undefined;
    if (before) {
      earlier = read<Job>(join(this.dir(before.run_id), "job.json"));
      if (before.status === "running") throw new Error("该模型正在工作，请等它完成");
      if (earlier.provider !== provider.id || earlier.model !== given.model) throw new Error("继续时不能更换模型，请另派一次");
      if (!earlier.session) throw new Error("该模型的会话无法继续，请另派一次");
      copy = earlier.copy;
      if (!existsSync(copy.cwd)) throw new Error("副本已清理，请另派一次");
    } else {
      if (!given.project || !isAbsolute(given.project) || !existsSync(given.project)) throw new Error("project 要填项目的完整路径");
    }
    // A conversation can only go on in the program it began in.
    const engine = earlier?.engine ?? chooseEngine(provider, host, this.there);
    const paths = (given.paths ?? earlier?.paths ?? []).map(pathInside).filter(Boolean);
    copy ??= await makeCopy(given.project!, join(this.supply.folder, "copies", randomBytes(4).toString("hex")));
    const now = new Date(), run = `${clock(now)}-${pad(now.getMilliseconds(), 3)}${pad(Number.parseInt(randomBytes(1).toString("hex"), 16) % 1000, 3)}-${provider.id}-${given.scene}`, dir = this.dir(run);
    mkdirSync(join(dir, "inbox"), { recursive: true });
    const task = given.task, rights = writes
      ? `直接修改当前目录里的文件。当前目录是项目的独立副本，不影响原项目。${paths.length ? `只能修改：${paths.join("、")}，其他位置的改动不会被采用。` : ""}`
      : "只读，不修改任何文件。";
    const brief = `${task}\n\n---\n${rights}${engineRules(engine)}` +
      `${writes ? "尽早动手，分步写入文件，不要在动手前想完所有细节。完成后用几句话写明改了什么、哪些没有把握、应该怎样测试。" : "直接给出结论和依据。"}`;
    const job: Job = { engine, provider: provider.id, model: given.model, write: writes, paths, copy, ...(earlier?.session ? { session: earlier.session } : {}) };
    const put = (name: string, text: string) => writeFileSync(join(dir, name), text, "utf8");
    put("task.md", task);
    put("brief.md", brief);
    put("job.json", JSON.stringify(job));
    put("run.json.tmp", `${JSON.stringify({ version: 1, run_id: run, task_id: given.task_id ?? before?.task_id ?? `${clock(now)}-${randomBytes(2).toString("hex")}`,
      title: given.title ?? before?.title ?? task.split("\n").find(line => line.trim())!.replace(/^#+\s*/, "").slice(0, 60), scene: given.scene, provider: provider.name, model: given.model, effort: null, host, engine,
      reason: given.reason, project: before?.project ?? given.project, writable: writes, started: now.toISOString(), ended: null, status: "running", error: null, changed: [], can_reply: true, by: ID, paths }, null, 2)}\n`);
    renameSync(join(dir, "run.json.tmp"), join(dir, "run.json"));
    const child = this.launch("--run", run);
    child.once("error", error => {
      put("run.json.tmp", JSON.stringify({ ...read<object>(join(dir, "run.json")), status: "failed", error: error.message, ended: new Date().toISOString() }));
      renameSync(join(dir, "run.json.tmp"), join(dir, "run.json"));
    });
    return run;
  }

  /** Also tells when the program was killed and could not say so itself. */
  private standing = ({ run_id, task_id }: Record_) => this.window.work.read(task_id, false).runs.find(({ id }) => id === run_id);

  /** How one piece of work stands. It hands over the user's own words, once. */
  outcome(run: string) {
    const record = this.record(run), dir = this.dir(run), view = this.standing(record), status = view?.status ?? record.status;
    if (status === "running") return { run_id: run, task_id: record.task_id, status };
    const text = (name: string) => { try { return readFileSync(join(dir, name), "utf8"); } catch { return ""; } };
    const job = read<Job>(join(dir, "job.json")), step = join(dir, "step.patch"), said = this.unread(dir);
    return { run_id: run, task_id: record.task_id, status, error: view?.error ?? record.error, answer: text("answer.md"), cost_yuan: Math.round((record.cost ?? 0) * 100) / 100,
      ...(job.write ? { changed: record.changed, outside_ignored: record.outside ?? [], copy: job.copy.cwd,
        ...(record.changed.length ? { patch: join(dir, "changes.patch"), ...(existsSync(step) ? { patch_since_last: step } : {}),
          next: `先看 patch，需要时在 copy 里测试。合格后在 ${job.copy.root} 运行 git apply 合入 patch；不合格时用 continue_run 把问题发回给它继续改。` } : {}) } : {}),
      ...(said.length ? { user_messages: said } : {}) };
  }

  private unread(dir: string) {
    const taken = join(dir, `read-${randomBytes(4).toString("hex")}.jsonl`);
    try {
      renameSync(join(dir, "unread.jsonl"), taken);
      return readFileSync(taken, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as object);
    } catch {
      return [];
    }
  }

  async wait(runs: readonly string[], seconds: number) {
    const going = () => runs.some(run => this.standing(this.record(run))?.status === "running");
    for (const end = Date.now() + seconds * 1000; going() && Date.now() < end;) await new Promise(done => setTimeout(done, LOOK_MS));
    return { runs: runs.map(run => this.outcome(run)) };
  }

  patch(run: string) {
    this.record(run);
    const path = join(this.dir(run), "changes.patch");
    if (!existsSync(path)) return { patch: "" };
    return { patch: statSync(path).size > 2_000_000 ? "" : readFileSync(path, "utf8"), large: statSync(path).size > 2_000_000 };
  }

  private async tidy() {
    const copies = new Map<string, { copy: Copy; last: number }>();
    for (const run of existsSync(join(this.window.work.folder, "runs")) ? readdirSync(join(this.window.work.folder, "runs")) : []) {
      const job = join(this.dir(run), "job.json");
      if (!existsSync(job)) continue;
      const { copy } = read<Job>(job), last = Math.max(...["run.json", "inbox", "job.json"].map(name => existsSync(join(this.dir(run), name)) ? statSync(join(this.dir(run), name)).mtimeMs : 0));
      copies.set(copy.folder, { copy, last: Math.max(last, copies.get(copy.folder)?.last ?? 0) });
    }
    for (const { copy, last } of copies.values()) {
      if (Date.now() - last < KEEP_MS || !existsSync(copy.folder) || !copy.folder.startsWith(join(this.supply.folder, "copies"))) continue;
      await removeCopy(copy).catch(error => console.error(`副本没有清理：${(error as Error).message}`));
    }
  }
}

const text = z.string().trim().min(1);

function tools(host: OfficeHost) {
  const now = () => host.running<Providers>(ID), found = new Map<string, OfficeTool>();
  found.set("office_models", { description: "列出办公室模型库里额外接入的模型（Claude、GPT、Gemini 以外），含上下文长度、单次最大输出、价格和今日剩余额度；长度为 null 表示未知。派活前先看，和默认模型池一起比较后自行选择；价格低的适合写代码等用量大的活。带 unavailable 的现在不能用。",
    schema: z.object({}), run: () => now().library(host.caller()), options: { annotations: { readOnlyHint: true } } });
  const schema = z.strictObject({
    provider: text.optional().describe("office_models 返回的 provider"), model: z.string().regex(modelIdPattern).optional(),
    scene: z.enum(Object.keys(scenes) as [string, ...string[]]).optional().describe("implement 为编写，默认可改文件；其余默认只读"),
    task: text.max(200_000).optional().describe("完整任务书。模型看不到这次对话，目标、要改的位置、约束和验收标准都写进来"),
    project: text.optional().describe("项目的完整路径，须在 git 仓库中。模型在它的独立副本里工作，副本包含未提交的改动"),
    paths: z.array(text).max(50).optional().describe("允许修改的文件夹或文件，相对于 project；不填则整个项目"),
    write: z.boolean().optional(), reason: text.max(100).optional().describe("为什么选这个模型，用户看得到"),
    task_id: z.string().regex(/^[^\\/:*?"<>|\0-\x1f]{1,100}$/).optional().describe("和派活脚本用同一个任务编号，归到同一个任务"), title: text.max(60).optional(),
    continue_run: text.optional().describe("上一次的 run_id：在同一个副本和会话里继续改，例如把测试报错发回去"),
    run_ids: z.array(text).min(1).max(20).optional().describe("只读取这几次派活的进展，不再派活"), wait_sec: z.number().int().min(0).max(WAIT_SECONDS).optional(),
  });
  found.set("office_dispatch", { description: "把活派给办公室模型库里的额外模型，可以写代码。写代码时模型在项目的独立副本里改，不影响原项目，也不能运行命令；完成后返回改动清单和 patch，由你检查、测试并合入。" +
      "返回 running 表示还没完成，用 run_ids 再取。默认模型池里的 Claude、GPT、Gemini 仍用派活脚本。", schema,
    async run(input) {
      const { run_ids, wait_sec = WAIT_SECONDS, provider, model, scene, task, reason, ...rest } = schema.parse(input);
      if (run_ids) return now().wait(run_ids, wait_sec);
      if (!provider || !model || !scene || !task || !reason) throw new Error("请填写 provider、model、scene、task 和 reason，或填写 run_ids");
      return now().wait([await now().dispatch({ provider, model, scene, task, reason, ...rest }, host.caller())], wait_sec);
    },
    async follow(call, input, { patience, signal, alive }: Conversation) {
      const until = Date.now() + patience * 1000, look = (given: Record<string, unknown>) => call(given) as Promise<{ runs: { run_id: string; status: string }[] }>;
      if (input.wait_sec === 0) return look(input);
      let state = await look({ ...input, wait_sec: 0 });
      const run_ids = state.runs.map(({ run_id }) => run_id);
      while (!signal.aborted && Date.now() < until && state.runs.some(({ status }) => status === "running")) {
        const next = () => look({ run_ids, wait_sec: Math.min(WAIT_SECONDS, Math.max(0, Math.ceil((until - Date.now()) / 1000))) });
        // The office may be restarted in the meantime; the work goes on without it.
        state = await next().catch(() => new Promise(done => setTimeout(done, 3000)).then(next));
        await alive();
      }
      return state;
    } });
  return found;
}

function panel(host: OfficeHost) {
  const now = () => host.running<Providers>(ID), found = new Map<string, PanelTool>(), one = z.object({ id: text });
  const add = <S extends z.ZodObject>(name: string, description: string, schema: S, run: (input: z.output<S>) => unknown) =>
    found.set(name, { description, schema, run: async input => await run(input as z.output<S>) ?? now().state() });
  add("ui_providers", "供应商和模型。", z.object({}), () => now().look());
  add("ui_opencode_install", "用 npm 安装 OpenCode。", z.object({}), () => now().opencode.install());
  add("ui_opencode_use", "选择是否使用 OpenCode。", z.object({ on: z.boolean() }), a => now().opencode.use(a.on));
  add("ui_provider_add", "添加供应商。", z.object({ source: text.optional(), name: text.max(20).optional(), base_url: text.optional(), auth_header: z.literal("x-api-key").optional() }), a => ({ id: now().add(a), ...now().state() }));
  add("ui_provider_key", "在本机窗口填写 Key。", one, async a => ({ key: await now().key(a.id), ...now().state() }));
  add("ui_provider_refresh", "更新模型列表。", one, a => now().refresh(a.id));
  add("ui_provider_models", "选择可用模型。", one.extend({ models: z.array(text).max(3) }), a => now().models(a.id, a.models));
  add("ui_provider_use", "开启或关闭供应商。", one.extend({ on: z.boolean() }), a => now().use(a.id, a.on));
  add("ui_provider_limit", "修改每日上限。", one.extend({ yuan: z.number().positive().max(10_000) }), a => now().limit(a.id, a.yuan));
  add("ui_provider_test", "测试连接。", one, a => now().test(a.id));
  add("ui_provider_remove", "移除供应商。", one, a => now().remove(a.id));
  add("ui_provider_imports", "查看 CC Switch 中的供应商。", z.object({}), () => now().imports());
  add("ui_provider_import", "从 CC Switch 导入。", z.object({ ids: z.array(text).min(1).max(50) }), a => now().take(a.ids));
  add("ui_provider_patch", "查看改动。", z.object({ run_id: text }), a => now().patch(a.run_id));
  return found;
}

export type ProviderView = ReturnType<Providers["state"]>;

export const providers: Component<Providers> = {
  id: ID, name: "供应商", about: "接入 Claude、GPT、Gemini 以外的模型", api: COMPONENT_API,
  start: ({ window, options }) => new Providers(options.dataDir, window),
  stop: async running => running.close(),
  tools, panel,
};
