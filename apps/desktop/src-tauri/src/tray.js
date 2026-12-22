// Main document only. The sandboxed theme frame never receives this script.
if (
  window === top &&
  !window.ncWindowEvent &&
  location.pathname === "/host.html" &&
  location.origin === GATEWAY_ORIGIN
) {
  const request = async (path, body) => {
    const response = await fetch(
      "/api/v1/" + path,
      body
        ? {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }
        : {},
    );
    if (!response.ok) throw new Error(String(response.status));
    return response.json();
  };
  window.ncWindowEvent = (event) => request("runtime/window-event", { event }).catch(() => {});
  let sequence = 0;
  const refresh = async () => {
    const current = ++sequence;
    try {
      let prefs = await request("runtime/desktop");
      if (!prefs.tray) prefs = await request("runtime/tray/attach", { attached: true, tray_available: true });
      if (sequence !== current) return;
      window.ncHideToTray = prefs.effective_close_behavior === "hide_to_tray";
      const [pending, quota] = await Promise.all([
        request("approvals?status=pending&limit=1"),
        request("quota-center"),
      ]);
      if (sequence !== current) return;
      window.ncTrayStatus = pending.items.length
        ? 2
        : prefs.active_turns
          ? 1
          : quota.active_cooldown_count
            ? 3
            : 0;
    } catch {
      if (sequence === current) window.ncTrayStatus = 4;
    }
  };
  addEventListener("nc-tray-refresh", refresh);
  setInterval(refresh, 15000);
  refresh();
}
