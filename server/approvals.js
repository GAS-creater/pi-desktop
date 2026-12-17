/**
 * 审批策略记录（仅本地只读记录，不做自动回包）
 *
 * 文件：~/.config/pi-desktop/permissions.json（可用 PI_PERMISSIONS_FILE 覆盖）
 * 结构：{ version: 1, rules: [{ key, cwd, approvalKey, method, title, decision, createdAt, updatedAt }] }
 *
 * 说明：策略命中时前端照常显示审批，不会自动回应 pi —— 自动回包风险高，
 * 这里只记录“用户曾把这个项目里的这类审批标成总是允许/拒绝”，供审批中心提示与后续扩展。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";

const CONFIG_DIR = process.env.PI_DESK_CONFIG_DIR || join(homedir(), ".config", "pi-desktop");
const FILE = process.env.PI_PERMISSIONS_FILE || join(CONFIG_DIR, "permissions.json");

const empty = () => ({ version: 1, rules: [] });

function load() {
  try {
    if (!existsSync(FILE)) return empty();
    const raw = JSON.parse(readFileSync(FILE, "utf8"));
    const rules = Array.isArray(raw?.rules) ? raw.rules.filter((r) => r && r.approvalKey && (r.decision === "allow" || r.decision === "deny")) : [];
    return { version: 1, rules };
  } catch {
    return empty();
  }
}

function save(obj) {
  try {
    mkdirSync(dirname(FILE), { recursive: true });
    const tmp = `${FILE}.tmp`;
    writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", "utf8");
    renameSync(tmp, FILE);
  } catch {}
}

export function permissionsFile() {
  return FILE;
}

/** 稳定审批键：同项目 + 同 method/title/message 视为同类审批 */
export function approvalKeyFor({ cwd = "", method = "", title = "", message = "" } = {}) {
  const norm = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
  const basis = `${cwd}|${method}|${norm(title)}|${norm(message)}`;
  return createHash("sha1").update(basis).digest("hex").slice(0, 12);
}

export function ruleKeyFor(cwd, approvalKey) {
  return `${cwd || ""}::${approvalKey || ""}`;
}

export function listPolicies() {
  return load().rules;
}

/** 查找命中策略：优先匹配同 cwd，其次项目无关规则 */
export function matchPolicy({ cwd = null, approvalKey = null } = {}) {
  if (!approvalKey) return null;
  const rules = load().rules;
  const exact = rules.find((r) => r.approvalKey === approvalKey && (r.cwd || "") === (cwd || ""));
  const found = exact || rules.find((r) => r.approvalKey === approvalKey && !r.cwd);
  if (!found) return null;
  return {
    decision: found.decision,
    key: found.key || ruleKeyFor(found.cwd, found.approvalKey),
    updatedAt: found.updatedAt || found.createdAt || null,
  };
}

export function setPolicy({ cwd = null, approvalKey = null, method = null, title = null, decision = null } = {}) {
  if (!approvalKey) throw new Error("缺少 approvalKey");
  if (decision !== "allow" && decision !== "deny") throw new Error("decision 只能是 allow 或 deny");
  const obj = load();
  const key = ruleKeyFor(cwd, approvalKey);
  const now = Date.now();
  const i = obj.rules.findIndex((r) => (r.key || ruleKeyFor(r.cwd, r.approvalKey)) === key);
  const rule = {
    key,
    cwd: cwd || null,
    approvalKey,
    method: method || null,
    title: title || null,
    decision,
    createdAt: i >= 0 ? (obj.rules[i].createdAt || now) : now,
    updatedAt: now,
  };
  if (i >= 0) obj.rules[i] = rule;
  else obj.rules.push(rule);
  save(obj);
  return rule;
}

export function removePolicy({ key = null, cwd = null, approvalKey = null } = {}) {
  const obj = load();
  const target = key || (approvalKey ? ruleKeyFor(cwd, approvalKey) : null);
  if (!target) throw new Error("缺少 key");
  const before = obj.rules.length;
  obj.rules = obj.rules.filter((r) => (r.key || ruleKeyFor(r.cwd, r.approvalKey)) !== target);
  save(obj);
  return { removed: before - obj.rules.length, rules: obj.rules };
}
