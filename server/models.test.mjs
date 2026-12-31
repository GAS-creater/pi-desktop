import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, statSync, readdirSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brandOf, brandLabelOf, brandEnglishName } from "./model-presets.js";

test("N-02 品牌映射：moonshotai-cn → Kimi，不暴露内部 id", () => {
  assert.equal(brandOf("moonshotai-cn"), "Kimi");
  assert.equal(brandOf("moonshotai"), "Kimi");
  assert.equal(brandOf("kimi-coding"), "Kimi");
  assert.equal(brandLabelOf("moonshotai-cn"), "Kimi");
  assert.equal(brandOf("deepseek"), "DeepSeek");
  assert.equal(brandOf("google"), "Gemini");
  assert.equal(brandOf("custom-endpoint"), "custom-endpoint");
});

test("N-01 预设与 pi 内置目录对齐：Gemini 用 google，Qwen 带 models.json 兜底", async () => {
  const { providerPreset } = await import(`./model-presets.js?t=${Date.now()}`);
  const gem = providerPreset("google");
  assert.ok(gem && gem.brand === "Gemini", "Gemini 必须写 pi 内置的 google 供应商 id");
  assert.equal(providerPreset("gemini"), null, "pi 没有 gemini 这个内置供应商");
  const qwen = providerPreset("qwen");
  assert.equal(qwen.needsModels, true, "qwen 不在 pi 内置目录，需要同时写 models.json");
  assert.ok(Array.isArray(qwen.defaultModels) && qwen.defaultModels.length > 0);
});

test("N-01 auth.json / models.json 合并、备份、白名单字段、不覆盖其它 provider", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-models-"));
  const auth = join(tmp, "auth.json");
  const models = join(tmp, "models.json");
  process.env.PI_AUTH_FILE = auth;
  process.env.PI_MODELS_FILE = models;
  writeFileSync(auth, JSON.stringify({ deepseek: { type: "api_key", key: "sk-ds" }, other: { type: "api_key", key: "keep-me" } }));
  writeFileSync(models, JSON.stringify({ providers: { deepseek: { baseUrl: "https://api.deepseek.com", models: [{ id: "deepseek-flash" }] } } }));
  try {
    const store = await import(`./model-store.js?t=${Date.now()}`);
    const backup = store.writeProviderAuth("moonshotai-cn", "sk-kimi");
    assert.ok(backup && existsSync(backup), "auth.json 应生成备份");
    const authObj = JSON.parse(readFileSync(auth, "utf8"));
    assert.equal(authObj["moonshotai-cn"].key, "sk-kimi");
    assert.equal(authObj.deepseek.key, "sk-ds", "原有 deepseek 不受影响");
    assert.equal(authObj.other.key, "keep-me", "其它 provider 不受影响");
    const mode = statSync(auth).mode & 0o777;
    assert.equal(mode, 0o600, "auth.json 权限应为 0600");
    // models.json 合并 + 字段白名单 + 保留原 provider
    const r = store.mergeModelsProviders({
      "my-endpoint": {
        baseUrl: "https://example.com/v1",
        api: "openai-completions",
        evil: "should-not-persist",
        models: [{ id: "m1", name: "M1", extraSecret: "x", contextWindow: 128000 }],
      },
    });
    assert.deepEqual(r.providers, ["my-endpoint"]);
    const mObj = JSON.parse(readFileSync(models, "utf8"));
    assert.ok(mObj.providers.deepseek, "原有 deepseek 模型配置保留");
    assert.ok(mObj.providers["my-endpoint"].models.some((m) => m.id === "m1"));
    assert.equal(mObj.providers["my-endpoint"].evil, undefined, "非白名单字段不落盘");
    assert.equal(mObj.providers["my-endpoint"].models[0].extraSecret, undefined);
    assert.ok(readdirSync(tmp).some((f) => f.startsWith("models.json.bak-")));
    // 明文不通过 listProviders 回传
    const list = store.listProviders();
    const kimi = list.find((p) => p.id === "moonshotai-cn");
    assert.equal(kimi.hasKey, true);
    assert.ok(!JSON.stringify(list).includes("sk-kimi"));
    // 清除 key 保留其他 provider 且备份
    const rm = store.removeProviderKey("moonshotai-cn");
    assert.equal(rm.removed, true);
    const after = JSON.parse(readFileSync(auth, "utf8"));
    assert.equal(after["moonshotai-cn"], undefined);
    assert.equal(after.deepseek.key, "sk-ds");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("v1.4.6 多槽位预设：Qwen 基础+TokenPlan 四变体、Kimi/MiniMax/ZAI/Xiaomi 多槽与 keyHint", async () => {
  const mod = await import(`./model-presets.js?t=${Date.now()}`);
  const ids = new Set(mod.PROVIDER_PRESETS.map((p) => p.id));
  for (const id of [
    "qwen", "qwen-token-plan", "qwen-token-plan-cn",
    "qwen-token-plan-individual", "qwen-token-plan-individual-cn",
    "moonshotai", "moonshotai-cn", "kimi-coding",
    "minimax", "minimax-cn", "zai", "zai-coding-cn",
    "xiaomi", "xiaomi-token-plan-cn", "xiaomi-token-plan-ams", "xiaomi-token-plan-sgp",
  ]) assert.ok(ids.has(id), `缺少槽位 ${id}`);
  const qwenSlots = mod.slotsOfBrand("Qwen").map((p) => p.id);
  assert.equal(qwenSlots.length, 5);
  assert.equal(new Set(qwenSlots).size, 5);
  const kimi = mod.slotsOfBrand("Kimi");
  assert.equal(kimi.length, 3);
  assert.equal(new Set(kimi.map((p) => p.brand)).size, 1);
  assert.equal(mod.brandOf("xiaomi-token-plan-sgp"), "Xiaomi");
  assert.equal(mod.brandOf("qwen-token-plan-individual-cn"), "Qwen");
  assert.equal(mod.brandLabelOf("qwen-token-plan-individual-cn"), "通义千问 Qwen");
  assert.equal(mod.slotLabelOf("kimi-coding"), "Kimi Coding");
  const hinted = mod.slotsByKeyHint("sk-sp-123456").map((p) => p.id);
  assert.equal(hinted.length, 4);
  assert.ok(hinted.every((id) => id.startsWith("qwen-token-plan")));
  assert.equal(mod.providerPreset("qwen").needsModels, true);
  assert.equal(mod.providerPreset("qwen-token-plan-individual-cn").keyHint, "sk-sp-");
});

test("v1.4.6 槽位 Key 替换/删除：保留未知字段、其它槽位、0600 权限，备份只留最近 3 份", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-slots-"));
  const auth = join(tmp, "auth.json");
  process.env.PI_AUTH_FILE = auth;
  process.env.PI_MODELS_FILE = join(tmp, "models.json");
  writeFileSync(auth, JSON.stringify({
    qwen: { type: "api_key", key: "sk-old", note: "keep-me", env: { FOO: "bar" } },
    "qwen-token-plan": { type: "api_key", key: "sk-tp" },
    deepseek: { type: "api_key", key: "sk-ds" },
  }));
  try {
    const store = await import(`./model-store.js?t=${Date.now()}`);
    store.writeProviderAuth("qwen", "sk-new");
    const a1 = JSON.parse(readFileSync(auth, "utf8"));
    assert.equal(a1.qwen.key, "sk-new");
    assert.equal(a1.qwen.note, "keep-me", "未知字段应保留");
    assert.deepEqual(a1.qwen.env, { FOO: "bar" }, "嵌套未知字段应保留");
    assert.equal(a1["qwen-token-plan"].key, "sk-tp", "同品牌其它槽位不受影响");
    assert.equal(a1.deepseek.key, "sk-ds");
    assert.equal(statSync(auth).mode & 0o777, 0o600);
    for (let i = 0; i < 5; i++) store.writeProviderAuth("qwen", `sk-${i}`);
    const backups = readdirSync(tmp).filter((f) => f.startsWith("auth.json.bak-"));
    assert.equal(backups.length, 3, "备份最多保留最近 3 份");
    const rm = store.removeProviderKey("qwen");
    assert.equal(rm.removed, true);
    const a2 = JSON.parse(readFileSync(auth, "utf8"));
    assert.equal(a2.qwen, undefined);
    assert.equal(a2["qwen-token-plan"].key, "sk-tp");
    assert.equal(a2.deepseek.key, "sk-ds");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("v1.4.6 models.json：needsModels 合并不覆盖已有自定义模型，保守默认字段可落盘", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-models-merge-"));
  const models = join(tmp, "models.json");
  process.env.PI_AUTH_FILE = join(tmp, "auth.json");
  process.env.PI_MODELS_FILE = models;
  writeFileSync(models, JSON.stringify({
    providers: {
      qwen: {
        baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        api: "openai-completions",
        models: [{ id: "qwen3.8-flash", name: "Qwen 3.8 Flash", contextWindow: 262144, maxTokens: 32768, cost: { input: 1 } }],
      },
    },
  }));
  try {
    const store = await import(`./model-store.js?t=${Date.now()}`);
    const r = store.mergeModelsProviders({
      qwen: {
        baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        api: "openai-completions",
        models: [
          { id: "qwen3.8-flash", name: "Qwen 昵称" },
          { id: "qwen-new", name: "Qwen New", reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 16384 },
        ],
      },
    });
    assert.ok(r.models >= 2);
    const obj = JSON.parse(readFileSync(models, "utf8"));
    const flash = obj.providers.qwen.models.find((m) => m.id === "qwen3.8-flash");
    assert.equal(flash.name, "Qwen 昵称");
    assert.equal(flash.contextWindow, 262144, "已有模型未被默认值覆盖");
    assert.deepEqual(flash.cost, { input: 1 }, "已有模型其它字段保留");
    const neu = obj.providers.qwen.models.find((m) => m.id === "qwen-new");
    assert.equal(neu.contextWindow, 128000);
    assert.equal(neu.maxTokens, 16384);
    assert.deepEqual(neu.input, ["text"]);
    assert.equal(neu.cost, undefined, "未知价格不写 0 元");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("v1.4.6 模型目录聚合：按品牌分组、来源标注、同 id 去重优先当前 provider", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-catalog-"));
  const auth = join(tmp, "auth.json");
  const models = join(tmp, "models.json");
  process.env.PI_AUTH_FILE = auth;
  process.env.PI_MODELS_FILE = models;
  writeFileSync(auth, JSON.stringify({
    qwen: { type: "api_key", key: "sk-a" },
    "qwen-token-plan-individual-cn": { type: "api_key", key: "sk-b" },
    deepseek: { type: "api_key", key: "sk-c" },
    "moonshotai-cn": { type: "api_key", key: "sk-d" },
    "kimi-coding": { type: "api_key", key: "sk-e" },
  }));
  writeFileSync(models, JSON.stringify({
    providers: {
      qwen: { baseUrl: "https://example.com/qwen", api: "openai-completions", models: [{ id: "qwen3.8-flash", name: "Qwen 3.8 Flash" }] },
      deepseek: { baseUrl: "https://api.deepseek.com", api: "openai-completions", models: [{ id: "ds-custom" }] },
    },
  }));
  try {
    const store = await import(`./model-store.js?t=${Date.now()}`);
    const available = [
      { provider: "qwen", id: "qwen3.8-flash", name: "Qwen 3.8 Flash" },
      { provider: "qwen", id: "qwen3.8-max", name: "Qwen Max" },
      { provider: "qwen-token-plan-individual-cn", id: "qwen3.8-max", name: "TP Qwen Max" },
      { provider: "deepseek", id: "deepseek-flash", name: "DS Flash" },
      { provider: "deepseek", id: "ds-custom", name: "DS Custom" },
      { provider: "moonshotai-cn", id: "kimi-k2.6", name: "Kimi" },
      { provider: "kimi-coding", id: "k3", name: "K3" },
    ];
    const remoteState = {
      qwen: {
        ok: true, checkedAt: 123,
        discovered: [
          { id: "qwen-new", name: "Qwen New", created: Date.now() - 10 * 24 * 3600 * 1000 },
          { id: "qwen-old", name: "Qwen Old", created: Date.now() - 240 * 24 * 3600 * 1000 },
        ],
        offline: ["qwen3.8-max"], autoAdded: [],
      },
    };
    const cat = store.buildModelCatalog({ available, remoteState, currentProvider: "qwen-token-plan-individual-cn" });
    const qwen = cat.brands.find((b) => b.id === "Qwen");
    assert.ok(qwen, "应有 Qwen 品牌");
    assert.equal(qwen.slots.length, 5);
    const qwenFlash = qwen.models.find((m) => m.id === "qwen3.8-flash");
    assert.equal(qwenFlash.source, "models", "models.json 里的模型标 models 来源");
    assert.equal(qwenFlash.slotLabel, "阿里云百炼 Qwen");
    const qwenSlot = qwen.slots.find((s) => s.id === "qwen");
    assert.ok(!qwenSlot.models.some((m) => m.id === "qwen3.8-max"), "远端下线的模型直接从该槽位清单下掉");
    const qwenMax = qwen.models.find((m) => m.id === "qwen3.8-max");
    assert.equal(qwenMax.provider, "qwen-token-plan-individual-cn", "同 id 去重优先当前 provider");
    assert.equal(qwenMax.sources.length, 1, "下线槽位不再出现在模型来源里");
    const ds = cat.brands.find((b) => b.id === "DeepSeek");
    assert.equal(ds.models.find((m) => m.id === "ds-custom").source, "models");
    assert.equal(ds.models.find((m) => m.id === "deepseek-flash").source, "builtin");
    const kimi = cat.brands.find((b) => b.id === "Kimi");
    assert.equal(kimi.slots.length, 3);
    assert.ok(kimi.models.some((m) => m.id === "kimi-k2.6" && m.shortLabel === "Kimi 中国"));
    assert.ok(kimi.models.some((m) => m.id === "k3" && m.shortLabel === "Kimi Coding"));
    assert.ok(cat.discovered.some((d) => d.provider === "qwen" && d.id === "qwen-new" && d.created > 0));
    assert.ok(!cat.discovered.some((d) => d.id === "qwen-old"), "6 个月前上线的旧模型不展示");
    assert.ok(cat.offline.some((m) => m.provider === "qwen" && m.id === "qwen3.8-max" && m.removed === true));
    assert.ok(cat.providers.every((p) => typeof p.id === "string" && typeof p.hasKey === "boolean"));
    assert.ok(!JSON.stringify(cat).includes("sk-a"), "目录不泄露明文 Key");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("v1.4.6 下线模型直接移除：models.json 只删指定模型，保留同 provider 其它模型与字段", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-models-remove-"));
  const models = join(tmp, "models.json");
  process.env.PI_AUTH_FILE = join(tmp, "auth.json");
  process.env.PI_MODELS_FILE = models;
  writeFileSync(models, JSON.stringify({
    providers: {
      mockone: {
        baseUrl: "http://127.0.0.1:1/v1",
        api: "openai-completions",
        note: "keep-provider-field",
        models: [
          { id: "mock-a", name: "A" },
          { id: "mock-b", name: "B" },
        ],
      },
      other: { baseUrl: "http://127.0.0.1:1/v1", models: [{ id: "mock-a" }] },
    },
  }));
  try {
    const store = await import(`./model-store.js?t=${Date.now()}`);
    const r = store.removeModelsFromProvider("mockone", ["mock-a", "not-exist"]);
    assert.equal(r.removed, true);
    assert.deepEqual(r.removedIds, ["mock-a"]);
    assert.ok(r.backup && existsSync(r.backup));
    const obj = JSON.parse(readFileSync(models, "utf8"));
    assert.deepEqual(obj.providers.mockone.models.map((m) => m.id), ["mock-b"]);
    assert.equal(obj.providers.mockone.note, "keep-provider-field");
    assert.deepEqual(obj.providers.other.models.map((m) => m.id), ["mock-a"], "其它 provider 不受影响");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("v1.4.6 桌宠余额品牌英文名：通义千问 Qwen → Qwen，不显示中文前缀", () => {
  assert.equal(brandEnglishName("qwen"), "Qwen");
  assert.equal(brandEnglishName("qwen-token-plan-individual-cn"), "Qwen");
  assert.equal(brandEnglishName("通义千问 Qwen"), "Qwen");
  assert.equal(brandEnglishName("moonshotai-cn"), "Kimi");
  assert.equal(brandEnglishName("智谱 ZAI"), "ZAI");
  assert.equal(brandEnglishName("xiaomi-token-plan-sgp"), "Xiaomi");
  assert.equal(brandEnglishName("deepseek"), "DeepSeek");
});

test("v1.4.6 扩展 provider 联动：pi-free 注册的 llm7 出现在选模型目录，不进凭据管理页", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-catalog-ext-"));
  process.env.PI_AUTH_FILE = join(tmp, "auth.json");
  process.env.PI_MODELS_FILE = join(tmp, "models.json");
  writeFileSync(process.env.PI_AUTH_FILE, JSON.stringify({ deepseek: { type: "api_key", key: "sk-c" } }));
  writeFileSync(process.env.PI_MODELS_FILE, JSON.stringify({ providers: {} }));
  try {
    const store = await import(`./model-store.js?t=${Date.now()}`);
    const available = [
      { provider: "deepseek", id: "deepseek-flash", name: "DS Flash" },
      // llm7 既无预设槽位，也不在 models.json/auth.json —— 只能来自扩展
      { provider: "llm7", id: "default", name: "LLM7 Default" },
      { provider: "llm7", id: "fast", name: "LLM7 Fast" },
    ];
    const cat = store.buildModelCatalog({ available, remoteState: {}, currentProvider: "deepseek" });
    const ext = cat.brands.find((b) => b.id === "llm7");
    assert.ok(ext, "扩展 provider 应作为品牌出现在目录里");
    assert.deepEqual(ext.models.map((m) => m.id).sort(), ["default", "fast"]);
    assert.ok(ext.models.every((m) => m.source === "extension" && m.sourceLabel === "扩展"));
    assert.ok(cat.models.some((m) => m.provider === "llm7" && m.id === "default"), "扁平模型列表也要含扩展模型（前端 S.models 消费）");
    assert.ok(!cat.providers.some((p) => p.id === "llm7"), "扩展槽位不进凭据管理 providers 列表");
    assert.equal(cat.brands.find((b) => b.id === "DeepSeek").models.length, 1, "预设槽位不受影响");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
