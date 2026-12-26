import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkbenchState } from "./workbench.js";

test("F-05 transient 事件不落盘", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-wb-"));
  try {
    const wb = new WorkbenchState({ dir });
    wb.processBoot({ cwd: "/tmp", pid: 1 });
    await new Promise((r) => setTimeout(r, 600));
    const stateFile = join(dir, "state.json");
    assert.ok(existsSync(stateFile), "非 transient 应落盘");
    const before = statSync(stateFile).mtimeMs;
    const sizeBefore = statSync(stateFile).size;
    // 模拟流式期间大量 transient 事件
    for (let i = 0; i < 50; i++) {
      wb._recordTransient("pi", { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "x".repeat(100) } });
    }
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(statSync(stateFile).mtimeMs, before, "transient 事件不应触发 state.json 写入");
    assert.equal(statSync(stateFile).size, sizeBefore);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
