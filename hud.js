// zcode-devhud —— 在 ZCode 输入框内部底部显示官方「开发者工具」的 TPS 数据。
//
// 零后端：直接复用渲染层里已有的官方 zcodeAgentService.readSessionDebug（经 React fiber 取得），
// 与右侧栏「开发者工具」面板读的是同一份数据、同一套口径：
//   TPS = 输出 token ÷（请求耗时 − 首输出延迟），按单次模型请求；只含主代理（main_turn）。
//
// 显示规则：
//   · 只出现在“当前可见的会话”里——页面里可能同时挂着多个会话的输入框，只认那个真正露在外面、
//     没被任何覆盖层挡住、且主视图是会话页的输入框；设置页、切走的会话都不显示。
//   · 位置在输入框卡片底部那一行（左右两组按钮之间的空位），放不下就缩短文案，再放不下就不显示，
//     绝不遮挡按钮或对话内容。
//   · 没有数据时（应用重启后、新对话还没发消息、取数失败）显示一个“待命”占位，而不是整条消失；
//     每个会话最后一轮的数据另存一份，重启后接着显示。“新建任务”页只放“待命”占位。
//
// 加载方式：经典 <script> 或模块 import() 均可；重复加载会先卸载旧实例。
(() => {
  "use strict";
  const PREV = window.__zcodeDevHud;
  if (PREV && typeof PREV.dispose === "function") { try { PREV.dispose(); } catch (_) {} }

  const ID = "zcode-devhud";
  const VERSION = "0.3.8";
  const TICK_MS = 1000;                     // 与官方面板一致，每秒拉一次
  const RPC_TIMEOUT_MS = 2500;
  const STALE_INFLIGHT_MS = 10 * 60 * 1000;  // 悬而未决的“请求开始”超过此时长视为事件丢失
  const HIDE_AFTER_FAILS = 3;                // 连续失败达到此次数后切为占位，期间保留上一次数据防闪断
  const CLUSTER_GAP_MS = 2 * 60 * 1000;      // 兜底分组：相邻请求间隔超过它视为不同轮
  const GAP_MARGIN = 10;                     // 与两侧按钮组保持的间距
  const DRAFT_SESSION = "draft";             // “新建任务”页的输入框：会话还没创建，无数据可取
  const STORE_KEY = "zcode-devhud:last";     // localStorage：各会话最后一轮的数据，重启后接着显示
  const STORE_MAX = 40;                      // 最多记这么多会话
  const RECHECK_DEBOUNCE_MS = 120;           // 页面变化后多久内做一次“还该不该显示”的检查
  const OVERLAY_SEL = '[role="dialog"],[role="menu"],[role="listbox"],[aria-modal="true"]';
  // 命中测试里视为“控件”的元素：数据条不得压在它们身上
  const INTERACTIVE_SEL = ['button', 'a[href]', 'input', 'select', 'textarea', '[contenteditable="true"]', '[role="button"]',
    '[role="combobox"]', '[role="textbox"]', '[role="menuitem"]', '[role="option"]', '[role="switch"]', '[role="checkbox"]',
    '[role="tab"]', '[role="slider"]'].join(',');
  const SCAN_STEP = 6;                 // 逐点扫描的步长（像素）
  const MIN_SPAN = 40;                 // 小于这个宽度的空位不值得显示

  // 测试/调试用：可通过 window.__zcodeDevHudNow 固定“当前时刻”；默认取真实时间。
  const nowMs = () => (typeof window.__zcodeDevHudNow === "number" ? window.__zcodeDevHudNow : Date.now());

  const devlog = (o) => {
    try {
      if (!window.__zcodeDevHudDebug) return;
      fetch("http://127.0.0.1:7899/log", { method: "POST", body: JSON.stringify(o) }).catch(() => {});
    } catch (_) {}
  };

  let root = null, measure = null, styleEl = null, timer = 0, disposed = false;
  let busy = false, fails = 0, lastError = "", state = "hidden", savedSig = "";
  let lastHtml = "", recheckTimer = 0, observer = null;
  let ctx = null;                 // 当前绑定的会话上下文
  let lastTrace = null;           // 上次渲染用到的几何（诊断用）
  const widthCache = new Map();   // 文案 HTML → 实测宽度
  // 网络事件环形缓冲只有 100 条，长轮次里早期事件会被挤出去，所以逐次累积：
  const reqToQuery = new Map();   // requestId -> queryId
  const turnStart = new Map();    // queryId -> 本轮首个“请求开始”的时刻

  const fiberOf = (el) => {
    const k = Object.keys(el).find((x) => x.startsWith("__reactFiber$"));
    return k ? el[k] : null;
  };
  const isOverlay = (n) => !!(n && n.closest && n.closest(OVERLAY_SEL));
  // 命中测试时让 HUD 自身对指针“透明”，否则命中的永远是它自己
  const withHudIgnored = (fn) => {
    if (!root) return fn();
    const pe = root.style.pointerEvents;
    root.style.pointerEvents = "none";
    try { return fn(); } finally { root.style.pointerEvents = pe; }
  };

  // 主视图类型：沿 fiber 找 workspaceMainView（chat / settings / automations / plugin-store …）。
  // 找不到返回 ""，按会话视图对待。
  function mainViewOf(el) {
    try {
      let f = fiberOf(el.querySelector('[data-testid="v4-composer-input"]') || el);
      for (let d = 0; f && d < 220; d++, f = f.return) {
        const p = f.memoizedProps;
        if (p && typeof p === "object" && typeof p.workspaceMainView === "string") return p.workspaceMainView;
      }
    } catch (_) {}
    return "";
  }

  function readPhase(el) {
    try {
      let f = fiberOf(el.querySelector('[data-testid="v4-composer-input"]') || el);
      for (let d = 0; f && d < 220; d++, f = f.return) {
        const p = f.memoizedProps;
        if (p && typeof p === "object" && typeof p.sessionPhase === "string") return p.sessionPhase;
      }
    } catch (_) {}
    return "";
  }

  // 输入框是否真的露在外面：其正中心与底部右侧锚点命中的都必须是它自己的后代，且不在弹层里
  function uncovered(el, r) {
    return withHudIgnored(() => {
      const c = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      if (!c || !el.contains(c) || isOverlay(c)) return false;
      const a = document.elementFromPoint(r.right - 24, r.bottom - 14);
      return !!(a && el.contains(a) && !isOverlay(a));
    });
  }

  // 在页面里所有会话输入框中挑出“当前这个”
  function pickComposer() {
    const found = [];
    for (const el of document.querySelectorAll('[data-testid="v4-composer"]')) {
      const sr = el.closest("[data-session-id]");
      const sid = sr ? sr.getAttribute("data-session-id") : "";
      if (!sr || !sid) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 80 || r.height < 40) continue;                 // 没有尺寸：未挂载或 display:none
      if (el.closest('[aria-hidden="true"]')) continue;            // 被标记为隐藏的会话面板
      const view = mainViewOf(el);
      if (view && view !== "chat") continue;                    // 主视图是设置页/自动化/插件市场等，不是会话页
      if (!uncovered(el, r)) continue;                             // 被别的层盖住
      found.push({ el, sid, r, main: !!el.closest('[data-workspace-conversation-frame="true"]') });
    }
    if (!found.length) return null;
    const mains = found.filter((f) => f.main);
    const list = mains.length ? mains : found;                     // 主对话区优先（侧栏“辅助对话”也有输入框）
    return list.find((f) => f.el.contains(document.activeElement)) || list[list.length - 1];
  }

  // 沿输入框的 fiber 祖先链取得官方服务与工作区路径
  function resolveFor(target) {
    if (ctx && ctx.composer === target.el && ctx.sessionId === target.sid && nowMs() - ctx.at < 30000) return ctx;
    const input = target.el.querySelector('[data-testid="v4-composer-input"]') || target.el;
    let f = fiberOf(input), svc = null, workspacePath = "", workspaceIdentity = "";
    for (let d = 0; f && d < 160; d++, f = f.return) {
      const p = f.memoizedProps;
      if (!p || typeof p !== "object") continue;
      if (!svc && p.value && typeof p.value === "object") {
        const s = p.value.zcodeAgentService;
        if (s && typeof s.readSessionDebug === "function") svc = s;
      }
      if (!workspacePath) {
        for (const k of ["workspacePath", "workspaceAbsPath"]) {
          if (typeof p[k] === "string" && p[k].startsWith("/")) {
            workspacePath = p[k];
            // 远程工作区靠 workspaceIdentity 区分（形如 remote:server:<id>:/path）。官方面板读数据时会带上它；
            // 只传路径的话宿主找不到对应的运行时，直接报 “ZCode Agent runtime is not running.”。
            if (typeof p.workspaceIdentity === "string" && p.workspaceIdentity.trim()) workspaceIdentity = p.workspaceIdentity;
            break;
          }
        }
      }
      if (svc && workspacePath) break;
    }
    if (!svc || !workspacePath) return null;
    ctx = { composer: target.el, sessionId: target.sid, workspacePath, workspaceIdentity, svc, at: nowMs(), phase: "" };
    return ctx;
  }

  const TAGS = (h) => h.replace(/<[^>]+>/g, "").slice(0, 24);
  const fmtTps = (v) => (v == null || !isFinite(v) ? "—" : v.toFixed(1));
  const fmtTok = (n) => {
    if (n == null || !isFinite(n)) return "—";
    if (n < 1000) return String(Math.round(n));
    if (n < 1e6) return (n / 1e3).toFixed(n < 1e4 ? 1 : 0) + "k";
    return (n / 1e6).toFixed(2) + "M";
  };
  const fmtDur = (ms) => {
    if (ms == null || !isFinite(ms) || ms < 0) return "—";
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return s + "秒";
    const m = Math.floor(s / 60), r = s % 60;
    if (m < 60) return m + "分" + String(r).padStart(2, "0") + "秒";
    const h = Math.floor(m / 60);
    return h + "小时" + String(m % 60).padStart(2, "0") + "分";
  };

  // 把官方快照换算成展示模型
  function compute(res, now) {
    const rounds = Array.isArray(res && res.rounds) ? res.rounds : [];
    const net = Array.isArray(res && res.networkEntries) ? res.networkEntries : [];

    let lastStarted = null;
    const lastByReq = new Map();
    for (const e of net) {
      if (!e || !e.requestId) continue;
      if (e.queryId) reqToQuery.set(e.requestId, e.queryId);
      if (e.statusType === "model_request_started" || e.statusType === "model_retry_scheduled") lastStarted = e;
      lastByReq.set(e.requestId, e);
      if (e.statusType === "model_request_started" && e.queryId) {
        const t0 = turnStart.get(e.queryId);
        if (t0 == null || e.recordedAt < t0) turnStart.set(e.queryId, e.recordedAt);
      }
    }
    // 在途请求：最近一次“请求开始/重试”之后没有终态事件
    let inflight = null;
    if (lastStarted && lastByReq.get(lastStarted.requestId) === lastStarted && now - lastStarted.recordedAt <= STALE_INFLIGHT_MS) {
      inflight = lastStarted;
    }

    // 当前轮：优先取在途请求的 queryId，否则取最近一个已映射的请求
    let q = inflight && inflight.queryId ? inflight.queryId : "";
    if (!q) {
      for (let i = rounds.length - 1; i >= 0; i--) {
        const m = reqToQuery.get(rounds[i].requestId);
        if (m) { q = m; break; }
      }
    }
    let turn = q ? rounds.filter((r) => reqToQuery.get(r.requestId) === q) : [];
    // 兜底：映射缺失（如页面在长轮次中途才加载）时，按请求间隔取“最近一簇”
    if (!turn.length && rounds.length && !inflight) {
      let i = rounds.length - 1;
      while (i > 0 && rounds[i].recordedAt - rounds[i - 1].recordedAt <= CLUSTER_GAP_MS) i--;
      turn = rounds.slice(i);
    }

    let out = 0, genMs = 0, inTok = 0, cached = 0, hitKnown = true;
    for (const r of turn) {
      const u = r.usage || {};
      const o = u.outputTokens, g = r.generationDurationMs;
      if (typeof o === "number" && typeof g === "number" && g > 0) { out += o; genMs += g; }
      if (typeof u.inputTokens === "number" && typeof u.cachedInputTokens === "number") { inTok += u.inputTokens; cached += u.cachedInputTokens; }
      else hitKnown = false;
    }
    const last = turn.length ? turn[turn.length - 1] : null;
    const firstDone = turn.length ? net.find((e) => e && e.requestId === turn[0].requestId && e.statusType === "model_request_completed") : null;
    const running = !!inflight || ctx.phase === "running";
    const firstAt = q ? turnStart.get(q) : (turn.length ? turn[0].recordedAt : null);
    const lastEndAt = turn.length ? last.recordedAt : null;
    return {
      rounds: rounds.length, running, inflight,
      turn: {
        n: turn.length, out,
        tps: genMs > 0 ? (out * 1000) / genMs : null,
        ttftMs: firstDone && turn[0] && typeof firstDone.durationMs === "number" && typeof turn[0].generationDurationMs === "number"
          ? firstDone.durationMs - turn[0].generationDurationMs : null,
        recentTps: turn.slice(-6).map((r) => r.tokensPerSecond).filter((v) => typeof v === "number"),
        hit: hitKnown && inTok > 0 ? cached / inTok : null,
        // 本轮用时：运行中为“至今”，空闲时为首个请求开始 → 最后一个请求结束
        elapsedMs: firstAt != null ? (running ? now - firstAt : (lastEndAt != null ? lastEndAt - firstAt : null)) : null,
      },
    };
  }

  // 输入框卡片底部那一行里，左右两组按钮之间的空位。
  // 左组（＋、权限、电脑操作）与右组（模型、附件、语音、发送）各占一段固定宽度，中间是空的。
  function toolbarGap(el, r) {
    const rects = [];
    for (const b of el.querySelectorAll('button,[role="button"],[role="combobox"]')) {
      const bcr = b.getBoundingClientRect();
      if (!(bcr.width > 4 && bcr.height > 4) || bcr.top + bcr.height / 2 <= r.top + r.height * 0.55) continue;  // 只要底部那一行的
      if (b.checkVisibility && !b.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true, opacityProperty: true, visibilityProperty: true })) continue;
      rects.push(bcr);
    }
    // 兜底：找不到按钮，或分组结果明显异常（空位为负）时，按标准布局的固定留白估算
    const fallback = () => ({ leftEnd: r.left + 262, rightStart: r.right - 250, cy: r.bottom - 26 });
    if (!rects.length) return r.width >= 560 ? fallback() : null;
    const mid = r.left + r.width / 2;
    const left = rects.filter((b) => b.left + b.width / 2 < mid);
    const right = rects.filter((b) => b.left + b.width / 2 >= mid);
    const g = {
      leftEnd: left.length ? Math.max(...left.map((b) => b.right)) : r.left + 12,
      rightStart: right.length ? Math.min(...right.map((b) => b.left)) : r.right - 12,
      cy: rects.reduce((s, b) => s + b.top + b.height / 2, 0) / rects.length,
    };
    if (g.rightStart - g.leftEnd < 24 && r.width >= 560) return fallback();
    return g;
  }

  // 确定按钮行里真正空着的一段。两步，且第二步只允许“缩小”：
  //   ① 以识别到的按钮几何定出上下界——不管这些按钮此刻能不能被命中测试碰到，只要看得见就不能盖；
  //   ② 在上下界之内做逐点命中测试，把确实被别的控件占据的部分剔掉（有些控件在不同宽度下
  //      不会被识别成按钮）。
  // 这两步是让空位计算更稳妥的防线。2026-11-28 真机上“数据条压到按钮”的真正原因并不在这里，
  // 而是测量文案宽度时写动了显示元素（见 build 里的说明）。
  function freeSpan(el, g) {
    const floorLeft = g.leftEnd + GAP_MARGIN;
    return withHudIgnored(() => {
      const clearAt = (x) => {
        for (const y of [g.cy - 6, g.cy, g.cy + 6]) {
          const hit = document.elementsFromPoint(x, y)[0];
          if (!hit || !el.contains(hit) || hit.closest(INTERACTIVE_SEL)) return false;
        }
        return true;
      };
      let right = g.rightStart - GAP_MARGIN;
      for (let i = 0; i < 300 && right > floorLeft + MIN_SPAN && !clearAt(right); i++) right -= SCAN_STEP;
      if (!clearAt(right)) return null;
      let left = right;
      for (let i = 0; i < 300 && left - SCAN_STEP >= floorLeft && clearAt(left - SCAN_STEP); i++) left -= SCAN_STEP;
      return right - left >= MIN_SPAN ? { left, right } : null;
    });
  }

  function build() {
    if (root) return;
    styleEl = document.createElement("style");
    const BASE = "position:fixed;left:0;top:0;display:flex;align-items:center;gap:5px;padding:0 2px;white-space:nowrap;",
      FONT = "font:12px/18px -apple-system,BlinkMacSystemFont,'PingFang SC','Helvetica Neue',sans-serif;font-variant-numeric:tabular-nums;user-select:none;";
    styleEl.textContent = [
      "#" + ID + "{" + BASE + "z-index:2147483000;cursor:default;" + FONT + "color:var(--color-foreground-subtle,#8a8a8a);opacity:0;transition:opacity .15s}",
      "#" + ID + "-measure{" + BASE + FONT + "color:var(--color-foreground-subtle,#8a8a8a);visibility:hidden;pointer-events:none}",
      "#" + ID + ".on{opacity:1}",
      "#" + ID + " i{width:6px;height:6px;border-radius:50%;background:currentColor;opacity:.45}",
      "#" + ID + ".run i{background:#f59e0b;opacity:1;animation:" + ID + "-pulse 1s ease-in-out infinite}",
      "#" + ID + " b,#" + ID + "-measure b{font-weight:600}",
      "#" + ID + " s,#" + ID + "-measure s{text-decoration:none;opacity:.5;margin:0 1px}",
      "@keyframes " + ID + "-pulse{50%{opacity:.25}}",
    ].join("");
    root = document.createElement("div");
    root.id = ID;
    root.lang = "zh-CN";
    // 专门的测量元素：量文案宽度时绝不动正在显示的那个（曾因把较宽的文案写进显示元素去测量、
    // 而最终选中的文案又与上一秒相同没有重写，结果屏幕上留下的是较宽的那一档，压到了按钮上）
    measure = document.createElement("div");
    measure.id = ID + "-measure";
    measure.lang = "zh-CN";
    (document.body || document.documentElement).appendChild(measure);
    (document.body || document.documentElement).appendChild(styleEl);
    (document.body || document.documentElement).appendChild(root);
    window.addEventListener("resize", scheduleRecheck, { passive: true });
    if (typeof MutationObserver === "function" && document.body) {
      // 页面一有变化（打开设置页、切换会话、弹出覆盖层）就尽快复核“还该不该显示”
      observer = new MutationObserver((muts) => {
        for (const m of muts) {
          if ((root && (m.target === root || (root.contains && root.contains(m.target))))
            || (measure && (m.target === measure || (measure.contains && measure.contains(m.target))))) continue; // 忽略 HUD 自己的改动
          scheduleRecheck();
          return;
        }
      });
      observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-hidden", "class", "style"] });
    }
  }

  function hide() {
    state = "hidden";
    if (!root) return;
    root.classList.remove("on");
    root.classList.remove("run");
  }

  function scheduleRecheck() {
    if (disposed || recheckTimer) return;
    recheckTimer = setTimeout(() => { recheckTimer = 0; recheck(); }, RECHECK_DEBOUNCE_MS);
  }

  function recheck() {
    if (disposed || !root || !root.classList.contains("on")) return;
    let keep = false;
    try {
      const t = pickComposer();
      keep = !!(t && ctx && t.el === ctx.composer && t.sid === ctx.sessionId);
    } catch (_) {}
    if (!keep) hide();
  }

  // ---- 重启后接着显示 ----------------------------------------------------------
  // 官方的记录只在内存里，应用一重启就清空。这里把每个会话“最后一轮”的数据另存一份到 localStorage，
  // 重启后先接着显示它；新对话一旦有了实时数据，就会被实时数据取代。
  function loadLast(sessionId) {
    try {
      const all = JSON.parse(localStorage.getItem(STORE_KEY) || "{}");
      const s = all[sessionId];
      return s && s.turn && s.turn.n > 0 ? s : null;
    } catch (_) { return null; }
  }
  function saveLast(sessionId, t) {
    try {
      const all = JSON.parse(localStorage.getItem(STORE_KEY) || "{}");
      all[sessionId] = { at: nowMs(), turn: { n: t.n, out: t.out, tps: t.tps, ttftMs: t.ttftMs, hit: t.hit, elapsedMs: t.elapsedMs, recentTps: t.recentTps } };
      for (const k of Object.keys(all).sort((a, b) => (all[b].at || 0) - (all[a].at || 0)).slice(STORE_MAX)) delete all[k];
      localStorage.setItem(STORE_KEY, JSON.stringify(all));
    } catch (_) {}
  }

  const lead = "<i></i>";
  const join = (parts) => lead + parts.filter(Boolean).join("<s>·</s>");
  const TOOLTIP_SOURCE = "数据来自官方「开发者工具」的 Token 调试，仅含主代理请求";

  // 把文案放进按钮行的空位：由宽到窄逐档试，都放不下就隐藏。返回是否显示了。
  function place(variants) {
    const r = ctx.composer.getBoundingClientRect();
    const g = toolbarGap(ctx.composer, r);
    if (!g) { hide(); return false; }
    const span = freeSpan(ctx.composer, g);       // 实测空位（已逐点确认不落在任何控件上）
    if (!span) { hide(); return false; }
    const avail = span.right - span.left;
    lastTrace = { t: nowMs(), card: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
      est: { leftEnd: Math.round(g.leftEnd), rightStart: Math.round(g.rightStart), cy: Math.round(g.cy) },
      span: { left: Math.round(span.left), right: Math.round(span.right) }, avail: Math.round(avail), widths: {} };
    let html = null;
    for (const v of variants) {
      let w = widthCache.get(v);
      if (w === undefined) {
        if (widthCache.size >= 400) widthCache.clear();
        measure.innerHTML = v; w = measure.offsetWidth; widthCache.set(v, w);
      }
      lastTrace.widths[TAGS(v)] = w;
      if (w <= avail) { html = v; break; }
    }
    if (!html) { hide(); return false; }          // 连最小的一档都放不下：宁可不显示，也不遮挡控件
    if (html !== lastHtml) { root.innerHTML = html; lastHtml = html; }
    if (root.offsetWidth > avail + 1) { hide(); return false; }   // 硬保险：实际宽度超过空位就不显示
    root.style.top = Math.round(g.cy - root.offsetHeight / 2) + "px";
    root.style.left = Math.round(span.right - root.offsetWidth) + "px";
    return true;
  }

  // 没有可显示的数据时放的占位，让数据条不至于整条消失——否则应用重启后、新对话里会觉得“速率条不见了”。
  // kind：draft（“新建任务”页，会话还没创建）| empty（有会话，但这次运行里还没有数据）| error（取数失败）
  function standby(kind) {
    const running = kind === "error" && ctx.phase === "running";
    const variants = running ? [join(["运行中", "暂无速率"]), join(["运行中"])]
      : [join(["待命", "发送消息后显示速率"]), join(["待命"])];
    if (!place(variants)) return;
    root.title = [TOOLTIP_SOURCE,
      kind === "draft" ? "新对话还没开始：发出第一条消息后显示速率"
        : kind === "error" ? "暂时取不到数据：" + (lastError || "未知错误")
          : "这次运行里本会话还没有数据（应用重启后记录会清空）：发出消息后显示速率",
    ].join("\n");
    root.classList.toggle("run", running);
    root.classList.add("on");
    state = "standby:" + kind;
  }

  function render(vm) {
    let t = vm.turn;
    const now = nowMs();
    // 一轮结束后把这一轮的数据另存一份（内容没变就不重复写）
    if (!vm.running && t.n > 0) {
      const sig = ctx.sessionId + "|" + t.n + "|" + t.out + "|" + Math.round(t.elapsedMs || 0);
      if (sig !== savedSig) { saveLast(ctx.sessionId, t); savedSig = sig; }
    }
    const live = vm.rounds > 0 || vm.running;     // 这次运行里有实时数据
    let restored = false;
    if (!live) {
      const s = loadLast(ctx.sessionId);          // 重启后：先接着显示重启前最后一轮的数据
      if (s) { t = s.turn; restored = true; }
    }
    if (!live && !restored) { standby("empty"); return; }
    const status = vm.running
      ? "运行中 " + fmtDur(t.elapsedMs != null ? t.elapsedMs : vm.inflight ? now - vm.inflight.recordedAt : 0)
      : (t.n && t.elapsedMs != null ? "用时 " + fmtDur(t.elapsedMs) : "");
    const full = t.n
      ? join([status, "TPS <b>" + fmtTps(t.tps) + "</b>", "本轮 " + t.n + " 次", "输出 " + fmtTok(t.out) + " tok",
        t.hit != null ? "命中 " + (t.hit * 100).toFixed(1) + "%" : ""])
      : join([status, "首个请求进行中"]);
    // 由宽到窄的文案：完整 → 精简 → 只留速度 → 只留数字。运行状态由呼吸点表示，
    // 这样窗口较窄、按钮之间空位不大时也还能看到数字。
    const variants = t.n
      ? [full,
        join([status, "TPS <b>" + fmtTps(t.tps) + "</b>", "本轮 " + t.n + " 次"]),
        join(["<b>" + fmtTps(t.tps) + "</b> tok/s"]),
        join(["<b>" + fmtTps(t.tps) + "</b>"])]
      : [full, join([status])];
    if (!place(variants)) return;
    root.title = [TOOLTIP_SOURCE,
      "TPS = 输出 token ÷（请求耗时 − 首输出延迟），本轮按总输出 ÷ 总生成耗时计算",
      restored ? "应用重启前最后一轮的数据" : "",
      t.ttftMs != null ? "本轮首个请求的首输出延迟 " + fmtDur(t.ttftMs) : "",
      t.recentTps && t.recentTps.length > 1 ? "最近几次 TPS：" + t.recentTps.map(fmtTps).join("，") : "",
    ].filter(Boolean).join("\n");
    root.classList.toggle("run", vm.running);
    root.classList.add("on");
    state = restored ? "restored" : "data";
  }

  // 渲染前确认它仍然露在外面（等待期间可能打开了设置页等）
  const stillExposed = (c) => {
    try {
      const v = mainViewOf(c.composer);
      return !(v && v !== "chat") && uncovered(c.composer, c.composer.getBoundingClientRect());
    } catch (_) { return false; }
  };

  async function tick() {
    if (disposed || busy || document.visibilityState !== "visible") return;
    let target = null;
    try { target = pickComposer(); } catch (_) { target = null; }
    if (!target) { ctx = null; hide(); return; }
    const switched = !ctx || ctx.composer !== target.el || ctx.sessionId !== target.sid;
    if (switched) { hide(); fails = 0; }           // 换了会话：先把旧数据清掉，等新会话的数据回来再显示
    const c = resolveFor(target);
    if (!c) { hide(); return; }
    if (c.sessionId === DRAFT_SESSION) {           // “新建任务”页：会话还没创建，无数据可取，只放占位
      c.phase = "";
      build();
      if (stillExposed(c)) standby("draft");
      return;
    }
    busy = true;
    try {
      // 调试用：window.__zcodeDevHudDebugSession / __zcodeDevHudDebugWorkspace 可强制读取指定会话的数据
      const args = {
        workspacePath: window.__zcodeDevHudDebugWorkspace || c.workspacePath,
        sessionId: window.__zcodeDevHudDebugSession || c.sessionId,
      };
      if (c.workspaceIdentity && !window.__zcodeDevHudDebugWorkspace) args.workspaceIdentity = c.workspaceIdentity;
      const res = await Promise.race([
        c.svc.readSessionDebug(args),
        new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), RPC_TIMEOUT_MS)),
      ]);
      if (disposed || c !== ctx) return;           // 等待期间会话又变了：丢弃过期结果，绝不串台
      fails = 0; lastError = "";
      build();
      c.phase = readPhase(c.composer);
      if (!stillExposed(c)) { hide(); return; }
      const vm = compute(res, nowMs());
      render(vm);
      devlog(vm);
    } catch (e) {
      if (disposed || c !== ctx) return;
      lastError = String((e && e.message) || e).slice(0, 160);
      // 取不到数据（如会话运行时还没就绪）：前几次保留上一次画面防闪断，连续失败达标后改为占位；不自毁
      if (++fails >= HIDE_AFTER_FAILS) {
        build();
        c.phase = readPhase(c.composer);
        if (stillExposed(c)) standby("error");
      }
    } finally {
      busy = false;
    }
  }

  // 诊断（开发用）：控制台执行 copy(__zcodeDevHud.debug()) 可把结果拷到剪贴板。
  // 列出页面里每个会话输入框被采用/被排除的原因，以及空位与按钮的几何信息。
  const describe = (n) => {
    if (!n) return null;
    let cls = "";
    try { cls = String(n.className && n.className.baseVal !== undefined ? n.className.baseVal : n.className || "").slice(0, 60); } catch (_) {}
    const role = n.getAttribute ? n.getAttribute("role") : null;
    return n.tagName + (n.id ? "#" + n.id : "") + (cls ? "." + cls.split(/\s+/).join(".") : "") + (role ? "[role=" + role + "]" : "");
  };
  const roundRect = (r) => [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)];
  function debug() {
    const out = { version: VERSION, hud: null, ctx: null, candidates: [] };
    if (root) out.hud = { style: root.getAttribute("style"), w: root.offsetWidth, h: root.offsetHeight, shown: root.classList.contains("on"), running: root.classList.contains("run"), state, fails, lastError, text: root.textContent };
    if (ctx) out.ctx = { sessionId: ctx.sessionId, workspacePath: ctx.workspacePath, workspaceIdentity: ctx.workspaceIdentity, phase: ctx.phase };
    out.lastTrace = lastTrace;
    try {
      for (const el of document.querySelectorAll('[data-testid="v4-composer"]')) {
        const sr = el.closest("[data-session-id]");
        const r = el.getBoundingClientRect();
        const view = mainViewOf(el);
        const c = { sid: sr ? sr.getAttribute("data-session-id") : "", rect: roundRect(r), view, ariaHidden: !!el.closest('[aria-hidden="true"]'),
          mainFrame: !!el.closest('[data-workspace-conversation-frame="true"]'), reasons: [] };
        if (!sr || !c.sid) c.reasons.push("no-session");
        if (r.width < 80 || r.height < 40) c.reasons.push("no-size");
        if (c.ariaHidden) c.reasons.push("aria-hidden");
        if (view && view !== "chat") c.reasons.push("view:" + view);
        if (!c.reasons.length && !uncovered(el, r)) {
          c.reasons.push("covered");
          withHudIgnored(() => {
            c.hitCenter = describe(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
            c.hitAnchor = describe(document.elementFromPoint(r.right - 24, r.bottom - 14));
          });
        }
        if (!c.reasons.length) {
          const g = toolbarGap(el, r);
          c.gap = g ? { leftEnd: Math.round(g.leftEnd), rightStart: Math.round(g.rightStart), avail: Math.round(g.rightStart - g.leftEnd - 2 * GAP_MARGIN) } : null;
          c.buttons = [...el.querySelectorAll('button,[role="button"],[role="combobox"]')].map((b) => b.getBoundingClientRect()).filter((b) => b.width > 4 && b.height > 4).map(roundRect);
          const sp = g ? freeSpan(el, g) : null;
          c.span = sp ? { left: Math.round(sp.left), right: Math.round(sp.right), avail: Math.round(sp.right - sp.left) } : null;
        }
        out.candidates.push(c);
      }
    } catch (e) { out.error = String(e); }
    return JSON.stringify(out);
  }

  function dispose() {
    disposed = true;
    clearInterval(timer);
    clearTimeout(recheckTimer);
    window.removeEventListener("resize", scheduleRecheck);
    if (observer) observer.disconnect();
    if (root) root.remove();
    if (measure) measure.remove();
    if (styleEl) styleEl.remove();
    root = measure = styleEl = observer = null;
    if (window.__zcodeDevHud && window.__zcodeDevHud.dispose === dispose) delete window.__zcodeDevHud;
  }

  window.__zcodeDevHud = { dispose, tick, debug, version: VERSION };
  build();
  tick();
  timer = setInterval(tick, TICK_MS);
})();
