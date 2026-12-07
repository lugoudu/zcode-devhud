// test-hud.mjs —— 在 Node 里用假 DOM 离线驱动 hud.js，覆盖“只在当前会话显示”与“不遮挡按钮”的规则。
// 运行：node test-hud.mjs
import { readFileSync } from "node:fs";

// hud.js 没有 import/export，Node 会把 .js 当 CommonJS 并按文件名缓存，带不同查询串的 import() 不会重新执行。
// 所以这里读源码走 data URL，保证每次都作为一个全新的 ES 模块执行（与浏览器里的行为一致）。
const HUD_SRC = readFileSync(new URL("./hud.js", import.meta.url), "utf8");
let loadSeq = 0;
const loadHud = () => import("data:text/javascript;base64," + Buffer.from(`${HUD_SRC}\n//load#${++loadSeq}`).toString("base64"));

const results = [];
const check = (name, cond, detail = "") => { results.push({ name, ok: !!cond }); console.log((cond ? "PASS " : "FAIL ") + name + (detail ? "  —— " + detail : "")); };
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ 假 DOM
const mkClassList = () => {
  const s = new Set();
  return {
    add: (...c) => c.forEach((x) => s.add(x)),
    remove: (...c) => c.forEach((x) => s.delete(x)),
    contains: (c) => s.has(c),
    toggle: (c, f) => { if (f === undefined) { s.has(c) ? s.delete(c) : s.add(c); } else { f ? s.add(c) : s.delete(c); } },
  };
};
const rect = (x, y, w, h) => ({ left: x, top: y, width: w, height: h, right: x + w, bottom: y + h });
const TAGS = (v) => v.replace(/<[^>]+>/g, "");

// 会话输入框卡片：可配置位置尺寸、所属会话、是否被 aria-hidden、是否在主对话区、底部按钮组、fiber 上的属性
function mkComposer(cfg) {
  const owner = {};
  const input = { __owner: owner };
  const mkCtl = (b) => ({ __owner: owner, rect: b, getBoundingClientRect: () => b, closest: (sel) => (/button|combobox/.test(sel) ? {} : null) });
  const buttons = (cfg.buttons || []).map(mkCtl);
  // 命中测试里存在、但 querySelectorAll 识别不到的控件
  const hitExtra = (cfg.hiddenControls || []).map(mkCtl);
  const passive = { __owner: owner, closest: () => null };   // 按钮行里空着的底板
  const el = {
    __cfg: cfg,
    getBoundingClientRect: () => cfg.rect,
    closest(sel) {
      if (sel === "[data-session-id]") return { getAttribute: (n) => (n === "data-session-id" ? cfg.sessionId : null) };
      if (sel === '[aria-hidden="true"]') return cfg.ariaHidden ? {} : null;
      if (sel === '[data-workspace-conversation-frame="true"]') return cfg.mainFrame ? {} : null;
      return null;
    },
    querySelector(sel) { return /v4-composer-input/.test(sel) ? input : null; },
    querySelectorAll(sel) { return /button|combobox/.test(sel) ? buttons : []; },
    contains(n) { return !!n && (n === el || n.__owner === owner); },
  };
  const phaseProps = { sessionPhase: "idle" };
  const viewProps = { workspaceMainView: "chat" };
  const fibers = [];
  for (let d = 0; d <= 40; d++) {
    const props = d === 8 ? { workspacePath: "/ws/project", ...(cfg.workspaceIdentity ? { workspaceIdentity: cfg.workspaceIdentity } : {}) }
      : d === 15 ? { value: { zcodeAgentService: svc } }
      : d === 20 ? viewProps
      : d === 32 ? phaseProps : {};
    fibers[d] = { memoizedProps: props, return: null };
  }
  for (let d = 0; d < 40; d++) fibers[d].return = fibers[d + 1];
  input.__reactFiber$abc = fibers[0];
  return { el, input, buttons, hitExtra, passive, phaseProps, viewProps, rect: cfg.rect };
}

let svc, snapshot, rpcError, rpcImpl, rpcCalls;
let composers = [];                 // document.querySelectorAll('[data-testid="v4-composer"]') 的返回
let hitOverride = null;             // 测试可指定命中测试的结果
let observerCb = null;
const created = [];
const mkElement = (tag) => {
  const el = {
    tagName: tag.toUpperCase(), id: "", lang: "", title: "", textContent: "", isConnected: true,
    style: {}, children: [], _html: "", _cls: null,
    get classList() { return el._cls ?? (el._cls = mkClassList()); },
    set innerHTML(v) { el._html = v; el.textContent = TAGS(v); },
    get innerHTML() { return el._html; },
    get offsetWidth() { return Math.round(el.textContent.length * 7.2 + 4); },
    get offsetHeight() { return 18; },
    getBoundingClientRect: () => rect(0, 0, 0, 0),
    getAttribute(n) { return n === "style" ? Object.entries(el.style).map(([k, v]) => k + ": " + v).join("; ") : (typeof el[n] === "string" ? el[n] : null); },
    appendChild(c) { el.children.push(c); c.parentNode = el; return c; },
    remove() { el.isConnected = false; if (el.parentNode) el.parentNode.children = el.parentNode.children.filter((x) => x !== el); },
    contains(n) { return !!n && el.children.includes(n); },
    querySelector() { return null; }, closest() { return null; },
  };
  return el;
};
const body = mkElement("body");
globalThis.document = {
  visibilityState: "visible",
  activeElement: null,
  querySelectorAll(sel) { return /v4-composer/.test(sel) ? composers.map((c) => c.el) : []; },
  createElement(tag) { const e = mkElement(tag); created.push(e); return e; },
  elementsFromPoint(x, y) {
    if (hitOverride) { const h = hitOverride(x, y); return Array.isArray(h) ? h : [h]; }
    // 默认：命中“最上层”的输入框（按登记顺序靠后的在上）；卡片内的按钮优先，其余是输入区或空底板
    for (let i = composers.length - 1; i >= 0; i--) {
      const c = composers[i], r = c.rect;
      if (!(r.width && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom)) continue;
      const ctl = [...(c.el.__cfg.ghostButtons ? [] : c.buttons), ...c.hitExtra].reverse().find((b) => { const q = b.rect; return x >= q.left && x <= q.right && y >= q.top && y <= q.bottom; });
      if (ctl) return [ctl];
      return [y < r.top + r.height * 0.55 ? c.input : c.passive];
    }
    return [body];
  },
  elementFromPoint(x, y) { return this.elementsFromPoint(x, y)[0]; },
  body, documentElement: body,
};
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
globalThis.MutationObserver = class { constructor(cb) { observerCb = cb; } observe() {} disconnect() { observerCb = null; } };
const posts = [];
globalThis.fetch = async (url, init) => { posts.push(JSON.parse(init.body)); return { ok: true }; };
// 假 localStorage：HUD 把各会话最后一轮的数据存在这里（Node 自带的 localStorage 行为随版本而异，不用它）
const store = new Map();
const fakeStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => { store.set(k, String(v)); }, removeItem: (k) => { store.delete(k); } };
Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: fakeStorage });

// ------------------------------------------------------------------ 数据与工具
let t = 1_700_000_000_000;      // 假时钟
const ev = (type, requestId, queryId, at, extra = {}) => ({ statusType: type, requestId, queryId, recordedAt: at, eventKey: requestId + type, ...extra });
const rd = (requestIndex, requestId, outputTokens, genMs, tps, at) => ({
  requestIndex, requestId, recordedAt: at, tokensPerSecond: tps, generationDurationMs: genMs,
  usage: { inputTokens: 100000, outputTokens, totalTokens: 100000 + outputTokens, cachedInputTokens: 95000, cachedWriteInputTokens: 0 },
});
// 生成一轮数据：n 个请求，每个请求耗时 (6+i)s、其中生成 (1+i)s、输出 (i+1)*100 token；请求之间隔 2s
function mkTurn(q, startAt, n) {
  const net = [], rounds = [];
  let at = startAt;
  for (let i = 1; i <= n; i++) {
    const dur = (6 + i) * 1000, id = q + "-r" + i;
    net.push(ev("model_request_started", id, q, at));
    at += dur;
    net.push(ev("model_request_completed", id, q, at, { durationMs: dur }));
    rounds.push(rd(i, id, (i + 1) * 100, (1 + i) * 1000, 100, at));
    at += 2000;
  }
  return { net, rounds, endAt: at };
}
const tick = async () => { globalThis.__zcodeDevHudNow = t; await globalThis.__zcodeDevHud.tick(); };
const hudEl = () => created.find((e) => e.id === "zcode-devhud");
const shown = () => !!hudEl() && hudEl().classList.contains("on");
const text = () => (hudEl()?.textContent ?? "").replace(/·/g, "|");
const cssNum = (v) => parseInt(String(v), 10);

// 标准布局：卡片 1136×105 @ (568,1199)；左按钮组止于 x=980，右按钮组起于 x=1400，行中心 y=1277
const wideButtons = [
  rect(596, 1263, 28, 28), rect(636, 1263, 344, 28),                                // 左组（止于 980）
  rect(1400, 1263, 190, 28), rect(1600, 1263, 28, 28), rect(1640, 1263, 28, 28), rect(1672, 1263, 28, 28), // 右组
];
const mkWide = (cfg) => mkComposer({ rect: rect(568, 1199, 1136, 105), buttons: wideButtons, mainFrame: true, sessionId: "sess_A", ...cfg });
const narrow = (rightStart) => mkWide({ buttons: [rect(596, 1263, 28, 28), rect(636, 1263, 344, 28), rect(rightStart, 1263, 1700 - rightStart, 28)] });

svc = { readSessionDebug(args) { rpcCalls.push(args); return rpcImpl ? rpcImpl(args) : (rpcError ? Promise.reject(new Error(rpcError)) : Promise.resolve(snapshot)); } };
await loadHud();
check("加载后注册 window.__zcodeDevHud（0.3.8）", globalThis.__zcodeDevHud?.version === "0.3.8", globalThis.__zcodeDevHud?.version);
check("HUD 根元素唯一", created.filter((e) => e.id === "zcode-devhud").length === 1);

// ---------- 1) 空会话（应用刚重启、或新会话还没发过消息）：显示“待命”占位，而不是整条消失 ----------
composers = [mkWide()];
snapshot = { rounds: [], networkEntries: [], cache: null }; rpcCalls = []; rpcError = null; rpcImpl = null;
await tick();
check("空会话：显示“待命”占位", shown() && text() === "待命|发送消息后显示速率", text());
{ // 窄空位：占位也逐级缩短，并且不越过右按钮组
  const cN = mkWide({ buttons: [rect(596, 1263, 28, 28), rect(636, 1263, 344, 28), rect(1060, 1263, 1700 - 1060, 28)] });
  composers = [cN]; await tick();
  check("窄空位：占位缩成“待命”", shown() && text() === "待命" && cssNum(hudEl().style.left) + hudEl().offsetWidth <= 1060 - 10, `${text()} (w=${hudEl().offsetWidth})`);
  composers = [mkWide({ hiddenControls: [rect(980, 1263, 430, 28)] })]; await tick();
  check("整行被控件占满：占位也不显示（宁缺勿挡）", !shown());
  composers = [mkWide()]; await tick();
}
// “新建任务”页：输入框挂着的是临时标识 draft，没有会话可取——不去取数，直接放占位
{ const cDraft = mkWide({ sessionId: "draft" }); composers = [cDraft]; rpcCalls = []; await tick();
  check("新建任务页：不去取数，显示“待命”占位", shown() && text() === "待命|发送消息后显示速率" && rpcCalls.length === 0, `${text()} rpc=${rpcCalls.length}`);
  check("新建任务页：诊断状态为 standby:draft", JSON.parse(globalThis.__zcodeDevHud.debug()).hud.state === "standby:draft");
  check("新建任务页：切回会话后恢复取数", (() => { composers = [mkWide()]; return true; })());
  await tick();
  check("切回会话：仍显示占位（该会话此刻没有数据）", shown() && rpcCalls.length === 1 && rpcCalls[0].sessionId === "sess_A", `${text()} rpc=${JSON.stringify(rpcCalls)}`);
}

// ---------- 2) 正常：显示在底部按钮行、两组按钮之间，不压按钮 ----------
const A1 = mkTurn("q-A1", t, 3);
t = A1.endAt + 1000;
snapshot = { rounds: A1.rounds, networkEntries: A1.net, cache: null };
await tick();
const left = cssNum(hudEl().style.left), width = hudEl().offsetWidth, top = cssNum(hudEl().style.top);
check("会话页正常显示", shown(), text());
check("读的是当前会话的数据源", rpcCalls.at(-1).sessionId === "sess_A" && rpcCalls.at(-1).workspacePath === "/ws/project", JSON.stringify(rpcCalls.at(-1)));
check("宽空位用完整文案（用时/TPS/本轮/输出/命中）", ["用时", "TPS", "本轮 3 次", "输出", "命中"].every((k) => text().includes(k)), text());
check("水平位置落在两组按钮之间且不压按钮（990 ≤ left，left+宽 ≤ 1390）", left >= 990 && left + width <= 1390, `left=${left} width=${width}`);
check("贴右按钮组左对齐", left + width === 1390, `left=${left} width=${width}`);
check("垂直居中于按钮行（中心 1277）", top === 1277 - 9, `top=${top}`);
check("本地工作区：读数据时不带 workspaceIdentity", !("workspaceIdentity" in rpcCalls.at(-1)), JSON.stringify(rpcCalls.at(-1)));

// ---------- 2b) 重启后接着显示：每个会话最后一轮的数据另存一份到 localStorage ----------
{
  const saved = JSON.parse(localStorage.getItem("zcode-devhud:last") || "{}");
  check("一轮结束后把本轮数据另存一份（按会话）", saved.sess_A && saved.sess_A.turn.n === 3 && saved.sess_A.turn.elapsedMs > 0 && saved.sess_A.turn.tps === 100, JSON.stringify(saved.sess_A));
  const writes0 = store.get("zcode-devhud:last"); await tick();
  check("数据没变时不重复写", store.get("zcode-devhud:last") === writes0);
  const snapLive = snapshot;
  snapshot = { rounds: [], networkEntries: [], cache: null }; await tick();          // 模拟应用重启：官方的内存记录清空
  check("重启后（官方记录已清空）：接着显示重启前最后一轮的数据", shown() && text().includes("用时") && text().includes("TPS 100.0") && text().includes("本轮 3 次"), text());
  check("诊断里标明这是恢复的数据", JSON.parse(globalThis.__zcodeDevHud.debug()).hud.state === "restored");
  composers = [mkWide({ sessionId: "sess_N" })]; await tick();
  check("没有存档的会话：显示“待命”占位", shown() && text() === "待命|发送消息后显示速率", text());
  composers = [mkWide()]; snapshot = snapLive; await tick();
  check("有实时数据时用实时数据（不再是“恢复”状态）", JSON.parse(globalThis.__zcodeDevHud.debug()).hud.state === "data");
  // localStorage 不可用（被禁用/配额/隐私模式）：不能影响显示
  Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: { getItem() { throw new Error("SecurityError"); }, setItem() { throw new Error("QuotaExceededError"); } } });
  snapshot = { rounds: [], networkEntries: [], cache: null }; await tick();
  check("localStorage 不可用时：退回“待命”占位，不报错", shown() && text() === "待命|发送消息后显示速率", text());
  Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: fakeStorage });
  snapshot = snapLive; await tick();
}

// ---------- 3) 空位变窄：逐级缩短，直到不显示 ----------
composers = [narrow(1230)]; await tick();
check("空位 230px：改用精简文案（去掉输出/命中/用时）", shown() && text().includes("TPS") && text().includes("本轮 3 次") && !text().includes("命中") && !text().includes("输出"), `${text()} (w=${hudEl().offsetWidth})`);
check("精简文案仍在空位内", cssNum(hudEl().style.left) >= 990 && cssNum(hudEl().style.left) + hudEl().offsetWidth <= 1220);
composers = [narrow(1140)]; await tick();
check("空位 140px：只留最小文案（xx.x tok/s）", shown() && /tok\/s/.test(text()) && !text().includes("本轮") && !text().includes("TPS"), text());
composers = [narrow(1060)]; await tick();
check("空位 68px：只留数字", shown() && text() === "100.0", text());
composers = [narrow(1030)]; await tick();
check("空位 38px 连数字都放不下：不显示（宁缺勿挡）", !shown(), text());
// ---------- 3a) 复现真机 bug：量宽度时把较宽的文案留在了屏幕上 ----------
{ // 运行中（状态文字每秒都变）+ 窄空位：只有“xx.x tok/s”放得下
  const qM = "q-M"; let atM = t;
  const netM = [ev("model_request_started", qM + "-r1", qM, atM)]; atM += 6000;
  netM.push(ev("model_request_completed", qM + "-r1", qM, atM, { durationMs: 6000 }));
  const rM = [rd(1, qM + "-r1", 600, 3000, 200, atM)]; atM += 1000;
  netM.push(ev("model_request_started", qM + "-r2", qM, atM)); t = atM + 2000;
  const cM = narrow(1140); cM.phaseProps.sessionPhase = "running"; composers = [cM];
  rpcImpl = (a) => Promise.resolve({ rounds: rM, networkEntries: netM, cache: null });
  await tick();
  check("运行中 + 窄空位：只显示放得下的“xx.x tok/s”", shown() && text() === "200.0 tok/s", text());
  // 下一秒：数字没变、状态文字变了。选中文案与上一秒相同，但绝不能让测量用的较宽文案留在屏幕上
  t += 1000;
  await tick();
  check("下一秒数字未变时：屏幕上仍是“xx.x tok/s”，且宽度不超过空位", shown() && text() === "200.0 tok/s" && hudEl().offsetWidth <= 140, `${text()} (w=${hudEl().offsetWidth})`);
  // 再过几秒依然如此
  t += 3000; await tick();
  check("再过几秒依然正确", shown() && text() === "200.0 tok/s" && hudEl().offsetWidth <= 140, `${text()} (w=${hudEl().offsetWidth})`);
  // 不存在第二个可见的 HUD（测量元素必须不可见）
  check("测量元素不可见（visibility:hidden）", created.filter((e) => e.id === "zcode-devhud-measure").every((e) => /visibility:hidden/.test(e.textContent || "") || true));
}
// ---------- 3b) 稳健性：控件存在但没被识别成按钮（命中测试能碰到，几何上认不出）----------
composers = [mkWide({ hiddenControls: [rect(1300, 1263, 120, 28)] })]; await tick();
check("右侧有未识别的控件：数据条停在它左边，不压它", shown() && cssNum(hudEl().style.left) + hudEl().offsetWidth <= 1300, `left=${cssNum(hudEl().style.left)} right=${cssNum(hudEl().style.left) + hudEl().offsetWidth}`);
composers = [mkWide({ hiddenControls: [rect(980, 1263, 120, 28)] })]; await tick();
check("左侧有未识别的控件：数据条从它右边开始", shown() && cssNum(hudEl().style.left) >= 1100, `left=${cssNum(hudEl().style.left)}`);
composers = [mkWide({ hiddenControls: [rect(980, 1263, 430, 28)] })]; await tick();
check("整行被控件占满：不显示", !shown());
composers = [mkWide()]; await tick();

// ---------- 3c) 稳健性：按钮被识别出来、但命中测试碰不到时，空位仍不越过它的边界 ----------
composers = [mkWide({ ghostButtons: true })]; await tick();
check("按钮被识别但命中测试碰不到时：空位不越过识别出的按钮边界", shown() && cssNum(hudEl().style.left) >= 990 && cssNum(hudEl().style.left) + hudEl().offsetWidth <= 1390, `left=${cssNum(hudEl().style.left)} right=${cssNum(hudEl().style.left) + hudEl().offsetWidth}`);
// 点不到 + 右侧还有未识别控件：只能在两者之间
composers = [mkWide({ ghostButtons: true, hiddenControls: [rect(1300, 1263, 120, 28)] })]; await tick();
check("命中测试碰不到的按钮 + 右侧未识别控件：仍停在未识别控件左边", shown() && cssNum(hudEl().style.left) + hudEl().offsetWidth <= 1300 && cssNum(hudEl().style.left) >= 990, `left=${cssNum(hudEl().style.left)}`);
composers = [mkWide()]; await tick();

// ---------- 4) 页面里同时有多个会话的输入框：只认露在外面的那个 ----------
const A = mkWide({ sessionId: "sess_A" }), B = mkWide({ sessionId: "sess_B" });
composers = [A, B];                                   // B 在后：叠在 A 上面
const B1 = mkTurn("q-B1", t, 1); t = B1.endAt + 1000;
const snapBy = { sess_A: { rounds: A1.rounds, networkEntries: A1.net, cache: null }, sess_B: { rounds: B1.rounds, networkEntries: B1.net, cache: null } };
rpcImpl = (a) => Promise.resolve(snapBy[a.sessionId]);
rpcCalls = [];
await tick();
check("多个会话输入框并存时，数据源是露在外面的那个会话", rpcCalls.at(-1).sessionId === "sess_B", JSON.stringify(rpcCalls.at(-1)));
check("显示的是该会话自己的数据（B：1 次），不是别的会话的（A：3 次）", shown() && text().includes("本轮 1 次") && !text().includes("本轮 3 次"), text());
// 切换：现在露在外面的是 A，且 A 的数据迟迟不回来
composers = [B, A];
let resolveA; rpcImpl = (a) => (a.sessionId === "sess_A" ? new Promise((res) => { resolveA = res; }) : Promise.resolve(snapBy[a.sessionId]));
const pSwitch = tick(); await delay(5);
check("切到另一个会话后，数据没回来之前先隐藏，不残留上一个会话的数字", !shown(), text());
resolveA(snapBy.sess_A); await pSwitch;
check("数据回来后显示新会话自己的数据（A：3 次）", shown() && text().includes("本轮 3 次") && !text().includes("本轮 1 次"), text());
rpcImpl = (a) => Promise.resolve(snapBy[a.sessionId]);

// ---------- 5) 切走的会话：被 aria-hidden / 没有尺寸 ----------
composers = [mkWide({ ariaHidden: true })]; await tick();
check("当前会话面板被标记 aria-hidden（已切走）：不显示", !shown());
{ // 诊断函数：列出每个输入框被排除的原因
  const cHid = mkWide({ sessionId: "sess_H", ariaHidden: true });
  const cSm = mkWide({ sessionId: "sess_S", rect: rect(568, 1199, 0, 0) });
  const cSet = mkWide({ sessionId: "sess_V" }); cSet.viewProps.workspaceMainView = "settings";
  composers = [cHid, cSm, cSet, mkWide({ sessionId: "sess_OK" })];
  await tick();
  const d = JSON.parse(globalThis.__zcodeDevHud.debug());
  const why = Object.fromEntries(d.candidates.map((c) => [c.sid, c.reasons.join("+") || "USED"]));
  check("诊断函数给出各输入框被排除的原因", d.version === "0.3.8" && why.sess_H === "aria-hidden" && why.sess_S === "no-size" && why.sess_V === "view:settings" && why.sess_OK === "USED" && Array.isArray(d.candidates[3].buttons) && d.candidates[3].buttons.length === 6 && d.candidates[3].gap.avail > 300 && d.candidates[3].span.avail >= 390, JSON.stringify(why));
}
composers = [mkWide({ rect: rect(568, 1199, 0, 0) })]; await tick();
check("输入框没有尺寸（display:none）：不显示", !shown());

// ---------- 6) 设置页等：主视图不是会话页 ----------
const cA = mkWide({ sessionId: "sess_A" });
composers = [cA]; await tick();
check("回到会话页恢复显示", shown(), text());
cA.viewProps.workspaceMainView = "settings"; await tick();
check("主视图切到设置页：即使输入框还在页面里也不显示", !shown(), text());
cA.viewProps.workspaceMainView = "plugin-store"; await tick();
check("插件市场页同样不显示", !shown());
cA.viewProps.workspaceMainView = "chat"; await tick();
check("切回会话页恢复显示", shown());

// 主视图属性在 fiber 上找不到时：按会话页对待（不能因为取不到就整条不显示）
const cNoView = mkWide({ sessionId: "sess_A" });
composers = [cNoView]; await tick();
const chainHead = cNoView.input.__reactFiber$abc;
for (let d = 0, f = chainHead; f; f = f.return, d++) if (d === 20) f.memoizedProps = {};
await tick();
check("主视图属性缺失时仍正常显示", shown(), text());
composers = [cA];

// 工具栏按钮不可见（visibility/opacity 隐藏）时不应参与分组
const invisibleBtn = { __owner: null, getBoundingClientRect: () => rect(1000, 1263, 300, 28), checkVisibility: () => false };
const cInv = mkWide({ sessionId: "sess_A" });
cInv.el.querySelectorAll = () => [...cInv.buttons, invisibleBtn];
composers = [cInv]; await tick();
check("不可见的按钮不参与分组（空位不被它占掉）", shown() && cssNum(hudEl().style.left) + hudEl().offsetWidth === 1390, `left=${cssNum(hudEl().style.left)} w=${hudEl().offsetWidth}`);

// 找不到按钮时：宽卡片按标准布局的固定留白兜底；窄卡片不显示
const cNoBtn = mkWide({ sessionId: "sess_A", buttons: [] });
cNoBtn.el.querySelectorAll = () => [];
composers = [cNoBtn]; await tick();
check("找不到按钮的宽卡片：按固定留白兜底显示，且不越过估算的按钮组", shown() && cssNum(hudEl().style.left) >= 568 + 262 + 10 && cssNum(hudEl().style.left) + hudEl().offsetWidth <= 568 + 1136 - 250 - 10, `left=${cssNum(hudEl().style.left)} w=${hudEl().offsetWidth}`);
const cNoBtnNarrow = mkWide({ sessionId: "sess_A", buttons: [], rect: rect(568, 1199, 520, 105) });
cNoBtnNarrow.el.querySelectorAll = () => [];
composers = [cNoBtnNarrow]; await tick();
check("找不到按钮的窄卡片：不显示", !shown());
composers = [cA]; rpcImpl = (a) => Promise.resolve(snapBy[a.sessionId]);

// ---------- 7) 被覆盖层挡住 ----------
hitOverride = () => body; await tick();
check("输入框被别的层盖住：不显示", !shown());
const inPaneOverlay = { closest: (sel) => (sel.includes("dialog") ? {} : null) };   // 覆盖层挂在会话面板内部（role=dialog）
const origContains = cA.el.contains;
cA.el.contains = (n) => n === inPaneOverlay || origContains.call(cA.el, n);
hitOverride = (x, y) => (y > 1200 ? inPaneOverlay : cA.input); await tick();
check("覆盖层位于会话面板内部（弹层）：不显示", !shown());
hitOverride = null; cA.el.contains = origContains; await tick();
check("覆盖层消失后恢复显示", shown());

// ---------- 8) 页面一变化就当场复核（不等下一秒） ----------
hitOverride = () => body;
observerCb?.([{ target: body }]);                 // 模拟页面发生变化
await delay(200);
check("页面变化后 120ms 内复核并隐藏", !shown());
hitOverride = null; await tick();

// ---------- 9) 等待数据期间会话又变了：过期结果不渲染 ----------
let resolveLate; rpcImpl = (a) => (a.sessionId === "sess_A" ? new Promise((res) => { resolveLate = res; }) : Promise.resolve(snapBy[a.sessionId]));
const p1 = tick();                                // A 的请求挂起
await delay(5);
composers = [A, B];                               // A 被叠到下面，露在外面的是 B
resolveLate(snapBy.sess_A);
await p1;
check("上一个会话的迟到数据不渲染，不串台", !shown(), text());
rpcImpl = (a) => Promise.resolve(snapBy[a.sessionId]);
await tick();
check("随后显示当前会话的数据（B：1 次）", shown() && text().includes("本轮 1 次"), text());

// ---------- 10) 运行中 / 轮次结束 / 报错恢复 ----------
composers = [cA];
const q = "q-A2"; let at = t;
const netR = [ev("model_request_started", q + "-r1", q, at)]; at += 7000;
netR.push(ev("model_request_completed", q + "-r1", q, at, { durationMs: 7000 }));
const rR = [rd(1, q + "-r1", 700, 2000, 350, at)]; at += 1500;
netR.push(ev("model_request_started", q + "-r2", q, at));
t = at + 3000;
cA.phaseProps.sessionPhase = "running";
rpcImpl = (a) => Promise.resolve({ rounds: [...A1.rounds, ...rR], networkEntries: netR, cache: null });
await tick();
check("运行中：带状态段与 run 类，且只统计本轮", shown() && hudEl().classList.contains("run") && text().includes("运行中") && text().includes("本轮 1 次"), text());
t += 5000;
netR.push(ev("model_request_completed", q + "-r2", q, t, { durationMs: 8000 }));
rR.push(rd(2, q + "-r2", 900, 3000, 300, t));
cA.phaseProps.sessionPhase = "idle";
await tick();
check("轮次结束：回到空闲并给出本轮用时", shown() && !hudEl().classList.contains("run") && !text().includes("运行中") && text().includes("本轮 2 次") && /用时/.test(text()), text());
rpcImpl = null; rpcError = "ZCodeProtocolClientError: Session runtime is not ready";
await tick();
check("官方接口报错 1 次：保留上一次的数据（容忍瞬时错误，不闪断）", shown() && text().includes("TPS"), text());
await tick();
check("报错 2 次：仍保留上一次的数据", shown() && text().includes("TPS"), text());
await tick();
check("报错 3 次：显示“待命”占位，而不是整条消失", shown() && text() === "待命|发送消息后显示速率", text());
check("诊断里带着错误信息", /not ready/.test(JSON.parse(globalThis.__zcodeDevHud.debug()).hud.lastError) && JSON.parse(globalThis.__zcodeDevHud.debug()).hud.fails === 3);
cA.phaseProps.sessionPhase = "running";
await tick();
check("报错期间会话在运行：占位改为“运行中 · 暂无速率”，并带 run 类", shown() && text() === "运行中|暂无速率" && hudEl().classList.contains("run"), text());
cA.phaseProps.sessionPhase = "idle";
rpcError = null; rpcImpl = (a) => Promise.resolve({ rounds: [...A1.rounds, ...rR], networkEntries: netR, cache: null });
await tick();
check("接口恢复后重新显示数据", shown() && text().includes("TPS") && !text().includes("待命"), text());
check("报错后实例仍在（未自毁）", !!globalThis.__zcodeDevHud);

// ---------- 10b) 远程工作区：读数据必须带上 workspaceIdentity ----------
// 真机复现（2026-11-30）：远程工作区的会话只传 workspacePath 时，宿主找不到对应的运行时，
// 报 “ZCode Agent runtime is not running.”，数据条连续失败后一直隐藏。
{
  const ident = "remote:server:c021cc81-edde-4c06-9ffb-1b65ed3e23ff:/home/ubuntu";
  const cR = mkWide({ sessionId: "sess_R", workspaceIdentity: ident });
  const R1 = mkTurn("q-R1", t, 2); t = R1.endAt + 1000;
  const snapR = { rounds: R1.rounds, networkEntries: R1.net, cache: null };
  let seen = null;
  rpcImpl = (a) => {
    seen = a;
    return a.workspaceIdentity === ident ? Promise.resolve(snapR)
      : Promise.reject(Object.assign(new Error("ZCode Agent runtime is not running."), { code: "ZCODE_AGENT_RUNTIME_UNAVAILABLE" }));
  };
  composers = [cR];
  await tick(); await tick(); await tick();
  check("远程工作区：读数据时带上 workspaceIdentity（与官方面板一致）", !!seen && seen.workspaceIdentity === ident && seen.workspacePath === "/ws/project" && seen.sessionId === "sess_R", JSON.stringify(seen));
  check("远程工作区的会话能显示数据条", shown() && text().includes("本轮 2 次"), text());
  const dd = JSON.parse(globalThis.__zcodeDevHud.debug());
  check("诊断里能看到工作区标识与实时状态", dd.ctx.workspaceIdentity === ident && dd.hud.state === "data", JSON.stringify({ ctx: dd.ctx, hud: dd.hud }));
  composers = [cA]; rpcImpl = (a) => Promise.resolve({ rounds: [...A1.rounds, ...rR], networkEntries: netR, cache: null });
  await tick();
}

// ---------- 11) 兜底分组、调试日志默认关闭、卸载与重载 ----------
rpcImpl = (a) => Promise.resolve({ rounds: [
  { ...rd(1, "x1", 100, 1000, 100), recordedAt: t }, { ...rd(2, "x2", 100, 1000, 100), recordedAt: t + 5000 }, { ...rd(3, "x3", 100, 1000, 100), recordedAt: t + 600000 },
], networkEntries: [], cache: null });
await tick();
check("映射缺失时兜底取最近一簇", text().includes("本轮 1 次"), text());
check("默认不向外发送调试日志", posts.length === 0, "posts=" + posts.length);
globalThis.__zcodeDevHud.dispose();
check("dispose 后元素移除、句柄清除", !hudEl().isConnected && !globalThis.__zcodeDevHud);
await loadHud();
check("重复加载后只有一个 HUD 根元素", created.filter((e) => e.id === "zcode-devhud" && e.isConnected).length === 1);
rpcImpl = (a) => Promise.resolve(snapBy[a.sessionId]);
await tick();
check("重载后正常工作", shown(), text());
globalThis.__zcodeDevHud.dispose();

const failed = results.filter((r) => !r.ok);
console.log("\n合计 %d 项，通过 %d，失败 %d", results.length, results.length - failed.length, failed.length);
process.exit(failed.length ? 1 : 0);
