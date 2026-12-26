import test from "node:test";
import assert from "node:assert/strict";
import { PiSession } from "./pi.js";

test("F-08 pi 不存在时快速失败（<2s，不干等 15s）", async () => {
  const p = new PiSession({ piPath: "/nonexistent/pi-binary-xyz", cwd: "/tmp" });
  const t0 = Date.now();
  await assert.rejects(() => p.start(), /启动失败|ENOENT|未运行/);
  const dt = Date.now() - t0;
  assert.ok(dt < 2000, `spawn 失败耗时 ${dt}ms，应 <2000ms`);
});
