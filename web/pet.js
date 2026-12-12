/* 桌宠浮窗：帧动画 + 状态跟随 + 拖动 + 右键菜单 */
const $ = (id) => document.getElementById(id);

const PET_TEXT = {
  idle: "我在待机哦～", running: "正在努力干活…", "running-right": "冲刺中…",
  "running-left": "冲刺中…", review: "嗯…让我想想", waiting: "需要你确认哦～",
  failed: "哎哟，出错了…", waving: "搞定！", jumping: "耶！",
};
const PET_FPS = { idle: 4, running: 12, "running-right": 12, "running-left": 12, review: 6, waiting: 3, failed: 4, waving: 8, jumping: 12 };

const P = {
  img: null, bubble: null, stage: null,
  skin: null, data: null, state: "idle", frame: 0, timer: null,
  holdTimer: null, cache: new Map(), skins: [],
};

async function api(path, opts = {}) {
  const res = await fetch(path, { headers: { "Content-Type": "application/json" }, ...opts });
  return res.json().catch(() => ({}));
}

function say(text, ms = 2200) {
  const b = P.bubble;
  b.textContent = text;
  b.classList.add("show");
  clearTimeout(b._t);
  b._t = setTimeout(() => b.classList.remove("show"), ms);
}

async function loadSkin(skinId) {
  const data = await api(`/api/pet/skin/${encodeURIComponent(skinId)}`);
  if (data.error) throw new Error(data.error);
  P.data = data;
  P.skin = skinId;

  for (const urls of Object.values(data.states)) {
    for (const u of urls) {
      if (!P.cache.has(u)) {
        const im = new Image();
        im.src = u;
        P.cache.set(u, im);
      }
    }
  }
  play(P.state);
  await api("/api/pet/skin-active", { method: "POST", body: JSON.stringify({ skin: skinId }) });
}

function play(state) {
  const data = P.data;
  if (!data) return;
  const frames = data.states[state] || data.states.idle || [];
  if (!frames.length) return;

  P.state = state;
  P.frame = 0;
  clearInterval(P.timer);
  P.img.src = frames[0];

  const fps = PET_FPS[state] || 8;
  P.timer = setInterval(() => {
    P.frame = (P.frame + 1) % frames.length;
    P.img.src = frames[P.frame];
  }, 1000 / fps);
}

function setState(state, holdMs = 0) {
  if (!P.data) return;
  if (P.state !== state) {
    play(state);
    if (PET_TEXT[state]) say(PET_TEXT[state]);
  }
  clearTimeout(P.holdTimer);
  if (holdMs) P.holdTimer = setTimeout(() => setState("idle"), holdMs);
}

async function refreshSkins() {
  const d = await api("/api/pet");
  P.skins = d.list || [];
  const box = $("menuSkins");
  box.innerHTML = "";
  for (const s of P.skins) {
    const b = document.createElement("button");
    b.textContent = s.name;
    if (s.id === P.skin) b.classList.add("active");
    b.onclick = async () => {
      $("menu").classList.remove("show");
      await loadSkin(s.id);
      say(s.name);
    };
    box.appendChild(b);
  }
}

async function pollState() {
  try {
    const d = await api("/api/pet/state");
    if (d && d.state && d.state.state) setState(d.state.state);
  } catch {}
}

async function boot() {
  P.img = $("frames");
  P.bubble = $("bubble");
  P.stage = $("stage");

  const d = await api("/api/pet");
  const skin = d.current || (d.list && d.list[0] && d.list[0].id);
  if (skin) await loadSkin(skin);
  await refreshSkins();
  setState("idle");

  setInterval(pollState, 1200);

  // 双击换肤（轮换）
  let lastClick = 0;
  P.stage.addEventListener("click", (e) => {
    const now = Date.now();
    if (now - lastClick < 320) {
      lastClick = 0;
      cycleSkin();
      return;
    }
    lastClick = now;
    say(PET_TEXT[P.state] || "嗯？");
  });

  // 右键菜单
  document.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    $("menu").classList.toggle("show");
    refreshSkins().catch(() => {});
  });
  document.addEventListener("click", (e) => {
    const menu = $("menu");
    if (menu.classList.contains("show") && !menu.contains(e.target)) menu.classList.remove("show");
  });

  $("menuOpen").onclick = () => { window.open("http://127.0.0.1:8899/", "_blank"); $("menu").classList.remove("show"); };
  $("menuHide").onclick = async () => {
    await api("/api/pet/hide", { method: "POST", body: "{}" });
    $("menu").classList.remove("show");
  };
}

async function cycleSkin() {
  if (P.skins.length < 2) return;
  const i = P.skins.findIndex((s) => s.id === P.skin);
  const next = P.skins[(i + 1) % P.skins.length];
  await loadSkin(next.id);
  say(next.name);
}

boot().catch((e) => { document.body.innerHTML = `<pre style="color:#f88;font-size:10px;padding:6px">${e.message}</pre>`; });
