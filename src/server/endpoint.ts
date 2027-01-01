import { sourceAt } from "./catalog.js";
import type { ListedModel } from "./pick.js";
import { fromDollars, type Usage } from "./prices.js";
import { saidSize } from "./sizes.js";

/** Where a provider is reached. Its service speaks Claude's format. */
export interface Endpoint {
  id: string;
  name: string;
  baseUrl: string;
  /** How the service takes the key, if not as a bearer token. */
  authHeader?: "x-api-key";
}

export const modelIdPattern = /^[a-z0-9][\w./:-]*$/i;
export const isLoopback = (url: URL) => /^(localhost|127(\.\d+){3}|\[::1\])$/i.test(url.hostname);

const MAX_RESPONSE_BYTES = 2_000_000;
const clip = (text: string, limit: number) => text.length > limit ? `${text.slice(0, limit)}…（已截断）` : text;

async function readLimited(response: Response) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  for (let read = await reader?.read(); read && !read.done; read = await reader!.read()) {
    size += read.value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader!.cancel();
      throw new Error("服务返回的内容过大");
    }
    chunks.push(read.value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Never quotes the key. */
export function serviceError(error: unknown, { name }: Pick<Endpoint, "name">, key: string | undefined) {
  const { message, cause } = error as Error & { cause?: { code?: string } };
  const text = /^fetch failed$/.test(message) ? `无法连接 ${name}：${cause?.code ?? message}` : message;
  return key ? text.replaceAll(key, "***") : text;
}

/** One tiny message straight to the service, to see that address, key and model work together. */
export async function probe({ baseUrl, authHeader }: Endpoint, model: string, key: string | undefined): Promise<Usage> {
  const response = await fetch(`${baseUrl.replace(/\/+$/, "")}/v1/messages`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01",
      ...(!key ? {} : authHeader ? { "x-api-key": key } : { authorization: `Bearer ${key}` }) },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "只回复 OK" }], max_tokens: 16 }),
  });
  const body = await readLimited(response);
  if (response.status === 401 || response.status === 403) throw new Error("Key 无效或无权限");
  if (response.status === 402) throw new Error("账户余额不足");
  if (!response.ok) throw new Error(`服务返回 ${response.status}：${clip(body.trim(), 200)}`);
  const { usage } = JSON.parse(body) as { usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number };
    input_tokens?: number; output_tokens?: number } };
  // Some services count in OpenAI's words although they answer in Claude's format.
  if (typeof usage?.prompt_tokens === "number") {
    const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
    return { input: usage.prompt_tokens - cached, cached, output: usage.completion_tokens ?? 0 };
  }
  return { input: usage?.input_tokens ?? 20, cached: 0, output: usage?.output_tokens ?? 16 };
}

type RemoteModel = { id?: unknown; created?: unknown; description?: unknown; pricing?: Record<string, unknown> };

/** Reads a provider's model list. It is free, and the key goes to the provider's own address only. */
export async function remoteModels({ baseUrl, authHeader }: Endpoint, key: string | undefined): Promise<ListedModel[]> {
  const base = baseUrl.replace(/\/+$/, ""), root = base.replace(/\/anthropic$/, "");
  const own = sourceAt(base)?.modelsUrl;
  const urls = own ? [own] : [...new Set([`${base}/v1/models`, `${root}/v1/models`, `${root}/models`])];
  let failure = new Error("未获取到型号列表");
  for (const url of urls) {
    if (new URL(url).origin !== new URL(base).origin) continue;
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(15_000), headers: key
      ? { authorization: `Bearer ${key}`, ...(authHeader ? { "x-api-key": key } : {}) } : {} });
    if (response.status === 401 || response.status === 403) throw new Error("Key 无效或无权限");
    if (!response.ok) { failure = new Error(`服务返回 ${response.status}`); continue; }
    const body = await response.json().catch(() => undefined) as { data?: RemoteModel[] } | undefined;
    if (!Array.isArray(body?.data)) continue;
    return body.data.filter(m => typeof m?.id === "string" && modelIdPattern.test(m.id)).map(m => {
      const price = (name: string) => Number(m.pricing?.[name]) * 1_000_000;
      const known = price("prompt") >= 0 && price("completion") >= 0;
      const limits = saidSize(m);
      return { id: m.id as string, ...(limits ? { limits } : {}), ...(typeof m.created === "number" ? { created: m.created } : {}),
        ...(typeof m.description === "string" && m.description ? { about: m.description.split(/(?<=[.。])\s/)[0].slice(0, 120) } : {}),
        ...(known ? { price: fromDollars(price("prompt"), price("input_cache_read") >= 0 ? price("input_cache_read") : price("prompt"), price("completion")) } : {}) };
    });
  }
  throw failure;
}
