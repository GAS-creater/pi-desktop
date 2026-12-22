/**
 * 资源发现 —— skills / extensions / packages / pi 版本。
 */
import { readdirSync, existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { execFile } from "node:child_process";

const AGENT_DIR = process.env.PI_AGENT_DIR || join(homedir(), ".pi", "agent");

function listDirs(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith("."))
      .map((d) => {
        const full = join(dir, d.name);
        let desc = "";
        try {
          const skill = join(full, "SKILL.md");
          if (existsSync(skill)) {
            const head = readFileSync(skill, "utf8").slice(0, 1200);
            const m = head.match(/description:\s*(.+)/i);
            if (m) desc = m[1].trim().replace(/^["']|["']$/g, "");
          }
        } catch {}
        return { id: d.name, path: full, description: desc };
      });
  } catch {
    return [];
  }
}

function readAgentSettings() {
  try {
    return JSON.parse(readFileSync(join(AGENT_DIR, "settings.json"), "utf8"));
  } catch {
    return {};
  }
}

export function listResources() {
  const settings = readAgentSettings();

  const extensions = listDirs(join(AGENT_DIR, "extensions"));
  const skillsLocal = listDirs(join(AGENT_DIR, "skills"));

  // settings.skills 里可能配了外部路径（比如 ppt-master）
  const skillPaths = Array.isArray(settings.skills) ? settings.skills : [];
  const skillsExternal = [];
  for (const p of skillPaths) {
    try {
      const st = statSync(p);
      if (st.isDirectory()) {
        for (const d of listDirs(p)) skillsExternal.push({ ...d, external: true });
      }
    } catch {}
  }

  const seen = new Set();
  const skills = [...skillsLocal, ...skillsExternal].filter((s) => {
    if (seen.has(s.id)) return false;
    seen.add(s.id);
    return true;
  });

  return {
    agentDir: AGENT_DIR,
    extensions,
    skills,
    packages: Array.isArray(settings.packages) ? settings.packages : [],
    settingsFile: join(AGENT_DIR, "settings.json"),
  };
}

export function currentVersion() {
  return new Promise((resolve) => {
    execFile("pi", ["--version"], { timeout: 8000 }, (err, stdout) => {
      const v = (stdout || "").trim();
      resolve(err ? "" : v);
    });
  });
}

export async function latestVersion() {
  try {
    const res = await fetch("https://registry.npmjs.org/@earendil-works/pi-coding-agent/latest", {
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return "";
    const data = await res.json();
    return data.version || "";
  } catch {
    return "";
  }
}

/** 更新 pi 本体（非交互，超时 180s）。返回 { ok, code, stdout, stderr, error } */
export function updatePiSelf() {
  return new Promise((resolve) => {
    execFile("pi", ["update", "pi", "--no-approve"], { timeout: 180000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const out = String(stdout || "").trim();
      const errOut = String(stderr || "").trim();
      resolve({
        ok: !err,
        code: err?.code ?? 0,
        stdout: out.slice(-4000),
        stderr: errOut.slice(-4000),
        error: err ? (errOut || err.message || String(err)) : "",
      });
    });
  });
}

let versionCache = { at: 0, data: null };
const VERSION_CACHE_MS = 5 * 60 * 1000;

export function invalidateVersionCache() {
  versionCache = { at: 0, data: null };
}

export async function checkUpdate({ force = false } = {}) {
  // 版本检查要 spawn `pi --version` + 请求 npm registry（冷启动 1~8s），自动检查命中缓存即可
  if (!force && versionCache.data && Date.now() - versionCache.at < VERSION_CACHE_MS) return versionCache.data;
  const [current, latest] = await Promise.all([currentVersion(), latestVersion()]);
  const cmp = (a, b) => {
    const pa = a.split(".").map(Number), pb = b.split(".").map(Number);
    for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
    return 0;
  };
  const result = {
    current,
    latest,
    hasUpdate: !!(current && latest && cmp(latest, current) > 0),
    checkedAt: Date.now(),
  };
  if (current) versionCache = { at: Date.now(), data: result };
  return result;
}
