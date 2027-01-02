import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import type { Component, OfficeTool, PanelTool } from "./component.js";
import type { OfficeHost } from "./host.js";
import type { WebPanel } from "./web.js";
import { LAZY, LAYOUTS, type Talk } from "./work.js";

const APP_URI = "ui://office/app.html";
const WINDOW_PAGE = "window.html";
/** One look at the questions. Tools that are not known to be patient give up on a call after a minute. */
const ASK_SECONDS = 50;
const RETRY_MS = 3000, LATE_MS = 100_000;
/** Claude Code lets a call take a day as long as it hears of it, and goes on by itself with what comes back. */
const LONG_ASK_SECONDS = 12 * 60 * 60;

const text = z.string().trim().min(1);
/** How the page opens beside the chat. */
const OPEN_PAGE = "panel_url 是同一个面板的本机网页，切换或关闭会话都不影响它。在 Claude 桌面应用里，如果有 mcp__Claude_Browser__preview_start 工具，" +
  "拿到后立刻用它打开 panel_url（参数 url），让办公室停在右侧。没有这个工具时不要反复搜索，只回一行可点的链接 [打开办公室](panel_url)，并说明点一下就在右侧打开。";

function result(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    structuredContent: value as Record<string, unknown>,
  };
}

function register<S extends z.ZodType>(server: McpServer, name: string, description: string, schema: S,
                                             run: (input: z.output<S>, context: ServerContext) => unknown, options: OfficeTool["options"] = {}) {
  return server.registerTool(name, { description, inputSchema: schema as z.ZodType, ...options }, async (input, context) => {
    return result(await run(schema.parse(input), context));
  });
}

/** What an AI can ask of the window. */
function windowTools(host: OfficeHost, all: () => ReadonlyMap<string, OfficeTool>) {
  const tools = new Map<string, OfficeTool>();
  /** What this conversation has asked and not heard back about. */
  const asked = new Set<string>();
  const add = <S extends z.ZodType>(name: string, description: string, schema: S, run: (input: z.output<S>) => unknown, options?: OfficeTool["options"]) => {
    tools.set(name, { description, schema, run: input => run(schema.parse(input)), options });
  };
  add("office_open", `用户说「进办公室」「打开办公室」时用：打开办公室窗口并读取总览。${OPEN_PAGE}`, z.object({}), () => {
    const window = host.window(), { asks, library } = window.overview();
    return { tasks: window.work.list().filter(task => task.state === "running" || task.state === "waiting")
      .map(({ id, title, host: from, state, started }) => ({ id, title, host: from, state, started })), asks, library, notes: window.brief(), panel_url: host.panelUrl?.() ?? null };
  }, { _meta: { ui: { resourceUri: APP_URI }, "com.google.antigravity/ui": { entrypoints: [{ type: "aux_pane", title: "办公室" }] } } });
  add("office_ask",
    "只问必须由用户决定的事：改变目标、范围或审美方向，无法撤销，花钱，对外发送，改动用户的配置，或影响当前任务以外的内容。其余可以撤销、只影响当前任务的低风险选择自行决定并继续，不提问，在结论里用一行写明决定和理由。拿不准时按需要用户决定处理。" +
      "需要用户拍板时，把问题放进办公室的「待决定」，并等用户选完。有几个问题时逐个放入，后面还有问题的那几次 wait_sec 填 0，最后一次不填 wait_sec，会等到这次对话里的问题全部答完再返回，不要提前结束这一轮。" +
      "返回的 asks 列出每个问题的 status：answered 表示已选，answer 是用户的选择或补充。仍有 open 表示这个工具等不了更久：告诉用户问题在办公室里、选完后回来说一声，用户回来后再用 ask_ids 读取。" +
      "问题由某位模型的回答或某段对话引起时，填 task_id 和 quote，用户可以跳到那句话；返回 quote_found 为 false 表示记录里没有这句话。" +
      "用户在对话里直接回答时，用 ask_ids 加 withdraw: true 撤下问题。用户没选之前不要替用户决定。options 填 2 到 4 项，按自然顺序排列（数量从少到多，改动从小到大），不按倾向排列，每项都写 effect。有倾向时填 recommended（从 0 开始）和 advice，用户展开后才会看到；没有把握时只填 advice，写明各项差不多。",
    z.strictObject({ question: text.max(300).optional(), options: z.array(z.strictObject({ text: text.max(80), effect: text.max(60).describe("选了会怎样：好处和代价都写，各项长短相近，不带倾向") })).min(2).max(4).optional(), urgency: z.enum(["high", "normal", "low"]).optional().describe("提问时必填。high：不决定就无法继续，或选错后难以挽回；normal：可以先做别的；low：可以撤销且只影响当前任务，不会放进待决定，由主控自行决定。页面按紧急度排序"),
      recommended: z.number().int().nonnegative().optional(),
      advice: text.max(200).optional().describe("建议的理由，以及什么情况下应选另一项"),
      task_id: text.optional().describe("派活脚本的任务编号，填了会在问题上显示任务名"), quote: text.max(500).optional().describe("引起这个问题的原句，从该任务的派活任务、模型回答或结论中逐字摘录，不改写，不编造；没有就不填"), ask_ids: z.array(z.uuid()).min(1).max(20).optional(),
      ask_id: z.uuid().optional().describe("只读一个问题时可代替 ask_ids"), withdraw: z.boolean().default(false),
      wait_sec: z.number().int().min(0).max(ASK_SECONDS).optional().describe("只在后面还有问题时填 0，其余不填") }),
    async ({ question, options, urgency, recommended, advice, task_id, quote, ask_ids, ask_id, withdraw, wait_sec = ASK_SECONDS }) => {
      const { asks } = host.window(), known = ask_ids ?? (ask_id ? [ask_id] : undefined);
      if (known && withdraw) return { asks: known.map(id => asks.withdraw(id)) };
      if (known) return { asks: await asks.wait(known, wait_sec) };
      if (!question || !options) throw new Error("请填写 question 和 options，或填写 ask_ids");
      if (!urgency) throw new Error("请填写 urgency");
      if (urgency === "low") return { asks: [], decide: "低风险问题没有放进待决定。请自行决定并继续，在结论里用一行写明决定和理由。" };
      const found = quote ? { quote_found: !!host.window().source(task_id, quote) } : {};
      return { asks: await asks.wait([asks.put({ question, options, recommended, advice, task_id, quote, urgent: urgency === "high", host: host.caller() })], wait_sec), ...found };
    });
  // The user may take as long as it needs, and may settle the questions in any order.
  tools.get("office_ask")!.follow = async (call, input, { patience, signal, alive }) => {
    const began = Date.now(), until = began + patience * 1000, look = (given: Record<string, unknown>) => call(given) as Promise<{ asks: { ask_id: string; status: string }[] }>;
    const first = await look({ ...input, wait_sec: 0 }) as { asks: { ask_id: string; status: string }[]; quote_found?: boolean; decide?: string };
    let found = first;
    for (const { ask_id, status } of found.asks) if (status === "open") asked.add(ask_id);
    if (input.wait_sec === 0 || input.withdraw) return found;
    const ids = [...new Set([...asked, ...found.asks.map(({ ask_id }) => ask_id)])];
    if (!ids.length) return found;
    for (;;) {
      const left = Math.min(ASK_SECONDS, Math.ceil((until - Date.now()) / 1000));
      const next = () => look({ ask_ids: ids, wait_sec: Math.max(0, left) });
      // The office may be restarted in the meantime, for instance for a new version; the questions are still there.
      found = await next().catch(() => new Promise(done => setTimeout(done, RETRY_MS)).then(next));
      if (left <= 0 || signal.aborted || !found.asks.some(({ status }) => status === "open")) break;
      await alive();
    }
    for (const { ask_id, status } of found.asks) if (status !== "open") asked.delete(ask_id);
    // By now the program has let the conversation go on, and hands this over as a notice rather than as the result of a call.
    found = { ...first, ...found };
    return Date.now() - began < LATE_MS ? found : { ...found, next: "用户已在办公室答完。请用 ask_ids 再读取一次这些问题，核对后按答案继续" };
  };
  add("office_note",
    "维护所有任务共用的两个文件。rules 是协作要求：踩过的坑，写现象、原因和以后的要求。preferences 是用户偏好：用户说过或选过的填 user_quote 原话，你推测的不填，会标为待确认。" +
      "同名条目会被替换；remove 为 true 时移除该条。",
    z.strictObject({ kind: z.enum(["rules", "preferences"]), title: text.max(40, "标题最多 40 个字"), topic: text.max(80).optional().describe("来自哪个任务"), remove: z.boolean().default(false),
      symptom: text.max(300).optional(), cause: text.max(300).optional(), rule: text.max(300).optional(),
      text: text.max(300).optional(), user_quote: text.max(300).optional() }),
    ({ kind, title, topic, remove, symptom, cause, rule, text: words, user_quote }) => {
      const { notes } = host.window();
      if (remove) return notes.remove(kind, title);
      if (kind === "rules") {
        if (!symptom || !rule) throw new Error("协作要求须填写 symptom 和 rule");
        return notes.save({ kind, title, symptom, rule, topic, ...(cause ? { cause } : {}) });
      }
      if (!words) throw new Error("用户偏好须填写 text");
      return notes.save({ kind, title, text: words, topic, ...(user_quote ? { user_quote } : {}) });
    });
  add("office_takeover",
    "只在其他工具返回「办公室现在由 … 主控」、且用户要换到这里时调用：旧主控自动让出，所有内容原样接上。旧主控那边还有模型在回答时会拒绝，用户同意打断才传 force。",
    z.object({ force: z.boolean().default(false) }), async a => {
      const taken = await host.takeover(a.force);
      const overview = () => callOffice(host, all(), "office_overview", {});
      return { ...await (host.call ? host.call("office_overview", {}, overview) : overview()) as object, ...taken };
    });
  return tools;
}

/** What the user does on the page. */
function windowPanel(host: OfficeHost) {
  const tools = new Map<string, PanelTool>();
  const add = <S extends z.ZodObject>(name: string, description: string, schema: S, run: (input: z.output<S>) => unknown) => {
    tools.set(name, { description, schema, run: input => run(input as unknown as z.output<S>) });
  };
  const view = () => {
    const lists = host.window().lists();
    return { ...lists, ...host.window().overview(lists.tasks), lazy: host.window().work.lazy, layout: host.window().work.layout, components: host.components?.() ?? [] };
  };
  add("ui_window", "读取窗口首页。", z.object({}), view);
  add("ui_ask_answer", "提交用户对一个问题的选择。", z.object({ ask_id: text, answer: text.max(2000, "内容过长") }), a => ({ ...host.window().asks.answer(a.ask_id, a.answer), ...view() }));
  add("ui_lazy", "设置任务多久没有动静后转为懒加载。", z.object({ minutes: z.literal(LAZY) }), a => {
    host.window().work.lazy = a.minutes;
    return view();
  });
  add("ui_layout", "设置任务页排版。", z.object({ layout: z.enum(LAYOUTS) }), a => {
    host.window().work.layout = a.layout;
    return view();
  });
  add("ui_component", "开启或关闭一个组件。", z.object({ id: text, on: z.boolean() }), async a => {
    if (!host.switchComponent) throw new Error("组件无法在这里开关");
    await host.switchComponent(a.id, a.on);
    return view();
  });
  add("ui_maker_use", "开启或关闭一家公司的模型。", z.object({ id: text, on: z.boolean() }), a => {
    host.window().library.use(a.id, a.on);
    return view();
  });
  add("ui_inbox", "读取待看清单和各任务的派活情况。", z.object({}), () => host.window().lists());
  const run = z.object({ run_id: text }), placed = (talk: Talk) => host.placed?.(talk) ?? talk;
  add("ui_work", "读取一个任务的派活过程。", z.object({ task_id: text, opened: z.boolean().optional() }), a => ({ ...placed(host.window().work.read(a.task_id, a.opened)), ...a.opened && { left: host.window().progress.place(`process:${a.task_id}`) } }));
  add("ui_work_say", "用户向一个被派活的模型发消息。正在回答的排队，已答完的立即回答。", run.extend({ text: text.max(20_000, "消息过长") }), a => placed(host.window().work.say(a.run_id, a.text)));
  add("ui_work_withdraw", "撤回排队中的消息。", run.extend({ message_id: z.uuid() }), a => {
    const { text, task } = host.window().work.withdraw(a.run_id, a.message_id);
    return { text, task: placed(task) };
  });
  add("ui_work_stop", "停止一次派活。", run, a => placed(host.window().work.stop(a.run_id)));
  add("ui_report", "读取一份报告。", z.object({ id: text }), a => {
    const report = host.window().inbox.read(a.id);
    return { ...report, left: host.window().progress.at(`report:${a.id}`, report.at) };
  });
  add("ui_report_seen", "标记已看或未看，不填 id 为全部。", z.object({ id: text.optional(), seen: z.boolean() }), a => {
    host.window().setSeen(a.id === undefined ? undefined : `report:${a.id}`, a.seen);
    return host.window().lists();
  });
  add("ui_reading", "记下用户看到哪里，看完时标为已看。", z.object({ id: text, version: text, at: z.number().min(0).max(1), done: z.boolean(),
    place: z.object({ item: text, into: z.number(), open: z.array(z.string()).max(200) }).optional() }), a => {
    host.window().reading(a.id, a.version, a.at, a.done, a.place);
    return {};
  });
  add("ui_note", "读取共用文件。", z.object({ kind: z.enum(["rules", "preferences"]) }),
    a => ({ text: host.window().notes.read(a.kind), path: host.window().notes.path(a.kind) }));
  return tools;
}

/** Every call from the page needs the key that only the page itself is given. */
function panelTools(host: OfficeHost, parts: readonly Component[]) {
  const all = new Map([...windowPanel(host), ...parts.flatMap(part => [...part.panel(host)])]);
  return new Map([...all].map(([name, { description, schema, run }]): [string, PanelTool] =>
    [name, { description, schema: schema.extend({ panel_key: z.string().optional() }), run: ({ panel_key, ...input }) => {
      if (panel_key !== host.window().db.panelKey) throw new Error("该操作仅限用户在面板中执行，请重新打开面板");
      return run(input);
    } }]));
}

/** Everything a tool can ask of the office, whether it runs in this process or arrives from another one. */
export function officeTools(host: OfficeHost, parts: readonly Component[]) {
  const tools: Map<string, OfficeTool> = new Map([...windowTools(host, () => tools), ...parts.flatMap(part => [...part.tools(host)])]);
  for (const [name, { description, schema, run }] of panelTools(host, parts)) {
    tools.set(name, { description, schema, run: input => run(schema.parse(input)), options: { _meta: { ui: { visibility: ["app"] } } } });
  }
  return tools;
}

/** Runs a call that another process passed on. The names below are not tools, so a model never sees them. */
export async function callOffice(host: OfficeHost, tools: ReadonlyMap<string, OfficeTool>, name: string, input: unknown): Promise<unknown> {
  if (name === "office_panel_key") return host.window().db.panelKey;
  if (name === "office_overview") return tools.get("office_open")!.run({});
  if (name === "office_takeover") {
    return { ...await callOffice(host, tools, "office_overview", {}) as object, taken_over: false, reason: "shared",
      hint: "办公室由独立服务统一管理，这里已经连上，不用换主控" };
  }
  const tool = tools.get(name);
  // Switched off after the conversation that calls it had begun.
  if (!tool) throw new Error("该功能未开启");
  return await tool.run(input);
}

function panelHtml(panelKey: string, path: string) {
  const html = readFileSync(path, "utf8");
  const filled = html.replace(/(<meta name="office-panel-key" content=")"/, `$1${panelKey}"`);
  if (filled === html) throw new Error("面板文件缺少 office-panel-key，请重新构建");
  return filled;
}
/** A process of an older version may still name the page that used to be beside it. */
const pageFile = (appHtml: string) => join(dirname(appHtml), WINDOW_PAGE);

/** The same panel for a browser, which has no MCP host to pass its calls on. */
export function webPanel(host: OfficeHost, parts: () => readonly Component[], appHtml: string): WebPanel {
  return {
    // The wide layout leaves room for what Antigravity draws around the panel; a browser draws nothing.
    html: () => panelHtml(host.window().db.panelKey, pageFile(appHtml)).replace("</head>",
      "<style>.app .shell { --dock: 12px; --inset: auto; --before: max(0px, 50% - var(--wide) / 2 - 16px); --after: var(--before); } .col { margin-right: auto; } @container app (min-width: 760px) { .shell :is(.list, .work) > .scroll { scrollbar-gutter: stable both-edges; } .shell[data-beside] > .work > .scroll { scrollbar-gutter: stable; } } .pool-bar { padding: 0 max(16px, calc(50% - var(--wide) / 2)); } .notice { left: 50vw; }</style></head>"),
    async call(name, input) {
      const tool = panelTools(host, parts()).get(name);
      if (!tool) throw new Error("unknown_method");
      return result(await tool.run(tool.schema.parse(input)));
    },
  };
}

// Clients that load tools on demand show the model this text, but not the tools' own descriptions, before it searches.
const instructions = "这是「办公室」，也叫「会议室」「三家办公室」「三方会议室」：用户查看各模型分工过程的窗口。" +
  "用户说「进办公室」「打开会议室」之类的话，指的就是这里：先调用 office_open，不用再问是哪个办公室。" +
  "这里不派活，也不叫模型：派活照常按你手上的分工 skill 进行，过程会自动出现在窗口里，不要为了展示多做一轮。" +
  "必须由用户决定的事用 office_ask，用户在窗口里选；低风险且可以撤销的事自行决定。" +
  "office_open 返回的 library 是分工 skill 现在能用的型号，own 为 true 的只能由它自己的工具使用，off 为 true 的已被用户关闭，不派活；notes 是所有任务共用的协作要求和用户偏好，开工前先看，用户当前的话优先。" +
  "踩过的坑和用户明确说过的偏好用 office_note 记下。";

/** `parts` are the components in use when the conversation begins; its tools stay the same until it ends. */
export function officeServer(host: OfficeHost, appHtml: string, parts: readonly Component[] = []) {
  const server = new McpServer({ name: "office-mcp", version: "0.1.0" }, { instructions });
  const registered = new Map<string, ReturnType<typeof register>>();
  server.server.oninitialized = () => {
    const client = server.server.getClientVersion();
    if (client) host.connected(client);
    // Claude would embed a new panel in the chat on every call and drop it with the conversation. The page it opens in its
    // browser pane does neither, so there the page is the only way in. Other tools keep their own panel.
    if (/^claude/i.test(client?.name ?? "") && host.servesPage?.()) registered.get("office_open")!.update({ _meta: {} });
  };
  // Asks to open beside the chat. Hosts may ignore it.
  const resourceMeta = { ui: { prefersBorder: false, preferredDisplayMode: "fullscreen", permissions: { clipboardWrite: {} } } };
  // Hosts may show app-only tools to the model anyway. The key reaches the panel's page only, so its calls can be told apart.
  server.registerResource("办公室", APP_URI, { mimeType: RESOURCE_MIME_TYPE, _meta: resourceMeta }, async uri => {
    const key = () => host.window().db.panelKey;
    const text = panelHtml(await (host.call ? host.call("office_panel_key", {}, key) : key()) as string, pageFile(appHtml));
    return { contents: [{ uri: uri.href, mimeType: RESOURCE_MIME_TYPE, text, _meta: resourceMeta }] };
  });
  for (const [name, { description, schema, run, follow, options }] of officeTools(host, parts)) {
    const call = async (input: unknown) => host.call ? host.call(name, input, () => run(input)) : run(input);
    registered.set(name, register(server, name, description, schema, (input, { mcpReq }) => {
      if (!follow) return call(input);
      const token = mcpReq._meta?.progressToken, patient = /^claude/i.test(server.server.getClientVersion()?.name ?? "");
      let progress = 0;
      return follow(call, input as Record<string, unknown>, { patience: patient ? LONG_ASK_SECONDS : ASK_SECONDS, signal: mcpReq.signal,
        alive: async () => { if (token !== undefined) await mcpReq.notify({ method: "notifications/progress", params: { progressToken: token, progress: ++progress } }); } });
    }, options));
  }
  return server;
}
