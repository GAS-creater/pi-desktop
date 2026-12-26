import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { APP_VERSION, readAppVersion } from "./version.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

test("版本号单一来源：VERSION / package.json / 前端 / 壳", () => {
  const v = readFileSync(join(ROOT, "VERSION"), "utf8").trim();
  assert.match(v, /^\d+\.\d+\.\d+$/);
  assert.equal(APP_VERSION, v);
  assert.equal(readAppVersion(), v);
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  assert.equal(pkg.version, v, "package.json 应与 VERSION 同步（npm run version:sync）");
  const html = readFileSync(join(ROOT, "web", "index.html"), "utf8");
  assert.ok(!/v\d+\.\d+\.\d+/.test(html), "web/index.html 不应硬编码版本号");
  const indexJs = readFileSync(join(ROOT, "server", "index.js"), "utf8");
  assert.ok(indexJs.includes('from "./version.js"'), "后端应使用统一版本模块");
  const appPy = readFileSync(join(ROOT, "desktop", "app.py"), "utf8");
  assert.ok(!new RegExp(`["']${v.replace(/\./g, "\\.")}["']`).test(appPy), "desktop/app.py 不应硬编码当前版本号");
});
