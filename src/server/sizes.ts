import type { Limits, ListedModel } from "./pick.js";

/** A public list of models and their sizes, the one OpenCode uses. Nothing is sent to it. */
const DIRECTORY = "https://models.dev/api.json";
/** What the directory calls the providers the office offers. Any other is found by its address. */
const names: Record<string, string> = { deepseek: "deepseek", glm: "zhipuai", kimi: "moonshotai-cn", minimax: "minimax-cn", qwen: "alibaba-cn", siliconflow: "siliconflow-cn", openrouter: "openrouter" };

/** From the makers' own pages, read on 2027-01-01, for when the directory cannot be reached. */
const known: Record<string, readonly [RegExp, Limits][]> = {
  deepseek: [[/^deepseek-(flash|v4)/, { context: 1_000_000, output: 384_000 }]],
  glm: [[/^glm-5\.[34]$/, { context: 1_000_000, output: 128_000 }]],
  kimi: [[/^kimi-k3/, { context: 1_048_576, output: 1_048_576 }]],
  minimax: [[/^minimax-m4/i, { context: 1_000_000, output: 256_000 }], [/^minimax-m3/i, { context: 1_000_000, output: 512_000 }]],
  qwen: [[/^qwen(4-max|3\.[78]-max|3\.8-flash)/, { context: 1_000_000, output: 131_072 }], [/^qwen3\.6-flash/, { context: 1_000_000, output: 64_000 }]],
};

const count = (...values: unknown[]) => values.map(Number).find(value => Number.isInteger(value) && value > 0);
/** Only what is known counts; half of it is still worth having. */
const sized = (context: number | undefined, output: number | undefined): Partial<Limits> | undefined =>
  context || output ? { ...(context ? { context } : {}), ...(output ? { output } : {}) } : undefined;

/** What a provider says about a model in its own list, under the names in use. */
export function saidSize(model: Record<string, any>): Partial<Limits> | undefined {
  return sized(count(model.context_length, model.context_window, model.max_context_length, model.max_model_len, model.top_provider?.context_length),
    count(model.max_output_tokens, model.max_completion_tokens, model.max_output_length, model.top_provider?.max_completion_tokens));
}

interface Directory { [id: string]: { api?: string; models?: Record<string, { limit?: { context?: unknown; output?: unknown } }> } }

export function directorySize(directory: Directory, provider: { id: string; baseUrl: string }, model: string) {
  const host = new URL(provider.baseUrl).host, own = names[provider.id];
  const places = own ? [directory[own]] : Object.values(directory).filter(({ api }) => api && URL.canParse(api) && new URL(api).host === host);
  for (const place of places) {
    const found = Object.entries(place?.models ?? {}).find(([id]) => id.toLowerCase() === model.toLowerCase())?.[1].limit;
    const size = found && sized(count(found.context), count(found.output));
    if (size) return size;
  }
}

/** Adds the sizes: what the provider says first, then the directory. Goes on without it if it cannot be reached. */
export async function withSizes(provider: { id: string; baseUrl: string }, models: readonly ListedModel[]): Promise<ListedModel[]> {
  if (models.every(({ limits }) => limits?.context && limits.output)) return [...models];
  const directory = await fetch(DIRECTORY, { signal: AbortSignal.timeout(10_000) }).then(response => response.ok ? response.json() as Promise<Directory> : {}).catch(() => ({} as Directory));
  return models.map(model => {
    const limits = { ...directorySize(directory, provider, model.id), ...model.limits };
    return Object.keys(limits).length ? { ...model, limits } : model;
  });
}

/** What is known of a model's size. What is missing is not known. */
export const sizeOf = (provider: { id: string; listed: readonly ListedModel[] }, model: string): Partial<Limits> =>
  ({ ...known[provider.id]?.find(([pattern]) => pattern.test(model))?.[1], ...provider.listed.find(({ id }) => id === model)?.limits });
