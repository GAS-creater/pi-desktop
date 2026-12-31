/**
 * 模型凭据/配置存储（v1.4.6：品牌 → 多凭据槽 → 模型）
 * auth.json / models.json 合并、备份、白名单字段、保留未知字段。
 * 只允许白名单字段落盘，不动其他 provider；备份只保留最近 3 份，权限 0600。
 */
import { join } from "node:path";
import { homedir } from "node:os";
import { readJsonFile, writeJsonAtomic } from "./jsonio.js";
import { PROVIDER_PRESETS, providerPreset, brandOf, brandLabelOf, brandList, slotLabelOf } from "./model-presets.js";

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

export function readModelsJson() {
  const obj = readJsonFile(modelsFile(), {});
  const root = obj && typeof obj === "object" && !Array.isArray(obj) ? obj : {};
  if (!root.providers || typeof root.providers !== "object" || Array.isArray(root.providers)) root.providers = {};
  return root;
}

export function validProviderId(id) {
  return /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(String(id || ""));
}

function keyFromRec(rec) {
  if (!rec) return "";
  if (typeof rec === "string") return rec;
  if (typeof rec === "object") return String(rec.key || rec.apiKey || rec.api_key || "");
  return "";
}

/** 读取某 provider 的明文 Key（只在后端内部用，绝不回传前端） */
export function providerApiKey(provider) {
  const auth = readAuthJson();
  return keyFromRec(auth[String(provider || "").trim()]).trim();
}

/** 合并 models.json providers 片段（白名单字段；保留其它 provider 与既有未知字段） */
export function mergeModelsProviders(providers) {
  const root = readModelsJson();
  const touched = [];
  let modelCount = 0;
  for (const [pid, pv] of Object.entries(providers || {})) {
    if (!validProviderId(pid)) continue;
    if (!pv || typeof pv !== "object" || Array.isArray(pv)) continue;
    const models = Array.isArray(pv.models) ? pv.models.filter((m) => m && typeof m.id === "string" && m.id.trim()) : [];
    const baseUrl = typeof pv.baseUrl === "string" && /^https?:\/\//i.test(pv.baseUrl.trim()) ? pv.baseUrl.trim() : "";
    if (!models.length && !baseUrl) continue;
    const prev = root.providers[pid] && typeof root.providers[pid] === "object" && !Array.isArray(root.providers[pid])
      ? root.providers[pid]
      : {};
    const next = { ...prev };
    if (baseUrl) next.baseUrl = baseUrl;
    if (["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"].includes(pv.api)) next.api = pv.api;
    else if (!next.api && !providerPreset(pid)) next.api = "openai-completions";
    if (models.length) {
      const byId = new Map((Array.isArray(prev.models) ? prev.models : []).map((m) => [m?.id, m]));
      for (const m of models) {
        const clean = { id: String(m.id).trim() };
        if (typeof m.name === "string" && m.name.trim()) clean.name = m.name.trim();
        if (typeof m.reasoning === "boolean") clean.reasoning = m.reasoning;
        if (Number.isFinite(Number(m.contextWindow))) clean.contextWindow = Number(m.contextWindow);
        if (Number.isFinite(Number(m.maxTokens))) clean.maxTokens = Number(m.maxTokens);
        if (Array.isArray(m.input)) {
          const input = [...new Set(m.input.map((x) => String(x)).filter((x) => x === "text" || x === "image"))];
          if (input.length) clean.input = input;
        }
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

/** 删除 models.json 里某个 provider 的片段（保留其它 provider） */
export function removeModelsProvider(provider) {
  if (!validProviderId(provider)) throw new Error("供应商 id 不合法");
  const root = readModelsJson();
  if (!(provider in root.providers)) return { removed: false, backup: "" };
  delete root.providers[provider];
  const wr = writeJsonAtomic(modelsFile(), root, { backup: true, mode: 0o600 });
  return { removed: true, backup: wr.backup };
}

/** 从 models.json 某个 provider 的 models 列表中移除指定模型 ID（保留其它字段/模型） */
export function removeModelsFromProvider(provider, ids) {
  if (!validProviderId(provider)) throw new Error("供应商 id 不合法");
  const wanted = new Set((Array.isArray(ids) ? ids : [ids]).map((x) => String(x || "").trim()).filter(Boolean));
  if (!wanted.size) return { removed: false, removedIds: [], backup: "" };
  const root = readModelsJson();
  const pv = root.providers?.[provider];
  if (!pv || typeof pv !== "object" || !Array.isArray(pv.models)) return { removed: false, removedIds: [], backup: "" };
  const before = pv.models;
  const kept = before.filter((m) => !wanted.has(String(m?.id ?? "")));
  const removedIds = before.filter((m) => wanted.has(String(m?.id ?? ""))).map((m) => String(m.id));
  if (!removedIds.length) return { removed: false, removedIds: [], backup: "" };
  pv.models = kept;
  const wr = writeJsonAtomic(modelsFile(), root, { backup: true, mode: 0o600 });
  return { removed: true, removedIds, backup: wr.backup };
}

/** 把 provider 的 api_key 合并写入 auth.json（保留其它 provider 与该条目下的未知字段，备份 + 0600） */
export function writeProviderAuth(provider, apiKey) {
  if (!validProviderId(provider)) throw new Error("供应商 id 不合法");
  const auth = readAuthJson();
  const prev = auth[provider];
  if (prev && typeof prev === "object" && !Array.isArray(prev)) {
    // 保留该 provider 条目下已有未知字段（如 env / extra），只更新 type / key
    auth[provider] = { ...prev, type: prev.type || "api_key", key: String(apiKey) };
  } else {
    auth[provider] = { type: "api_key", key: String(apiKey) };
  }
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

/** GET /api/models/providers：预设槽位 + 认证状态（只回掩码，绝不回明文；旧字段保持兼容） */
export function listProviders() {
  const auth = readAuthJson();
  const modelsProv = readModelsJson().providers || {};
  const out = [];
  const seen = new Set();
  for (const p of PROVIDER_PRESETS) {
    seen.add(p.id);
    const rec = auth[p.id];
    const key = keyFromRec(rec);
    out.push({
      id: p.id, label: p.label, shortLabel: p.shortLabel || p.label,
      brand: p.brand, brandLabel: p.brandLabel,
      baseUrl: p.baseUrl, api: p.api || "openai-completions", builtin: true,
      needsModels: !!p.needsModels, keyHint: p.keyHint || "",
      defaultModels: p.defaultModels || [],
      hasKey: !!String(key || "").trim(),
      apiKeyMasked: maskApiKey(key),
      balanceSupported: !!p.balance,
      modelsFile: !!modelsProv[p.id],
      custom: false,
    });
  }
  // 自定义 / 仅存在于 models.json 或 auth.json 的 provider 也列出来，便于清除/覆盖
  const extraIds = new Set([...Object.keys(auth), ...Object.keys(modelsProv)]);
  for (const pid of extraIds) {
    if (seen.has(pid)) continue;
    const rec = auth[pid];
    const key = keyFromRec(rec);
    const brand = brandOf(pid);
    out.push({
      id: pid, label: pid, shortLabel: pid,
      brand, brandLabel: brandLabelOf(brand),
      baseUrl: typeof modelsProv[pid]?.baseUrl === "string" ? modelsProv[pid].baseUrl : "",
      api: modelsProv[pid]?.api || "openai-completions",
      builtin: false, needsModels: true, keyHint: "",
      defaultModels: [],
      hasKey: !!String(key || "").trim(),
      apiKeyMasked: maskApiKey(key),
      balanceSupported: false,
      modelsFile: !!modelsProv[pid],
      custom: true,
    });
  }
  return out;
}

const SOURCE_LABELS = {
  builtin: "内置目录",
  models: "models.json",
  remote: "远端发现",
  extension: "扩展",
};

/**
 * 聚合模型目录：品牌 → 槽位 → 模型。
 * available: pi get_available_models 返回的模型数组
 * remoteState: { [provider]: { ok, checkedAt, error, discovered:[id|{id,name}], offline:[id], autoAdded:[id] } }
 * currentProvider: 当前正在使用的 provider（同品牌同 id 去重时优先保留它的版本）
 */
export function buildModelCatalog({ available = [], remoteState = {}, currentProvider = "" } = {}) {
  const slots = listProviders();
  const slotMap = new Map(slots.map((s) => [s.id, s]));
  const modelsProv = readModelsJson().providers || {};

  // 本地 models.json 里的模型 id（区分来源）
  const localIdsByProv = new Map();
  for (const [pid, pv] of Object.entries(modelsProv)) {
    const ids = new Set((Array.isArray(pv?.models) ? pv.models : []).map((m) => (m && m.id ? String(m.id) : "")).filter(Boolean));
    localIdsByProv.set(pid, ids);
  }

  // pi 可用模型按 provider 分组
  const availByProv = new Map();
  for (const m of Array.isArray(available) ? available : []) {
    if (!m || typeof m !== "object" || !m.id) continue;
    const pid = String(m.provider || "").trim();
    if (!pid) continue;
    if (!availByProv.has(pid)) availByProv.set(pid, []);
    availByProv.get(pid).push(m);
  }

  const slotModels = new Map();
  const enrichedSlots = [];
  for (const slot of slots) {
    const pid = slot.id;
    const remote = remoteState && typeof remoteState === "object" ? remoteState[pid] : null;
    const localIds = localIdsByProv.get(pid) || new Set();
    const autoAdded = new Set((remote?.autoAdded || []).map(String));
    const offlineIds = new Set((remote?.offline || []).map(String));
    const raw = availByProv.get(pid) || [];
    const models = [];
    const seenIds = new Set();
    for (const m of raw) {
      const id = String(m.id);
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      if (offlineIds.has(id)) {
        // 远端 /models 已不返回的模型：直接从清单下掉，不再标记“可能下线”
        continue;
      }
      const source = autoAdded.has(id) ? "remote" : (localIds.has(id) ? "models" : "builtin");
      models.push({
        ...m,
        provider: pid,
        id,
        name: m.name || id,
        slotLabel: slot.label,
        shortLabel: slot.shortLabel || slot.label,
        source,
        sourceLabel: SOURCE_LABELS[source] || source,
      });
    }
    slotModels.set(pid, models);
    const cutoff = Date.now() - 183 * 24 * 60 * 60 * 1000;
    const discovered = (Array.isArray(remote?.discovered) ? remote.discovered : [])
      .map((d) => (typeof d === "string" ? { id: d, name: d, created: 0 } : d))
      .filter((d) => {
        if (!d || !d.id || seenIds.has(String(d.id))) return false;
        const created = Number(d.created) || 0;
        return !created || created >= cutoff; // 6 个月前上线的旧模型不再展示
      })
      .map((d) => ({
        provider: pid, id: String(d.id), name: d.name || String(d.id), created: Number(d.created) || 0,
        slotLabel: slot.label, shortLabel: slot.shortLabel || slot.label,
        brand: slot.brand, brandLabel: slot.brandLabel, source: "remote", sourceLabel: SOURCE_LABELS.remote,
      }))
      .sort((a, b) => (b.created || 0) - (a.created || 0) || a.id.localeCompare(b.id));
    enrichedSlots.push({
      ...slot,
      models,
      discovered,
      offline: [...offlineIds],
      lastRefreshAt: Number(remote?.checkedAt) || 0,
      refreshOk: remote ? !!remote.ok : null,
      refreshError: remote?.error || "",
    });
  }

  // 扩展（pi-free 等）运行时注册的 provider：不在预设/models.json/auth.json 里，
  // 但 pi get_available_models 能返回。合成只读「扩展」槽位，让 GUI 与 TUI 联动；
  // 不进 providers 列表（凭据由扩展自管），只进目录供选模型。
  for (const [pid, raw] of availByProv.entries()) {
    if (slotMap.has(pid)) continue;
    const extSlot = {
      id: pid, label: pid, shortLabel: pid,
      brand: brandOf(pid), brandLabel: brandLabelOf(brandOf(pid)),
      baseUrl: "", api: "openai-completions",
      builtin: false, custom: false, extension: true,
      needsModels: false, keyHint: "", defaultModels: [],
      hasKey: true, apiKeyMasked: "", balanceSupported: false, modelsFile: false,
    };
    const models = [];
    const seenExt = new Set();
    for (const m of raw) {
      const id = String(m.id);
      if (seenExt.has(id)) continue;
      seenExt.add(id);
      models.push({
        ...m,
        provider: pid,
        id,
        name: m.name || id,
        slotLabel: extSlot.label,
        shortLabel: extSlot.shortLabel,
        source: "extension",
        sourceLabel: SOURCE_LABELS.extension,
      });
    }
    if (!models.length) continue;
    slotMap.set(pid, extSlot);
    enrichedSlots.push({ ...extSlot, models, discovered: [], offline: [], lastRefreshAt: 0, refreshOk: null, refreshError: "" });
  }

  // 品牌分组：预设顺序优先，自定义/扩展品牌按槽位出现顺序补在后面
  const brandOrder = brandList();
  const knownBrands = new Set(brandOrder.map((b) => b.id));
  for (const s of enrichedSlots) {
    if (s.brand && !knownBrands.has(s.brand)) {
      knownBrands.add(s.brand);
      brandOrder.push({ id: s.brand, label: s.brandLabel || s.brand });
    }
  }
  const brands = [];
  for (const b of brandOrder) {
    const brandSlots = enrichedSlots.filter((s) => s.brand === b.id);
    if (!brandSlots.length) continue;
    // 同品牌模型按 id 去重：优先当前 provider，其次已配置 Key 的槽位
    const groups = new Map();
    for (const slot of brandSlots) {
      for (const m of slot.models) {
        if (!groups.has(m.id)) groups.set(m.id, []);
        groups.get(m.id).push(m);
      }
    }
    const priority = (m) => {
      const slot = slotMap.get(m.provider);
      return (m.provider === currentProvider ? 2 : 0) + (slot?.hasKey ? 1 : 0);
    };
    const brandModels = [];
    for (const [id, items] of groups.entries()) {
      const sorted = items.slice().sort((a, b) => priority(b) - priority(a));
      const primary = { ...sorted[0] };
      primary.sources = sorted.map((x) => ({
        provider: x.provider, slotLabel: x.slotLabel, shortLabel: x.shortLabel,
        source: x.source, sourceLabel: x.sourceLabel,
      }));
      brandModels.push(primary);
    }
    brands.push({
      id: b.id,
      label: b.label || b.id,
      slots: brandSlots,
      models: brandModels,
    });
  }

  // 扁平模型列表（provider + id 唯一，前端 S.models 直接消费）
  const flatModels = [];
  const flatSeen = new Set();
  for (const s of enrichedSlots) {
    for (const m of s.models) {
      const key = `${m.provider}::${m.id}`;
      if (flatSeen.has(key)) continue;
      flatSeen.add(key);
      flatModels.push(m);
    }
  }

  const discovered = [];
  const offline = [];
  const errors = [];
  for (const s of enrichedSlots) {
    for (const d of s.discovered) {
      discovered.push({
        ...d, brand: s.brand, brandLabel: s.brandLabel,
      });
    }
    for (const id of s.offline || []) {
      offline.push({
        provider: s.id, id: String(id), name: String(id),
        slotLabel: s.label, shortLabel: s.shortLabel || s.label,
        brand: s.brand, brandLabel: s.brandLabel, removed: true,
      });
    }
    if (s.refreshError) errors.push({ provider: s.id, label: s.label, brand: s.brand, error: s.refreshError });
  }

  return {
    brands,
    models: flatModels,
    providers: slots,
    brandList: brandOrder,
    discovered,
    offline,
    errors,
  };
}

export { providerPreset, brandOf, brandLabelOf, brandList, slotLabelOf };
