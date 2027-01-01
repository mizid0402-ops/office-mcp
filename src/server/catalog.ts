/**
 * The providers that can be added by name. Service addresses come from each provider's own Claude Code guide,
 * read on 2026-12-31; the idea of presets follows CC Switch (https://github.com/farion1231/cc-switch, MIT).
 */
export interface Source {
  id: string;
  name: string;
  baseUrl: string;
  authHeader?: "x-api-key";
  /** Where the provider lists its models, if not next to baseUrl. */
  modelsUrl?: string;
  /** Where the user gets a key. */
  keyUrl: string;
}

export const sources: readonly Source[] = [
  { id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com/anthropic",
    modelsUrl: "https://api.deepseek.com/models", keyUrl: "https://platform.deepseek.com/api_keys" },
  { id: "glm", name: "智谱 GLM", baseUrl: "https://open.bigmodel.cn/api/anthropic",
    modelsUrl: "https://open.bigmodel.cn/api/paas/v4/models", keyUrl: "https://bigmodel.cn/usercenter/proj-mgmt/apikeys" },
  { id: "kimi", name: "Kimi", baseUrl: "https://api.moonshot.cn/anthropic",
    modelsUrl: "https://api.moonshot.cn/v1/models", keyUrl: "https://platform.kimi.com/console/api-keys" },
  { id: "minimax", name: "MiniMax", baseUrl: "https://api.minimax.cn/anthropic",
    modelsUrl: "https://api.minimax.cn/v1/models", keyUrl: "https://platform.minimax.cn/user-center/basic-information/interface-key" },
  { id: "qwen", name: "千问", baseUrl: "https://cn-beijing.maas.qianwenaiapi.com/apps/anthropic",
    modelsUrl: "https://cn-beijing.maas.qianwenaiapi.com/compatible-mode/v1/models", keyUrl: "https://platform.qianwenai.com/home/api-keys" },
  { id: "siliconflow", name: "硅基流动", baseUrl: "https://api.siliconflow.cn", authHeader: "x-api-key",
    modelsUrl: "https://api.siliconflow.cn/v1/models",
    keyUrl: "https://cloud.siliconflow.cn/account/ak" },
  { id: "openrouter", name: "OpenRouter", baseUrl: "https://openrouter.ai/api",
    modelsUrl: "https://openrouter.ai/api/v1/models",
    keyUrl: "https://openrouter.ai/keys" },
];

/** The one at this address, also when it was imported or typed by hand. */
export const sourceAt = (baseUrl: string) => sources.find(source => new URL(source.baseUrl).host === new URL(baseUrl).host);

/** Plans whose own rules exclude being called by another program. */
export function planWarning(baseUrl: string): string | undefined {
  const { hostname, pathname } = new URL(baseUrl);
  if (/(^|\.)kimi\.(com|ai)$/.test(hostname) && pathname.startsWith("/coding")) return "会员 Key 不支持自动调用";
  if (/^coding(-intl)?\.dashscope\.aliyuncs\.com$/.test(hostname) || /^token-plan\./.test(hostname) && /\.(aliyuncs|qianwenaiapi)\.com$/.test(hostname)) {
    return "套餐 Key 不支持自动调用";
  }
}
