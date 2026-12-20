/**
 * 动态加载的视图模块：由 app.js 通过 `import("./views/dynamic.js")` 按需加载。
 * 导出 render() 返回 DOM 节点。
 */
export function render() {
  const section = document.createElement("section");
  section.className = "section dynamic-view";

  const title = document.createElement("h2");
  title.textContent = "动态加载的模块";

  const lead = document.createElement("p");
  lead.className = "muted";
  lead.textContent = "本模块不在入口脚本首次执行时加载，而是在进入 #/dynamic 路由后通过原生 import() 按需加载。";

  const card = document.createElement("div");
  card.className = "card";

  const time = document.createElement("p");
  time.textContent = `模块加载时间：${new Date().toLocaleString()}`;

  const hash = document.createElement("p");
  hash.className = "muted small";
  hash.textContent = `当前路由：${location.hash || "#/home"}`;

  card.append(time, hash);
  section.append(title, lead, card);
  return section;
}
