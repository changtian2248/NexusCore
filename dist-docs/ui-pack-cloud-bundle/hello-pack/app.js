/**
 * Hello Pack 入口脚本（docs/UI_PACK_SPEC.md §4 / §5 / §10）。
 * 流程：SDK 握手 → 启动动画 → 显示主界面 → 自有 hash 路由 + 实时事件 + 包级存储。
 */

const boot = document.getElementById("boot");
const app = document.getElementById("app");
const view = document.getElementById("view");
const lastEventEl = document.getElementById("last-event");
const lastTurnEl = document.getElementById("last-turn");

const ROUTES = ["home", "sessions", "dynamic"];
const BOOT_DELAY_MS = 900;
const BOOT_FADE_MS = 420;

let context = null;
let renderSeq = 0;
let lastTurnId = null;
let unsubscribeEvents = null;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function errorText(error) {
  if (error instanceof Error && error.message) return error.message;
  return String(error ?? "未知错误");
}

/** 所有插入 HTML 的动态文本都必须先转义。 */
function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

function showBootMessage(message) {
  const tip = boot ? boot.querySelector(".tip") : null;
  if (tip) tip.textContent = message;
  if (boot) boot.classList.add("boot-error");
}

/** 解析自有 hash 路由：只认 #/home、#/sessions、#/dynamic，未知一律回 home。 */
function currentRoute() {
  const raw = (location.hash || "").replace(/^#\/?/, "").replace(/\/+$/, "").toLowerCase();
  return ROUTES.includes(raw) ? raw : "home";
}

function highlightNav(route) {
  document.querySelectorAll("nav a[data-route]").forEach((link) => {
    const active = link.dataset.route === route;
    link.classList.toggle("active", active);
    if (active) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  });
}

function updateFooter() {
  if (lastTurnEl) {
    lastTurnEl.textContent = lastTurnId ? `最近完成轮次：${lastTurnId}` : "最近完成轮次：—";
  }
}

function showLastEvent(event) {
  if (!lastEventEl) return;
  const type = typeof event.type === "string" ? event.type : "未知事件";
  const sessionPart = typeof event.session_id === "string" && event.session_id ? ` · ${event.session_id}` : "";
  lastEventEl.textContent = `最近事件：${type}${sessionPart}`;
}

async function readStorage(key, fallback) {
  try {
    return await NexusUI.storage.get(key, fallback);
  } catch (error) {
    NexusUI.log("warn", `storage.get(${key}) 失败`, errorText(error));
    return fallback;
  }
}

async function writeStorage(key, value) {
  try {
    await NexusUI.storage.set(key, value);
    return true;
  } catch (error) {
    NexusUI.log("warn", `storage.set(${key}) 失败`, errorText(error));
    return false;
  }
}

async function renderHome(seq) {
  const stored = await readStorage("visits", 0);
  const previous = Number(stored);
  const visits = (Number.isFinite(previous) && previous >= 0 ? Math.floor(previous) : 0) + 1;
  const saved = await writeStorage("visits", visits);
  if (seq !== renderSeq) return;

  const { pack, host, generation } = context;
  const lastTurnText = lastTurnId ? escapeHtml(lastTurnId) : "—";
  view.innerHTML = `
    <section class="hero">
      <p class="eyebrow">可替换 UI 包示例</p>
      <h2>欢迎使用 Hello Pack</h2>
      <p class="lead">这是一个可直接导入并运行的 UI 包：界面框架、启动动画、hash 路由、动态加载、包级存储与后端 API 全部由本包自己掌控。</p>
      <div class="actions">
        <a class="btn primary" href="#/sessions">查看会话</a>
        <a class="btn" href="#/dynamic">打开动态模块</a>
      </div>
    </section>
    <section class="card-grid">
      <article class="card">
        <h3>包信息</h3>
        <dl class="kv">
          <div><dt>包 ID</dt><dd>${escapeHtml(pack.id)}</dd></div>
          <div><dt>名称 / 版本</dt><dd>${escapeHtml(pack.name)} · v${escapeHtml(pack.version)}</dd></div>
          <div><dt>generation</dt><dd>${escapeHtml(generation)}</dd></div>
        </dl>
      </article>
      <article class="card">
        <h3>宿主环境</h3>
        <dl class="kv">
          <div><dt>主题</dt><dd id="theme-value">${escapeHtml(host.theme)}</dd></div>
          <div><dt>语言</dt><dd id="locale-value">${escapeHtml(host.locale)}</dd></div>
          <div><dt>宿主版本</dt><dd>${escapeHtml(host.version)}</dd></div>
        </dl>
      </article>
      <article class="card">
        <h3>包级存储</h3>
        <dl class="kv">
          <div><dt>访问次数</dt><dd>第 ${escapeHtml(visits)} 次</dd></div>
          <div><dt>最近完成轮次</dt><dd id="home-last-turn">${lastTurnText}</dd></div>
        </dl>
        <p class="muted small">${saved ? "访问次数已通过 NexusUI.storage 持久化（按包隔离）。" : "包级存储暂不可用，本次仅在内存中计数。"}</p>
      </article>
    </section>`;
}

async function renderSessions(seq) {
  view.innerHTML = `<section class="section"><h2>会话</h2><p class="muted">正在加载会话…</p></section>`;
  let result;
  try {
    result = await NexusUI.get("/api/v1/sessions");
  } catch (error) {
    if (seq !== renderSeq) return;
    view.innerHTML = `
      <section class="section">
        <h2>会话</h2>
        <div class="card error-card">
          <p>加载会话失败：${escapeHtml(errorText(error))}</p>
          <p class="muted small">请确认 NexusCore 本地服务已启动，然后重试。</p>
        </div>
      </section>`;
    return;
  }
  if (seq !== renderSeq) return;

  const status = result && typeof result === "object" ? result.status : undefined;
  const body = result && typeof result === "object" ? result.body : undefined;
  if (status !== 200) {
    const detail =
      body && typeof body === "object" && body.error && typeof body.error.message === "string"
        ? `：${escapeHtml(body.error.message)}`
        : "";
    view.innerHTML = `
      <section class="section">
        <h2>会话</h2>
        <div class="card error-card"><p>加载会话失败：HTTP ${escapeHtml(status ?? "未知")}${detail}</p></div>
      </section>`;
    return;
  }

  const sessions = body && Array.isArray(body.sessions) ? body.sessions : [];
  if (sessions.length === 0) {
    view.innerHTML = `
      <section class="section">
        <h2>会话</h2>
        <div class="card"><p class="empty">还没有会话。回到首页了解这个示例包，或先创建会话后再来查看。</p></div>
      </section>`;
    return;
  }

  const rows = sessions
    .map((session) => {
      const item = session && typeof session === "object" ? session : {};
      const title = item.title ? item.title : "（未命名会话）";
      return `
        <li class="session-item">
          <div class="session-main">
            <strong class="session-title">${escapeHtml(title)}</strong>
            <span class="session-id">${escapeHtml(item.id)}</span>
          </div>
          <div class="session-meta">
            <span class="pill">${escapeHtml(item.harness)}</span>
            <span class="pill">${escapeHtml(item.status)}</span>
          </div>
        </li>`;
    })
    .join("");

  view.innerHTML = `
    <section class="section">
      <div class="section-head">
        <h2>会话（${sessions.length}）</h2>
        <button id="refresh-sessions" class="btn small" type="button">刷新</button>
      </div>
      <ul class="session-list">${rows}</ul>
    </section>`;
  const refresh = document.getElementById("refresh-sessions");
  if (refresh) refresh.addEventListener("click", () => void renderRoute());
}

async function renderDynamic(seq) {
  view.innerHTML = `<section class="section"><h2>动态模块</h2><p class="muted">正在加载动态模块…</p></section>`;
  try {
    // 运行时按需加载：该模块不在入口脚本首次执行时加载。
    const mod = await import("./views/dynamic.js");
    if (seq !== renderSeq) return;
    if (typeof mod.render !== "function") {
      throw new Error("views/dynamic.js 未导出 render()");
    }
    view.replaceChildren(mod.render());
  } catch (error) {
    if (seq !== renderSeq) return;
    view.innerHTML = `
      <section class="section">
        <h2>动态模块</h2>
        <div class="card error-card"><p>动态模块加载失败：${escapeHtml(errorText(error))}</p></div>
      </section>`;
  }
}

async function renderRoute() {
  if (context === null) return;
  const seq = ++renderSeq;
  const route = currentRoute();
  highlightNav(route);
  try {
    if (route === "sessions") await renderSessions(seq);
    else if (route === "dynamic") await renderDynamic(seq);
    else await renderHome(seq);
  } catch (error) {
    if (seq !== renderSeq) return;
    view.innerHTML = `
      <section class="section">
        <div class="card error-card">
          <h2>页面渲染失败</h2>
          <p>${escapeHtml(errorText(error))}</p>
        </div>
      </section>`;
    NexusUI.log("error", "renderRoute 失败", errorText(error));
  }
}

function setupEvents() {
  try {
    unsubscribeEvents = NexusUI.events.subscribe(["session"], ({ event }) => {
      if (!event || typeof event !== "object") return;
      showLastEvent(event);
      if (event.type === "turn.completed" && event.turn_id) {
        lastTurnId = String(event.turn_id);
        updateFooter();
        const homeLastTurn = document.getElementById("home-last-turn");
        if (homeLastTurn) homeLastTurn.textContent = lastTurnId;
        void writeStorage("lastTurn", lastTurnId);
      }
    });
    window.addEventListener("pagehide", () => {
      if (typeof unsubscribeEvents === "function") {
        unsubscribeEvents();
        unsubscribeEvents = null;
      }
    });
  } catch (error) {
    NexusUI.log("warn", "订阅会话事件失败", errorText(error));
  }
}

async function main() {
  if (typeof window.NexusUI === "undefined") {
    showBootMessage("未加载官方 SDK（/api/v1/ui-packs/_sdk/nexus-ui.js），无法启动 Hello Pack。");
    return;
  }
  if (!app || !view) {
    showBootMessage("页面结构缺少 #app 或 #view，无法启动 Hello Pack。");
    return;
  }

  try {
    context = await NexusUI.ready();
  } catch (error) {
    showBootMessage(`与宿主握手失败：${errorText(error)}`);
    return;
  }
  NexusUI.log("info", "hello-pack ready", context.pack.id, "gen", context.generation);

  // 读取上次完成轮次（与启动动画并行准备）。
  const storedLastTurn = await readStorage("lastTurn", null);
  if (typeof storedLastTurn === "string" && storedLastTurn.length > 0) {
    lastTurnId = storedLastTurn;
  }
  updateFooter();

  // 启动动画：普通模式约 900ms，prefers-reduced-motion 时跳过等待。
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (!reduceMotion) await wait(BOOT_DELAY_MS);
  if (boot) boot.classList.add("boot-done");
  if (boot) setTimeout(() => boot.remove(), reduceMotion ? 0 : BOOT_FADE_MS);
  app.hidden = false;
  NexusUI.markReady({ title: "Hello Pack" });

  setupEvents();

  const managerButton = document.getElementById("open-manager");
  if (managerButton) {
    managerButton.addEventListener("click", () => {
      try {
        NexusUI.openManager();
      } catch (error) {
        NexusUI.log("warn", "打开 UI 管理器失败", errorText(error));
      }
    });
  }

  window.addEventListener("hashchange", () => void renderRoute());

  NexusUI.onTheme((theme) => {
    if (context) context.host.theme = theme;
    const themeValue = document.getElementById("theme-value");
    if (themeValue) themeValue.textContent = theme;
  });
  NexusUI.onLocale((locale) => {
    if (context) context.host.locale = locale;
    const localeValue = document.getElementById("locale-value");
    if (localeValue) localeValue.textContent = locale;
  });

  await renderRoute();
}

main().catch((error) => {
  try {
    showBootMessage(`Hello Pack 启动失败：${errorText(error)}`);
  } catch {
    // 启动动画节点可能已被移除，忽略。
  }
  try {
    if (typeof window.NexusUI !== "undefined") {
      window.NexusUI.log("error", "hello-pack fatal", errorText(error));
    }
  } catch {
    // 日志通道不可用时不再抛出。
  }
});
