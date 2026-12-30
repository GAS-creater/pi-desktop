import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("F-04 桌宠事件 epoch + 超阈值轮转", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-pet-"));
  const authFile = join(tmp, "auth.json");
  const modelsFile = join(tmp, "models.json");
  process.env.PI_AUTH_FILE = authFile;
  process.env.PI_MODELS_FILE = modelsFile;
  const pet = await import("./pet.js");
  pet.configurePetChannel({ port: 9999, sharedDir: tmp, stateDir: tmp, id: "test" });
  try {
    const r1 = pet.sendPetEvent({ cmd: "state", state: "idle", seq: 1 });
    assert.ok(r1.event.epoch, "事件必须带 epoch");
    const eventsFile = join(tmp, "pet.events.jsonl");
    const line = JSON.parse(readFileSync(eventsFile, "utf8").trim());
    assert.equal(line.epoch, pet.PET_EPOCH);
    // 超过 512KB 触发轮转
    writeFileSync(eventsFile, "x".repeat(600 * 1024));
    const rotated = pet.rotatePetEventsIfNeeded();
    assert.equal(rotated, true);
    assert.ok(existsSync(`${eventsFile}.old`));
    assert.ok(statSync(eventsFile).size < 1024);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("余额自动跟随 pi 当前模型（DeepSeek / Kimi），保留手动配置", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-bal-"));
  const authFile = join(tmp, "auth.json");
  const modelsFile = join(tmp, "models.json");
  process.env.PI_AUTH_FILE = authFile;
  process.env.PI_MODELS_FILE = modelsFile;
  writeFileSync(authFile, JSON.stringify({
    deepseek: { type: "api_key", key: "sk-ds-test" },
    "moonshotai-cn": { type: "api_key", key: "sk-kimi-test" },
  }));
  writeFileSync(join(tmp, "balance.json"), JSON.stringify({
    providers: [{ name: "手动站", type: "json", url: "https://example.com/api", apiKey: "manual-key", disabled: true }],
  }));
  const pet = await import("./pet.js");
  pet.configurePetChannel({ port: 9998, sharedDir: tmp, stateDir: tmp, id: "test-bal" });
  try {
    pet.syncPiBalance("deepseek", "deepseek-flash");
    let cfg = pet.getBalanceConfig();
    assert.equal(cfg.followPi, true);
    assert.equal(cfg.piAuto.provider, "deepseek");
    assert.equal(cfg.piAuto.hasApiKey, true);
    let raw = JSON.parse(readFileSync(join(tmp, "balance.json"), "utf8"));
    assert.equal(raw.providers.length, 1, "followPi 开启时 providers 只放当前自动条目");
    assert.equal(raw.providers[0]._auto, "pi");
    assert.equal(raw.providers[0].apiKey, "sk-ds-test");
    assert.ok(raw.manualProviders.some((p) => p.name === "手动站"), "手动配置应保留在 manualProviders");
    // 切到 Kimi
    pet.syncPiBalance("moonshotai-cn", "kimi-k2");
    cfg = pet.getBalanceConfig();
    assert.equal(cfg.piAuto.provider, "moonshotai-cn");
    assert.equal(cfg.piAuto.name, "Kimi");
    raw = JSON.parse(readFileSync(join(tmp, "balance.json"), "utf8"));
    assert.equal(raw.providers[0].url, "https://api.moonshot.cn/v1/users/me/balance");
    assert.equal(raw.providers[0].apiKey, "sk-kimi-test");
    assert.equal(raw.providers[0]._auto, "pi");
    // 切到不支持的 Qwen：移除旧 auto 条目，不再让桌宠误查 DeepSeek/Kimi；只保留英文品牌名
    pet.syncPiBalance("qwen", "qwen3.8-flash");
    cfg = pet.getBalanceConfig();
    assert.equal(cfg.piAuto.provider, "qwen");
    assert.equal(cfg.piAuto.name, "Qwen");
    assert.equal(cfg.piAuto.supported, false);
    assert.equal(cfg.piAuto.entry, undefined);
    raw = JSON.parse(readFileSync(join(tmp, "balance.json"), "utf8"));
    assert.equal(raw.providers.length, 0, "不支持的当前模型不应残留任何可查询条目（也不回退手动条目）");
    assert.ok(raw.manualProviders.some((p) => p.name === "手动站"), "手动配置仍保留在 manualProviders");
    assert.equal(raw.piAuto.entry, null);
    // 再切回 DeepSeek 能恢复 auto 条目
    pet.syncPiBalance("deepseek", "deepseek-flash");
    raw = JSON.parse(readFileSync(join(tmp, "balance.json"), "utf8"));
    assert.equal(raw.providers[0]._auto, "pi");
    assert.equal(raw.providers[0].name, "DeepSeek");
    // 明文不通过 getBalanceConfig 泄露
    assert.ok(!JSON.stringify(pet.getBalanceConfig()).includes("sk-ds-test"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
