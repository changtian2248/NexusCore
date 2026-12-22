// 在无历史数据的新桌面主窗口里尽早播放 Ember。刷新或从恢复包返回时跳过。
if (window === top && location.pathname === "/host.html") {
  try {
    if (!sessionStorage.getItem("nxc.firstWindow")) {
      sessionStorage.setItem("nxc.firstWindow", "1");
      window.__NEXUSCORE_FRESH__ = true;
    }
  } catch { /* 禁用存储时先取实际主题和设置。 */ }
}
