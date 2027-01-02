import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_MODELS, pickModels, type Limits, type ListedModel, type Price } from "./pick.js";
import { sizeOf } from "./sizes.js";
import { costOf, listPrice, unknownPrice, type Usage } from "./prices.js";
import type { Endpoint } from "./endpoint.js";

/** What the office and the program that runs a provider's model both keep to. */

export const DEFAULT_LIMIT = 10;
export interface Provider {
  id: string; name: string; baseUrl: string; authHeader?: "x-api-key";
  /** Set where the service is known to take the format of Codex although it is none of the listed ones. */
  responses?: string;
  /** At most three, as the provider listed them last. */
  listed: ListedModel[];
  /** Those the AIs may choose. */
  on: string[];
  /** Yuan per day. */
  limit: number;
  /** Switched off by the user: it gets no new work. */
  off?: boolean;
  /** When its models were last read. */
  read?: string;
  /** Why the last look at the provider failed. */
  problem?: string;
}

/** Where each provider takes the format Codex speaks, from its own guide for Codex, read on 2027-01-01. */
const responses: Record<string, string> = {
  deepseek: "https://api.deepseek.com", glm: "https://open.bigmodel.cn/api/v1", kimi: "https://api.moonshot.cn/v1", minimax: "https://api.minimax.cn/v1",
  qwen: "https://cn-beijing.maas.qianwenaiapi.com/compatible-mode/v1", siliconflow: "https://api.siliconflow.cn/v1", openrouter: "https://openrouter.ai/api/v1",
};
/** Nothing is known about an address the user typed. */
export const responsesUrl = ({ id, responses: own }: Pick<Provider, "id" | "responses">): string | undefined => own ?? responses[id];

/** The three that come with the office. Everything else may come from a provider. */
export const isBuiltIn = (model: string) => /(^|[/.-])(claude|gpt|chatgpt|gemini|codex)([-_/.\d]|$)|(^|\/)o\d/i.test(model);

/** Services that resell many makers' models: one line of each of these makers. */
const resold: Record<string, readonly RegExp[]> = {
  siliconflow: [/deepseek/i, /(^|\/)glm/i, /(^|\/)kimi/i],
  openrouter: [/^deepseek\//i, /(^|\/)glm/i, /(^|\/)kimi/i],
};

/** The provider's three newest models. Where it has fewer lines than that, earlier versions fill up. */
export function newestModels(source: string, listed: readonly ListedModel[]): ListedModel[] {
  const open = listed.filter(({ id }) => !isBuiltIn(id)), found = pickModels(open, resold[source]);
  for (let rest = open; found.length < MAX_MODELS;) {
    rest = rest.filter(({ id }) => !found.some(model => model.id === id));
    const [next] = pickModels(rest).sort((a, b) => (b.created ?? 0) - (a.created ?? 0));
    if (!next) break;
    // A dated or renamed copy of one that is there already says nothing new.
    if (found.some(({ id }) => next.id.toLowerCase().startsWith(id.toLowerCase()) && /^[-_@](\d{4,}|latest|preview)/i.test(next.id.slice(id.length)))) {
      rest = rest.filter(({ id }) => id !== next.id);
      continue;
    }
    found.push(next);
  }
  return found;
}

export const priceOf = ({ id, listed }: Provider, model: string): Price => listed.find(entry => entry.id === model)?.price ?? listPrice(id, model) ?? unknownPrice;

/** With less room than this an answer is cut off before it says anything, and the money is gone all the same. */
export const LEAST_OUTPUT = 2000;

/** For a model whose size is not known: a provider refuses more than its model takes. */
const unknownSize: Limits = { context: 200_000, output: 32_000 };

/**
 * What a program is told. One answer never gets more room than today's money pays for, since a program may say what it used only when
 * the answer is done; and it leaves most of the context to the conversation, since some models could fill all of it with one answer.
 */
export function limitsOf(provider: Provider, model: string, left = Infinity): Limits {
  const size = sizeOf(provider, model), context = size.context ?? unknownSize.context, most = Math.min(size.output ?? unknownSize.output, Math.floor(context * 0.4));
  return { context, output: Math.min(most, Math.max(0, Math.floor(left * 1_000_000 / priceOf(provider, model).output))) };
}

export const endpointOf = ({ id, name, baseUrl, authHeader }: Provider): Endpoint => ({ id, name, baseUrl, ...(authHeader ? { authHeader } : {}) });

const day = (at = new Date()) => [at.getFullYear(), at.getMonth() + 1, at.getDate()].map(part => String(part).padStart(2, "0")).join("-");

/** The component's own folder: its list, its keys, what was spent, and the copies the models work in. */
export class Supply {
  constructor(readonly folder: string) {
    mkdirSync(folder, { recursive: true });
  }

  private get file() {
    return join(this.folder, "providers.json");
  }

  list(): Provider[] {
    try {
      return (JSON.parse(readFileSync(this.file, "utf8")) as { providers: Provider[] }).providers;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new Error("providers.json 无法读取", { cause: error });
    }
  }

  get(id: string) {
    const found = this.list().find(provider => provider.id === id);
    if (!found) throw new Error("供应商不存在");
    return found;
  }

  save(providers: readonly Provider[]) {
    writeFileSync(`${this.file}.tmp`, `${JSON.stringify({ providers }, null, 2)}\n`, "utf8");
    renameSync(`${this.file}.tmp`, this.file);
  }

  /** Each program adds its own lines, so those that run side by side see what the others have spent. */
  spend(provider: string, run: string, yuan: number) {
    if (yuan) appendFileSync(join(this.folder, `spent-${day()}.jsonl`), `${JSON.stringify({ provider, run, yuan })}\n`, "utf8");
  }

  spent(provider: string) {
    try {
      return readFileSync(join(this.folder, `spent-${day()}.jsonl`), "utf8").split("\n").filter(Boolean)
        .reduce((sum, line) => {
          try {
            const entry = JSON.parse(line) as { provider: string; yuan: number };
            return entry.provider === provider ? sum + entry.yuan : sum;
          } catch {
            // Being written at this moment.
            return sum;
          }
        }, 0);
    } catch {
      return 0;
    }
  }
}

/** Counts what one call costs while it is going on. */
export class Meter {
  private readonly said = new Map<string, Usage>();
  private noted = 0;

  constructor(private readonly supply: Supply, private readonly provider: Provider, private readonly run: string, private readonly price: Price) {}

  get total() {
    return this.noted;
  }

  private note(total: number) {
    this.supply.spend(this.provider.id, this.run, total - this.noted);
    this.noted = total;
  }

  /** One message of the model may be reported several times while it grows. */
  message(id: string, usage: Usage) {
    this.said.set(id, usage);
    this.note([...this.said.values()].reduce((sum, usage) => sum + costOf(this.price, usage), 0));
  }

  /** What the program says in the end counts, unless it says less than was seen. */
  close(usage: Usage | undefined) {
    if (usage) this.note(Math.max(this.noted, costOf(this.price, usage)));
  }

  get over() {
    return this.supply.spent(this.provider.id) >= this.provider.limit;
  }
}
