import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, statSync, readdirSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brandOf, brandLabelOf } from "./model-presets.js";

test("N-02 品牌映射：moonshotai-cn → Kimi，不暴露内部 id", () => {
  assert.equal(brandOf("moonshotai-cn"), "Kimi");
  assert.equal(brandOf("moonshotai"), "Kimi");
  assert.equal(brandOf("kimi-coding"), "Kimi");
  assert.equal(brandLabelOf("moonshotai-cn"), "Kimi");
  assert.equal(brandOf("deepseek"), "DeepSeek");
  assert.equal(brandOf("custom-endpoint"), "custom-endpoint");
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
