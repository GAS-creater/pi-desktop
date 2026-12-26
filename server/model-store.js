/**
 * 模型凭据/配置存储（N-01）：auth.json / models.json 合并、备份、白名单字段。
 * 只允许白名单字段落盘，不动其他 provider；备份 .bak-时间戳，权限 0600。
 */
import { join } from "node:path";
import { homedir } from "node:os";
import { readJsonFile, writeJsonAtomic } from "./jsonio.js";
import { PROVIDER_PRESETS, providerPreset, brandOf } from "./model-presets.js";

export function modelsFile() {
  return process.env.PI_MODELS_FILE || join(homedir(), ".pi", "agent", "models.json");
}
export function authFile() {
  return process.env.PI_AUTH_FILE || join(homedir(), ".pi", "agent", "auth.json");
}

export function maskApiKey(key) {
  const s = String(key || "");
  if (!s) return "";
  if (s.length <= 6) return "••••" + s.slice(-2);
  return s.slice(0, Math.min(3, s.length - 4)) + "••••••" + s.slice(-4);
}

export function readAuthJson() {
  const obj = readJsonFile(authFile(), {});
  return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : {};
}

export function validProviderId(id) {
  return /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(String(id || ""));
}

/** 合并 models.json providers 片段（白名单字段；保留其它 provider） */
export function mergeModelsProviders(providers) {
  const cur = readJsonFile(modelsFile(), {});
  const root = cur && typeof cur === "object" && !Array.isArray(cur) ? cur : {};
  if (!root.providers || typeof root.providers !== "object") root.providers = {};
  const touched = [];
  let modelCount = 0;
  for (const [pid, pv] of Object.entries(providers || {})) {
    if (!validProviderId(pid)) continue;
    if (!pv || typeof pv !== "object" || Array.isArray(pv)) continue;
    const models = Array.isArray(pv.models) ? pv.models.filter((m) => m && typeof m.id === "string" && m.id.trim()) : [];
    const baseUrl = typeof pv.baseUrl === "string" && /^https?:\/\//i.test(pv.baseUrl.trim()) ? pv.baseUrl.trim() : "";
    if (!models.length && !baseUrl) continue;
    const prev = root.providers[pid] && typeof root.providers[pid] === "object" ? root.providers[pid] : {};
    const next = { ...prev };
    if (baseUrl) next.baseUrl = baseUrl;
    if (pv.api === "openai-completions" || pv.api === "openai-responses" || pv.api === "anthropic-messages" || pv.api === "google-generative-ai") next.api = pv.api;
    else if (!next.api) next.api = "openai-completions";
    if (models.length) {
      const byId = new Map((Array.isArray(prev.models) ? prev.models : []).map((m) => [m?.id, m]));
      for (const m of models) {
        const clean = { id: String(m.id).trim() };
        if (typeof m.name === "string" && m.name.trim()) clean.name = m.name.trim();
        if (typeof m.reasoning === "boolean") clean.reasoning = m.reasoning;
        if (Number.isFinite(Number(m.contextWindow))) clean.contextWindow = Number(m.contextWindow);
        if (Number.isFinite(Number(m.maxTokens))) clean.maxTokens = Number(m.maxTokens);
        byId.set(clean.id, { ...(byId.get(clean.id) || {}), ...clean });
      }
      next.models = [...byId.values()];
      modelCount += models.length;
    }
    root.providers[pid] = next;
    touched.push(pid);
  }
  if (!touched.length) throw new Error("没找到可导入的 provider/model（需要 baseUrl 或 models[].id）");
  const wr = writeJsonAtomic(modelsFile(), root, { backup: true, mode: 0o600 });
  return { providers: touched, models: modelCount, backup: wr.backup };
}

/** 把 provider 的 api_key 合并写入 auth.json（保留其它 provider，备份 + 0600） */
export function writeProviderAuth(provider, apiKey) {
  if (!validProviderId(provider)) throw new Error("供应商 id 不合法");
  const auth = readAuthJson();
  auth[provider] = { type: "api_key", key: String(apiKey) };
  const wr = writeJsonAtomic(authFile(), auth, { backup: true, mode: 0o600 });
  return wr.backup;
}

export function removeProviderKey(provider) {
  if (!validProviderId(provider)) throw new Error("供应商 id 不合法");
  const auth = readAuthJson();
  if (!(provider in auth)) return { removed: false, backup: "" };
  delete auth[provider];
  const wr = writeJsonAtomic(authFile(), auth, { backup: true, mode: 0o600 });
  return { removed: true, backup: wr.backup };
}

/** GET /api/models/providers：预设表 + 认证状态（只回掩码，绝不回明文） */
export function listProviders() {
  const auth = readAuthJson();
  const out = [];
  const seen = new Set();
  for (const p of PROVIDER_PRESETS) {
    seen.add(p.id);
    const rec = auth[p.id];
    const key = typeof rec === "string" ? rec : (rec && (rec.key || rec.apiKey || rec.api_key)) || "";
    out.push({
      id: p.id, label: p.label, brand: p.brand, brandLabel: p.brandLabel,
      baseUrl: p.baseUrl, builtin: true, defaultModels: p.defaultModels || [],
      hasKey: !!String(key || "").trim(),
      apiKeyMasked: maskApiKey(key),
      balanceSupported: !!p.balance,
    });
  }
  // 自定义 provider（auth.json 里有但不在预设表中的）也列出来，便于清除/覆盖
  for (const pid of Object.keys(auth)) {
    if (seen.has(pid)) continue;
    const rec = auth[pid];
    const key = typeof rec === "string" ? rec : (rec && (rec.key || rec.apiKey || rec.api_key)) || "";
    out.push({
      id: pid, label: pid, brand: brandOf(pid), brandLabel: brandOf(pid),
      baseUrl: "", builtin: false, defaultModels: [],
      hasKey: !!String(key || "").trim(),
      apiKeyMasked: maskApiKey(key),
      balanceSupported: false,
    });
  }
  return out;
}

export { providerPreset };
