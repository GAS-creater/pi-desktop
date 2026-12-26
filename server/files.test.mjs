import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSafe, readForPanel } from "./files.js";

test("F-07 realpath 边界：symlink 越界拒绝，允许根内 symlink 放行", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-files-"));
  try {
    const inside = join(root, "inside.txt");
    writeFileSync(inside, "hello");
    const sub = join(root, "sub");
    mkdirSync(sub);
    const goodLink = join(sub, "good-link.txt");
    symlinkSync(inside, goodLink);
    // 允许根内 symlink 正常放行（/tmp 是允许根）
    assert.equal(readForPanel(root, goodLink).text, "hello");
    // 指向允许根外的 symlink 必须拒绝
    const outside = join(root, "evil-link.txt");
    symlinkSync("/etc/hostname", outside);
    assert.throws(() => resolveSafe(root, outside), /不在允许范围内|无法访问/);
    assert.throws(() => readForPanel(root, outside), /不在允许范围内|无法访问/);
    // 断链 → 可读错误，不抛 500 类未捕获错误
    const broken = join(root, "broken.txt");
    symlinkSync(join(root, "missing.txt"), broken);
    assert.throws(() => readForPanel(root, broken), /不存在|无法访问|不在允许范围/);
    // 不存在的新文件路径仍在允许根内
    assert.equal(resolveSafe(root, join(root, "new.txt")), join(root, "new.txt"));
    // 越界相对路径拒绝
    assert.throws(() => resolveSafe(root, "/etc/passwd"), /不在允许范围内/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
