/**
 * 模型供应商预设表（v1.4.6：品牌 → 多凭据槽 → 模型）
 *
 * 每条记录 = 一个凭据槽（槽位 id 即 pi provider id，对应 auth.json 的键）。
 * 字段最小集：
 *   id / label / brand / brandLabel / baseUrl / api / builtin / needsModels / defaultModels
 * 可选：shortLabel（模型来源小标签）、keyHint（粘贴 Key 时预选推荐）、balance / balanceUnsupported
 * provider id 与 pi 内置命名保持一致；未知 provider 回退用 provider id 当品牌名。
 */

export const PROVIDER_PRESETS = [
  {
    id: "deepseek", label: "DeepSeek", shortLabel: "DeepSeek", brand: "DeepSeek", brandLabel: "DeepSeek",
    baseUrl: "https://api.deepseek.com", api: "openai-completions", builtin: true,
    defaultModels: ["deepseek-flash", "deepseek-v4-pro"],
    balance: { type: "deepseek", baseUrl: "https://api.deepseek.com" },
  },
  {
    id: "moonshotai", label: "Moonshot AI（Kimi 国际）", shortLabel: "Kimi 国际", brand: "Kimi", brandLabel: "Kimi",
    baseUrl: "https://api.moonshot.ai/v1", api: "openai-completions", builtin: true,
    defaultModels: ["kimi-k2.6", "kimi-k3"],
    balance: {
      type: "json", name: "Kimi", url: "https://api.moonshot.ai/v1/users/me/balance",
      amountPath: "data.available_balance", currencyPath: "", scale: 1, unit: "元", label: "余额",
    },
  },
  {
    id: "moonshotai-cn", label: "Moonshot AI（Kimi 中国）", shortLabel: "Kimi 中国", brand: "Kimi", brandLabel: "Kimi",
    baseUrl: "https://api.moonshot.cn/v1", api: "openai-completions", builtin: true,
    defaultModels: ["kimi-k2.6", "kimi-k3"],
    balance: {
      type: "json", name: "Kimi", url: "https://api.moonshot.cn/v1/users/me/balance",
      amountPath: "data.available_balance", currencyPath: "", scale: 1, unit: "元", label: "余额",
    },
  },
  {
    id: "kimi-coding", label: "Kimi For Coding", shortLabel: "Kimi Coding", brand: "Kimi", brandLabel: "Kimi",
    baseUrl: "https://api.kimi.com/coding/v1", api: "openai-completions", builtin: true,
    defaultModels: ["k3", "k3-256k"], balance: null, balanceUnsupported: true,
  },
  {
    id: "minimax", label: "MiniMax（国际）", shortLabel: "MiniMax 国际", brand: "MiniMax", brandLabel: "MiniMax",
    baseUrl: "https://api.minimax.io/anthropic", api: "anthropic-messages", builtin: true,
    defaultModels: ["MiniMax-M3", "MiniMax-M2.7"],
  },
  {
    id: "minimax-cn", label: "MiniMax（中国）", shortLabel: "MiniMax 中国", brand: "MiniMax", brandLabel: "MiniMax",
    baseUrl: "https://api.minimaxi.com/anthropic", api: "anthropic-messages", builtin: true,
    defaultModels: ["MiniMax-M3", "MiniMax-M2.7"],
  },
  {
    id: "zai", label: "智谱 Z.AI（国际）", shortLabel: "Z.AI", brand: "ZAI", brandLabel: "智谱 ZAI",
    baseUrl: "https://api.z.ai/api/coding/paas/v4", api: "openai-completions", builtin: true,
    defaultModels: ["glm-5.4", "glm-5.3"],
  },
  {
    id: "zai-coding-cn", label: "智谱 Z.AI（中国 Coding）", shortLabel: "Z.AI Coding", brand: "ZAI", brandLabel: "智谱 ZAI",
    baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4", api: "openai-completions", builtin: true,
    defaultModels: ["glm-5.4", "glm-5.3"],
  },
  {
    id: "xiaomi", label: "Xiaomi（标准）", shortLabel: "Xiaomi", brand: "Xiaomi", brandLabel: "小米 MiMo",
    baseUrl: "https://api.xiaomimimo.com/v1", api: "openai-completions", builtin: true,
    defaultModels: ["mimo-v2.6-pro", "mimo-v2.6-flash"],
  },
  {
    id: "xiaomi-token-plan-cn", label: "Xiaomi Token Plan（中国）", shortLabel: "Xiaomi TP 中国", brand: "Xiaomi", brandLabel: "小米 MiMo",
    baseUrl: "https://token-plan-cn.xiaomimimo.com/v1", api: "openai-completions", builtin: true,
    defaultModels: ["mimo-v2.6-pro", "mimo-v2.6-flash"],
  },
  {
    id: "xiaomi-token-plan-ams", label: "Xiaomi Token Plan（AMS）", shortLabel: "Xiaomi TP AMS", brand: "Xiaomi", brandLabel: "小米 MiMo",
    baseUrl: "https://token-plan-ams.xiaomimimo.com/v1", api: "openai-completions", builtin: true,
    defaultModels: ["mimo-v2.6-pro", "mimo-v2.6-flash"],
  },
  {
    id: "xiaomi-token-plan-sgp", label: "Xiaomi Token Plan（SGP）", shortLabel: "Xiaomi TP SGP", brand: "Xiaomi", brandLabel: "小米 MiMo",
    baseUrl: "https://token-plan-sgp.xiaomimimo.com/v1", api: "openai-completions", builtin: true,
    defaultModels: ["mimo-v2.6-pro", "mimo-v2.6-flash"],
  },
  {
    id: "openai", label: "OpenAI", shortLabel: "OpenAI", brand: "OpenAI", brandLabel: "OpenAI",
    baseUrl: "https://api.openai.com/v1", api: "openai-responses", builtin: true,
    defaultModels: ["gpt-4.1", "gpt-4.1-mini"],
  },
  {
    id: "anthropic", label: "Anthropic（Claude）", shortLabel: "Anthropic", brand: "Anthropic", brandLabel: "Anthropic",
    baseUrl: "https://api.anthropic.com", api: "anthropic-messages", builtin: true,
    defaultModels: ["claude-sonnet-4-20250514"],
  },
  {
    // pi 内置目录里的 Google 供应商 id 是 google（不是 gemini），Key 必须写这个键才会生效
    id: "google", label: "Google Gemini", shortLabel: "Gemini", brand: "Gemini", brandLabel: "Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta", api: "google-generative-ai", builtin: true,
    defaultModels: ["gemini-2.5-pro"],
  },
  {
    id: "xai", label: "xAI（Grok）", shortLabel: "xAI", brand: "xAI", brandLabel: "xAI",
    baseUrl: "https://api.x.ai/v1", api: "openai-responses", builtin: true,
    defaultModels: ["grok-4.5"],
  },
  {
    id: "groq", label: "Groq", shortLabel: "Groq", brand: "Groq", brandLabel: "Groq",
    baseUrl: "https://api.groq.com/openai/v1", api: "openai-completions", builtin: true,
    defaultModels: ["openai/gpt-oss-120b"],
  },
  {
    id: "openrouter", label: "OpenRouter", shortLabel: "OpenRouter", brand: "OpenRouter", brandLabel: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1", api: "openai-completions", builtin: true,
    defaultModels: ["openai/gpt-4o"],
  },
  {
    // pi 内置目录没有 qwen 供应商，只写 auth.json 不会有任何模型；
    // 需要同时写 models.json（needsModels: true）才能直接用。
    id: "qwen", label: "阿里云百炼 Qwen", shortLabel: "百炼", brand: "Qwen", brandLabel: "通义千问 Qwen",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", api: "openai-completions", builtin: true,
    needsModels: true,
    defaultModels: ["qwen3.8-flash", "qwen3.8-max", "qwen3-coder-flash"],
  },
  {
    id: "qwen-token-plan-individual-cn", label: "Token Plan 个人中国版", shortLabel: "Token Plan 个人中国版", brand: "Qwen", brandLabel: "通义千问 Qwen",
    baseUrl: "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1", api: "openai-completions", builtin: true,
    defaultModels: ["qwen3.8-max", "qwen3.8-flash"], keyHint: "sk-sp-",
  },
  {
    id: "qwen-token-plan-individual", label: "Token Plan 个人国际版", shortLabel: "Token Plan 个人国际版", brand: "Qwen", brandLabel: "通义千问 Qwen",
    baseUrl: "https://token-plan.maas.qwencloudapi.com/compatible-mode/v1", api: "openai-completions", builtin: true,
    defaultModels: ["qwen3.8-max", "qwen3.8-flash"], keyHint: "sk-sp-",
  },
  {
    id: "qwen-token-plan-cn", label: "Token Plan 团队中国版", shortLabel: "Token Plan 团队中国版", brand: "Qwen", brandLabel: "通义千问 Qwen",
    baseUrl: "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1", api: "openai-completions", builtin: true,
    defaultModels: ["qwen3.8-max", "qwen3.8-flash"], keyHint: "sk-sp-",
  },
  {
    id: "qwen-token-plan", label: "Token Plan 团队国际版", shortLabel: "Token Plan 团队国际版", brand: "Qwen", brandLabel: "通义千问 Qwen",
    baseUrl: "https://token-plan.maas.qwencloudapi.com/compatible-mode/v1", api: "openai-completions", builtin: true,
    defaultModels: ["qwen3.8-max", "qwen3.8-flash"], keyHint: "sk-sp-",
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
  [/^xiaomi/i, "Xiaomi", "小米 MiMo"],
  [/^qwen/i, "Qwen", "通义千问 Qwen"],
  [/^deepseek/i, "DeepSeek", "DeepSeek"],
  [/^openai/i, "OpenAI", "OpenAI"],
  [/^anthropic/i, "Anthropic", "Anthropic"],
  [/^(google|gemini)/i, "Gemini", "Gemini"],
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

/** 品牌列表（按预设表首次出现顺序，只含后端这一份映射） */
export function brandList() {
  const seen = new Map();
  for (const p of PROVIDER_PRESETS) {
    if (!seen.has(p.brand)) seen.set(p.brand, p.brandLabel || p.brand);
  }
  return [...seen.entries()].map(([id, label]) => ({ id, label }));
}

/** 某品牌下的所有预设槽位 */
export function slotsOfBrand(brand) {
  return PROVIDER_PRESETS.filter((p) => p.brand === brand);
}

/** 品牌英文显示名（桌宠余额等只用英文品牌名，如 通义千问 Qwen → Qwen） */
export function brandEnglishName(providerOrBrand) {
  const raw = String(providerOrBrand || "").trim();
  if (!raw) return "";
  const p = PRESET_BY_ID.get(raw);
  if (p && p.brand) return p.brand;
  for (const item of PROVIDER_PRESETS) {
    if (item.brand === raw) return item.brand;
    if (item.brandLabel === raw) return item.brand;
  }
  const b = brandOf(raw);
  if (!b) return raw;
  for (const item of PROVIDER_PRESETS) {
    if (item.brand === b) return item.brand;
  }
  return b;
}

/** 槽位来源小标签（模型选择器用） */
export function slotLabelOf(provider) {
  const p = PRESET_BY_ID.get(String(provider || "").trim());
  if (p) return p.shortLabel || p.label || p.id;
  return brandLabelOf(provider) || String(provider || "");
}

/** 根据粘贴的 Key 前缀推荐槽位（只用于界面预选，不强制改写） */
export function slotsByKeyHint(apiKey) {
  const key = String(apiKey || "").trim();
  if (!key) return [];
  return PROVIDER_PRESETS.filter((p) => p.keyHint && key.startsWith(p.keyHint));
}
