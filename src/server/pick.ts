/** A model as its provider lists it. */
export interface ListedModel {
  id: string;
  /** Unix seconds. */
  created?: number;
  about?: string;
  /** Yuan per million tokens. */
  price?: Price;
  /** Tokens, as far as they are known. */
  limits?: Partial<Limits>;
}

/** What fits into one conversation, and what one answer may take, thinking included. */
export interface Limits { context: number; output: number }

export interface Price { input: number; cached: number; output: number }

export const MAX_MODELS = 3;

// Not for talking: other kinds of output, raw weights, and faster-but-dearer copies of a model that is listed anyway.
const otherKinds = /embed|rerank|image|tts|asr|speech|audio|video|ocr|whisper|wanx?\d|moderation|guard|translat|(^|[-/])mt([-.]|$)|realtime|omni|(^|[-/])live|cogview|voice|charglm|emohaa|research|search|(^|[-.\d])vl?([-.]|$)|vision|math|-base$|highspeed|airx|flashx|internal|\d+b([-:]|$)/i;
const snapshot = /[-_@](\d{8}|\d{6}|\d{4}(-\d{2}-\d{2})?|latest|preview|exp|beta)$/i;

function describe(id: string) {
  const plain = id.toLowerCase().replace(snapshot, "");
  const match = /(\d+(?:\.\d+)*)/.exec(plain.slice(plain.lastIndexOf("/") + 1));
  // A name without a number always stands for the newest model of its line.
  return { family: plain.replace(match?.[1] ?? "", "").replace(/[-_.]{2,}/g, "-"), dated: plain !== id.toLowerCase(),
    version: match ? match[1].split(".").map(Number) : [Infinity] };
}

function newer(a: number[], b: number[]) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const gap = (a[i] ?? 0) - (b[i] ?? 0);
    if (gap) return gap;
  }
  return 0;
}

const strength = (id: string) => /flash|mini|lite|air|haiku|turbo|nano|small|fast/i.test(id) ? 0 : /plus|sonnet/i.test(id) ? 1 : 2;

/** The strongest first, since that is the one used when nobody says which. */
const strongestFirst = (a: ListedModel, b: ListedModel) =>
  strength(b.id) - strength(a.id) || (b.price?.output ?? 0) - (a.price?.output ?? 0);

/**
 * At most three models of one provider: of each line only the newest version, then the newest lines. Lines a whole version
 * behind the newest are left out. `wanted` names the lines to follow where a service resells hundreds of models.
 */
export function pickModels(models: readonly ListedModel[], wanted?: readonly RegExp[]): ListedModel[] {
  const lines = new Map<string, ListedModel & ReturnType<typeof describe>>();
  for (const model of models) {
    if (otherKinds.test(model.id)) continue;
    const entry = { ...model, ...describe(model.id) }, best = lines.get(entry.family);
    const gap = best ? newer(entry.version, best.version) : 1;
    if (gap > 0 || (gap === 0 && best!.dated && !entry.dated)) lines.set(entry.family, entry);
  }
  let found = [...lines.values()].sort((a, b) => (b.created ?? 0) - (a.created ?? 0) || newer(b.version, a.version));
  if (wanted) {
    found = wanted.map(pattern => found.filter(model => pattern.test(model.id)).sort((a, b) => newer(b.version, a.version))[0]).filter(Boolean);
  } else {
    const newest = Math.max(...found.map(model => model.version[0]).filter(Number.isFinite), 0);
    found = found.filter(model => model.version[0] >= newest - 0.5 || !Number.isFinite(model.version[0]));
  }
  return [...new Map(found.map(model => [model.id, model])).values()].slice(0, MAX_MODELS)
    .map(({ id, created, about, price, limits }) => ({ id, ...(created ? { created } : {}), ...(about ? { about } : {}), ...(price ? { price } : {}), ...(limits ? { limits } : {}) }))
    .sort(strongestFirst);
}
