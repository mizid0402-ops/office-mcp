import type { RunView, WorkItem } from "./work.js";

/** How a task reads, for the page and for the report alike. */

export const scenes: Record<string, string> = { plan: "出方案", "cross-check": "复核", "code-review": "复审", "cold-read": "通读",
  "ui-review": "界面审查", implement: "编写", search: "检索", handoff: "接手开工" };
const hosts: [RegExp, string][] = [[/^claude/i, "Claude Code"], [/^codex/i, "Codex"], [/^(gemini|antigravity)/i, "Antigravity"]];
const makers: Record<string, string> = { claude: "Claude", codex: "GPT", gpt: "GPT", gemini: "Gemini" };

type Named = { provider: string; model: string };
export const sceneName = (scene: string | null) => scene === "conference" ? "会议入席" : scene ? scenes[scene] ?? scene : "";
export const hostName = (host: string | null) => host ? hosts.find(([name]) => name.test(host))?.[1] ?? host : "主控";
export const makerName = (run: Named) => makers[run.provider.toLowerCase()] ?? (run.provider || run.model);

const spelled: Record<string, string> = { glm: "GLM", deepseek: "DeepSeek", minimax: "MiniMax" };

/** "gpt-6.3-astra" reads "Astra", "claude-opus-5-6" reads "Opus 5.6". */
export function modelName({ provider, model }: Named) {
  // Other makers' names are kept as they are, apart from capitals.
  if (!makers[provider.toLowerCase()] && provider !== model) return model.slice(model.lastIndexOf("/") + 1).split("-")
    .map(part => spelled[part.toLowerCase()] ?? part.replace(/^[a-z]/, first => first.toUpperCase())).join("-");
  const parts = model.replace(/^(claude|gpt|gemini)-/i, "").split("-").filter(part => part && !/^(preview|latest)$/i.test(part));
  const words = parts.filter(part => /^[a-z]/i.test(part)).map(part => part[0].toUpperCase() + part.slice(1)), numbers = parts.filter(part => /^\d/.test(part));
  return makerName({ provider, model }) === "GPT" ? words.join(" ") || numbers.join(".") : [...words, numbers.join(".")].join(" ").trim();
}

/** "GPT · Astra" */
export function label(run: Named) {
  const name = makerName(run), rest = modelName(run);
  return rest && rest.toLowerCase() !== name.toLowerCase() ? `${name} · ${rest}` : name;
}

export const spent = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s} 秒` : s < 3600 ? `${Math.floor(s / 60)} 分 ${s % 60} 秒` : `${Math.floor(s / 3600)} 小时 ${Math.floor(s % 3600 / 60)} 分`;
};

/** One step of the work: models asked for the same thing at the same time. Messages sent after the next step began stand on their own. */
export interface Step { key: string; kind: "round" | "after" | "result"; at: number; number: number; runs: RunView[]; items: WorkItem[]; /** Set where a component gave the step its name. */ title?: string }

export function steps({ runs, items }: { runs: readonly RunView[]; items: readonly WorkItem[] }): Step[] {
  const found: Step[] = [], rounds: Step[] = [], ends = (run: RunView) => run.ended ? Date.parse(run.ended) : Infinity;
  // Whoever only joined the conference was never handed a task, so there is no round to show.
  for (const run of runs.filter(run => !run.joined).sort((a, b) => Date.parse(a.started) - Date.parse(b.started))) {
    const last = rounds.at(-1), at = Date.parse(run.started);
    if (last && last.runs[0].scene === run.scene && at < Math.min(...last.runs.map(ends))) last.runs.push(run);
    else rounds.push({ key: `round-${run.id}`, kind: "round", at, number: rounds.length + 1, runs: [run], items: [] });
  }
  found.push(...rounds);
  let result: Step | undefined;
  for (const item of items) {
    if (item.kind === "result") {
      found.push(result = { key: "result", kind: "result", at: Date.parse(item.at), number: 0, runs: [], items: [item] });
      continue;
    }
    // An answer stays with its question, however much later it came.
    const asked = item.kind === "reply" && found.find(step => step.items.some(other => `${other.id}-reply` === item.id));
    if (asked) {
      asked.items.push(item);
      continue;
    }
    const own = rounds.findIndex(round => round.runs.some(run => run.id === item.run)), at = Date.parse(item.at);
    const part = item.kind === "user" ? item.aside?.part : undefined;
    const late = !!part || (item.kind === "user" || item.kind === "reply") && (own < rounds.length - 1 && at > rounds[own + 1].at || !!result);
    if (!late) {
      rounds[own].items.push(item);
      continue;
    }
    const before = found.filter(step => step.kind !== "after" && step.at <= at).sort((a, b) => a.at - b.at).at(-1)!, key = `${part ?? "after"}-${before.key}`;
    // One message to several models stays together, whatever was written in between, and so does a discussion that goes on by itself.
    const whole = (item: WorkItem) => item.kind === "user" ? item.aside?.meeting ?? item.aside?.group : undefined, group = whole(item);
    let step = found.find(step => group && step.items.some(other => whole(other) === group)) ?? found.find(step => step.key === key);
    if (!step) found.push(step = { key, kind: "after", at: Math.max(at, before.at + 1), number: 0, runs: [], items: [], ...(part ? { title: part } : {}) });
    step.items.push(item);
  }
  return found.sort((a, b) => a.at - b.at);
}

export function stepTitle(step: Step) {
  return step.title ?? (step.kind === "round" ? sceneName(step.runs[0].scene) || "派活" : step.kind === "result" ? "结论" : "追问");
}

const settled = (item: WorkItem) => item.kind !== "user" || item.state === "failed" || item.state === "sent";

export function stepNote(step: Step) {
  if (step.title) return step.items.every(settled) ? `${new Set(step.items.map(item => item.kind === "user" ? item.run : "").filter(Boolean)).size} 个模型` : "进行中";
  if (step.kind !== "round") return "";
  const from = Math.min(...step.runs.map(run => Date.parse(run.started)));
  return `${step.runs.length > 1 ? `${step.runs.length} 个模型 · ` : ""}${step.runs.every(run => run.ended)
    ? spent(Math.max(...step.runs.map(run => Date.parse(run.ended!))) - from) : "进行中"}`;
}

/**
 * The same words sent to several models are shown once; otherwise each model's task stands right above its answer.
 * `again` marks a message whose words already stand right above.
 */
export function arranged(step: Step): { item: WorkItem; to?: RunView[]; again?: boolean }[] {
  if (step.title) {
    let said: string | undefined;
    return step.items.map(item => {
      if (item.kind !== "user" || !item.aside) return { item };
      const again = said === item.aside.group;
      said = item.aside.group;
      return { item, again };
    });
  }
  const tasks = step.items.filter(item => item.kind === "task");
  if (tasks.length < 2) return step.items.map(item => ({ item }));
  const same = tasks.every(task => task.text === tasks[0].text);
  return [...same ? [{ item: tasks[0], to: step.runs }] : [],
    ...step.runs.flatMap(run => step.items.filter(item => item.kind !== "result" && item.run === run.id && !(same && item.kind === "task"))).map(item => ({ item }))];
}

/** What the office asks of the models between two rounds goes by its first line; the rest is meant for them alone. */
export const guideTitle = ({ text }: { text: string }) => text.split("\n", 1)[0];

/** The step already carries that heading. */
export const resultText = (text: string) => text.replace(/^#{1,6}\s*结论\s*\n/, "");

/** Text as it is compared: without the marks of Markdown and without spaces, which the page shows differently. */
export const bare = (text: string) => text.replace(/[\s*`#>_~|]/g, "");

/** Where in a task a quote comes from. Only an exact quote counts. */
export function locate(talk: { runs: readonly RunView[]; items: readonly WorkItem[]; host: string | null }, quote: string) {
  const wanted = bare(quote);
  if (!wanted) return undefined;
  for (const step of steps(talk)) {
    const item = arranged(step).map(({ item }) => item).find(item => "text" in item && bare(item.text).includes(wanted));
    if (!item) continue;
    const run = talk.runs.find(run => item.kind !== "result" && run.id === item.run);
    const from = item.kind === "task" ? `${hostName(talk.host)} 的任务` : item.kind === "user" ? item.from === "office" ? guideTitle(item) : "您的消息" : run && label(run);
    return { item: item.id, from: [from, step.number ? `第 ${step.number} 轮` : "", stepTitle(step)].filter(Boolean).join(" · ") };
  }
  return undefined;
}
