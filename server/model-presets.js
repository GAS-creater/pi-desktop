/**
 * 模型供应商预设表（N-01 / N-02 共用）
 * 字段：id / label / brand / baseUrl / builtin / defaultModels / balance / balanceUnsupported
 * provider id 与 pi 内置命名保持一致；未知 provider 回退用 provider id 当品牌名。
 */

export const PROVIDER_PRESETS = [
  {
    id: "deepseek", label: "DeepSeek", brand: "DeepSeek", brandLabel: "DeepSeek",
    baseUrl: "https://api.deepseek.com", builtin: true,
    defaultModels: ["deepseek-chat", "deepseek-reasoner"],
    balance: { type: "deepseek", baseUrl: "https://api.deepseek.com" },
  },
  {
    id: "moonshotai", label: "Moonshot AI（Kimi 国际）", brand: "Kimi", brandLabel: "Kimi",
    baseUrl: "https://api.moonshot.ai/v1", builtin: true,
    defaultModels: ["kimi-k2-0711-preview", "kimi-k2-turbo-preview"],
    balance: {
      type: "json", name: "Kimi", url: "https://api.moonshot.ai/v1/users/me/balance",
      amountPath: "data.available_balance", currencyPath: "", scale: 1, unit: "元", label: "余额",
    },
  },
  {
    id: "moonshotai-cn", label: "Moonshot AI（Kimi 中国）", brand: "Kimi", brandLabel: "Kimi",
    baseUrl: "https://api.moonshot.cn/v1", builtin: true,
    defaultModels: ["kimi-k2-0711-preview", "kimi-k2-turbo-preview"],
    balance: {
      type: "json", name: "Kimi", url: "https://api.moonshot.cn/v1/users/me/balance",
      amountPath: "data.available_balance", currencyPath: "", scale: 1, unit: "元", label: "余额",
    },
  },
  {
    id: "kimi-coding", label: "Kimi For Coding", brand: "Kimi", brandLabel: "Kimi",
    baseUrl: "https://api.kimi.com/coding/v1", builtin: true,
    defaultModels: ["kimi-for-coding"], balance: null, balanceUnsupported: true,
  },
  {
    id: "minimax", label: "MiniMax（国际）", brand: "MiniMax", brandLabel: "MiniMax",
    baseUrl: "https://api.minimax.io/v1", builtin: true, defaultModels: ["MiniMax-M1"],
  },
  {
    id: "minimax-cn", label: "MiniMax（中国）", brand: "MiniMax", brandLabel: "MiniMax",
    baseUrl: "https://api.minimaxi.com/v1", builtin: true, defaultModels: ["MiniMax-M1"],
  },
  {
    id: "zai", label: "智谱 ZAI（国际）", brand: "ZAI", brandLabel: "智谱 ZAI",
    baseUrl: "https://api.z.ai/api/paas/v4", builtin: true, defaultModels: ["glm-4.5"],
  },
  {
    id: "zai-coding-cn", label: "智谱 ZAI（中国 Coding）", brand: "ZAI", brandLabel: "智谱 ZAI",
    baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4", builtin: true, defaultModels: ["glm-4.5-code"],
  },
  {
    id: "openai", label: "OpenAI", brand: "OpenAI", brandLabel: "OpenAI",
    baseUrl: "https://api.openai.com/v1", builtin: true, defaultModels: ["gpt-4.1", "o3-mini"],
  },
  {
    id: "anthropic", label: "Anthropic（Claude）", brand: "Anthropic", brandLabel: "Anthropic",
    baseUrl: "https://api.anthropic.com/v1", builtin: true, defaultModels: ["claude-sonnet-4-20250514"],
  },
  {
    id: "gemini", label: "Google Gemini", brand: "Gemini", brandLabel: "Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta", builtin: true,
    defaultModels: ["gemini-2.5-pro"],
  },
  {
    id: "xai", label: "xAI（Grok）", brand: "xAI", brandLabel: "xAI",
    baseUrl: "https://api.x.ai/v1", builtin: true, defaultModels: ["grok-3"],
  },
  {
    id: "groq", label: "Groq", brand: "Groq", brandLabel: "Groq",
    baseUrl: "https://api.groq.com/openai/v1", builtin: true, defaultModels: ["llama-3.3-70b-versatile"],
  },
  {
    id: "openrouter", label: "OpenRouter", brand: "OpenRouter", brandLabel: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1", builtin: true, defaultModels: ["openai/gpt-4o"],
  },
  {
    id: "qwen", label: "阿里云百炼 Qwen", brand: "Qwen", brandLabel: "通义千问 Qwen",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", builtin: true,
    defaultModels: ["qwen-max"],
  },
];

const PRESET_BY_ID = new Map(PROVIDER_PRESETS.map((p) => [p.id, p]));

export function providerPreset(id) {
  return PRESET_BY_ID.get(String(id || "")) || null;
}

const BRAND_EXTRA = [
  [/^moonshotai(-cn)?$|^kimi-coding$/i, "Kimi", "Kimi"],
  [/^minimax(-cn)?$/i, "MiniMax", "MiniMax"],
  [/^zai(-coding-cn)?$/i, "ZAI", "智谱 ZAI"],
  [/^qwen/i, "Qwen", "通义千问 Qwen"],
  [/^deepseek/i, "DeepSeek", "DeepSeek"],
  [/^openai/i, "OpenAI", "OpenAI"],
  [/^anthropic/i, "Anthropic", "Anthropic"],
  [/^gemini/i, "Gemini", "Gemini"],
  [/^xai/i, "xAI", "xAI"],
  [/^groq/i, "Groq", "Groq"],
  [/^openrouter/i, "OpenRouter", "OpenRouter"],
];

/** provider id → 品牌 id（用于分组/过滤；未知回退 provider id） */
export function brandOf(provider) {
  const pid = String(provider || "").trim();
  if (!pid) return "";
  const p = PRESET_BY_ID.get(pid);
  if (p) return p.brand;
  for (const [re, brand] of BRAND_EXTRA) if (re.test(pid)) return brand;
  return pid;
}

/** 品牌显示名（不暴露 moonshotai-cn 这类内部 id） */
export function brandLabelOf(providerOrBrand) {
  const raw = String(providerOrBrand || "").trim();
  if (!raw) return "";
  const p = PRESET_BY_ID.get(raw);
  if (p) return p.brandLabel || p.brand || p.id;
  for (const [re, _brand, label] of BRAND_EXTRA) if (re.test(raw)) return label;
  return raw;
}

export function brandList() {
  const seen = new Map();
  for (const p of PROVIDER_PRESETS) {
    if (!seen.has(p.brand)) seen.set(p.brand, p.brandLabel || p.brand);
  }
  return [...seen.entries()].map(([id, label]) => ({ id, label }));
}
