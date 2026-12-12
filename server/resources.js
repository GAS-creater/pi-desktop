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

function currentVersion() {
  return new Promise((resolve) => {
    execFile("pi", ["--version"], { timeout: 8000 }, (err, stdout) => {
      const v = (stdout || "").trim();
      resolve(err ? "" : v);
    });
  });
}

async function latestVersion() {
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

export async function checkUpdate() {
  const [current, latest] = await Promise.all([currentVersion(), latestVersion()]);
  const cmp = (a, b) => {
    const pa = a.split(".").map(Number), pb = b.split(".").map(Number);
    for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
    return 0;
  };
  return {
    current,
    latest,
    hasUpdate: !!(current && latest && cmp(latest, current) > 0),
    checkedAt: Date.now(),
  };
}
